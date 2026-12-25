import { createServer, type Server } from "node:http";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
} from "jose";
import { MCP_OPERATION_SCOPES } from "../src/env.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "../src/db/schema.js";
import { McpOAuthProvider } from "../src/integrations/mcpOAuth.js";
import { createMcpAgent } from "../src/integrations/mcp.js";
import type { OidcConfig } from "../src/env.js";
import { createSession } from "../src/auth/repository.js";
import { SESSION_COOKIE } from "../src/auth/routes.js";
import {
  closeTestContext,
  createTestContext,
  type TestContext,
} from "./helpers.js";

const oidc: OidcConfig = {
  issuerUrl: "https://pocket.example",
  clientId: "machbar",
  clientSecret: "secret",
  publicUrl: "https://machbar.example",
  sessionTtlDays: 30,
};
const mcpOAuth = {
  resourceUrl: "https://machbar.example/api/mcp",
  requiredScope: "machbar:mcp:household" as const,
};

let privateKey: Parameters<SignJWT["sign"]>[0];
let jwks: Record<string, unknown>;
let jwksServer: Server;
let jwksUri: string;
let jwksAvailable = true;

// Codex cloud's offline sandbox blocks loopback binds (listen EPERM), so the
// JWKS server must not start there. CI (GitHub Actions) runs with real
// loopback and still exercises this coverage.
const sandboxNetworkDisabled = process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1";

beforeAll(async () => {
  if (sandboxNetworkDisabled) return;
  const generated = await generateKeyPair("RS256");
  privateKey = generated.privateKey;
  jwks = {
    keys: [
      {
        ...(await exportJWK(generated.publicKey)),
        kid: "mcp-test",
        alg: "RS256",
        use: "sig",
      },
    ],
  };
  jwksServer = createServer((request, response) => {
    if (request.url !== "/jwks.json") {
      response.writeHead(404).end();
      return;
    }
    if (!jwksAvailable) {
      response.writeHead(503).end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(jwks));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const address = jwksServer.address();
  if (!address || typeof address === "string") {
    throw new Error("The test JWKS server did not expose a port.");
  }
  jwksUri = `http://127.0.0.1:${address.port}/jwks.json`;
});

afterAll(async () => {
  if (sandboxNetworkDisabled) return;
  await new Promise<void>((resolve, reject) =>
    jwksServer.close((error) => (error ? reject(error) : resolve())),
  );
});

// Skip the suite in Codex cloud's offline sandbox (the JWKS loopback server
// never starts there); CI runs it with real loopback so coverage is retained.
describe.skipIf(sandboxNetworkDisabled)("MCP OAuth", () => {
  let ctx: TestContext;
  let provider: McpOAuthProvider;

  beforeEach(() => {
    provider = new McpOAuthProvider(oidc, mcpOAuth, {
      discover: async () => ({
        issuer: oidc.issuerUrl,
        authorizationEndpoint: "https://pocket.example/authorize",
        tokenEndpoint: "https://pocket.example/token",
        jwksUri,
      }),
    });
    ctx = createTestContext({
      oidc,
      mcpOAuth,
      mcpOAuthProvider: provider,
    });
  });

  afterEach(async () => {
    await closeTestContext(ctx);
  });

  async function token(
    overrides: {
      audience?: string | string[];
      subject?: string | null;
      scope?: unknown;
      issuer?: string;
      expiration?: number | string | null;
      signingKey?: Parameters<SignJWT["sign"]>[0];
    } = {},
  ) {
    const builder = new SignJWT(
      !Object.prototype.hasOwnProperty.call(overrides, "scope")
        ? {
            scope: "openid offline_access machbar:mcp:household",
          }
        : { scope: overrides.scope },
    )
      .setProtectedHeader({ alg: "RS256", kid: "mcp-test" })
      .setIssuer(overrides.issuer ?? oidc.issuerUrl)
      .setAudience(overrides.audience ?? mcpOAuth.resourceUrl);
    if (overrides.expiration !== null) {
      builder.setExpirationTime(overrides.expiration ?? "10m");
    }
    if (overrides.subject !== null) {
      builder.setSubject(overrides.subject ?? "subject-hannes");
    }
    return builder.sign(overrides.signingKey ?? privateKey);
  }

  async function machineToken(
    clientId: string,
    scopes: string[],
    overrides: {
      subject?: string;
      audience?: string | string[];
      issuer?: string;
      expiration?: number | string;
      extraClaims?: Record<string, unknown>;
      arrayScopes?: string[];
    } = {},
  ) {
    return new SignJWT({
      client_id: clientId,
      scope: scopes.join(" "),
      scp: overrides.arrayScopes ?? scopes,
      ...overrides.extraClaims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "mcp-test" })
      .setIssuer(overrides.issuer ?? oidc.issuerUrl)
      .setSubject(overrides.subject ?? `client-${clientId}`)
      .setAudience(overrides.audience ?? [mcpOAuth.resourceUrl])
      .setIssuedAt()
      .setExpirationTime(overrides.expiration ?? "5m")
      .sign(privateKey);
  }

  async function createLinkedMember(subject = "subject-hannes", name = "Mira") {
    const member = ctx.handle.db
      .insert(schema.members)
      .values({ name, color: "" })
      .returning()
      .get();
    ctx.handle.db
      .insert(schema.memberOidcIdentities)
      .values({
        issuer: oidc.issuerUrl,
        subject,
        memberId: member.id,
      })
      .run();
    return member;
  }

  function createMachineMapping(
    clientId: string,
    memberId: number,
    scope: "household" | "work",
    canRead = true,
    canWrite = true,
  ) {
    return ctx.handle.db
      .insert(schema.mcpAgents)
      .values({
        name: clientId,
        memberId,
        scope,
        credentialType: "pocket_id",
        tokenHash: null,
        issuerUrl: oidc.issuerUrl,
        clientId,
        canRead,
        canWrite,
      })
      .returning()
      .get();
  }

  function mcpRequest(
    authorization: string | undefined,
    id: number,
    method: string,
    params: Record<string, unknown> = {},
  ) {
    return ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: {
        ...(authorization ? { authorization } : {}),
        accept: "application/json, text/event-stream",
      },
      payload: {
        jsonrpc: "2.0",
        id,
        method,
        params,
      },
    });
  }

  function oauthAuthorization(tokenValue: string): string {
    return ["Bearer", tokenValue].join(" ");
  }

  it("publishes protected-resource and compatibility metadata", async () => {
    const protectedMetadata = await ctx.app.inject({
      method: "GET",
      url: "/.well-known/oauth-protected-resource/api/mcp",
    });
    expect(protectedMetadata.json()).toEqual({
      resource: mcpOAuth.resourceUrl,
      authorization_servers: [oidc.publicUrl],
      scopes_supported: expect.arrayContaining([
        "openid",
        "offline_access",
        mcpOAuth.requiredScope,
        MCP_OPERATION_SCOPES.household.read,
        MCP_OPERATION_SCOPES.household.write,
        MCP_OPERATION_SCOPES.work.read,
        MCP_OPERATION_SCOPES.work.write,
      ]),
    });
    const fallbackMetadata = await ctx.app.inject({
      method: "GET",
      url: "/.well-known/oauth-protected-resource",
    });
    expect(fallbackMetadata.json()).toEqual(protectedMetadata.json());

    const authorizationServer = await ctx.app.inject({
      method: "GET",
      url: "/.well-known/oauth-authorization-server",
    });
    expect(authorizationServer.json()).toMatchObject({
      issuer: oidc.publicUrl,
      authorization_endpoint: `${oidc.publicUrl}/api/mcp/oauth/authorize`,
      token_endpoint: "https://pocket.example/token",
    });
    expect(
      ctx.app.hasRoute({
        method: "POST",
        url: "/api/mcp/oauth/token",
      }),
    ).toBe(false);
  });

  it("preserves authorization parameters while forcing the canonical resource", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url:
        "/api/mcp/oauth/authorize?response_type=code&client_id=ha-client" +
        "&redirect_uri=https%3A%2F%2Fmy.home-assistant.io%2Fredirect%2Foauth" +
        "&state=test-state&scope=openid%20offline_access&resource=https%3A%2F%2Fevil.example",
    });
    expect(response.statusCode).toBe(302);
    const location = new URL(response.headers.location!);
    expect(location.origin).toBe("https://pocket.example");
    expect(location.searchParams.get("client_id")).toBe("ha-client");
    expect(location.searchParams.get("state")).toBe("test-state");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://my.home-assistant.io/redirect/oauth",
    );
    expect(location.searchParams.getAll("resource")).toEqual([
      mcpOAuth.resourceUrl,
    ]);
  });

  it("challenges missing and invalid credentials", async () => {
    const missing = await mcpRequest(undefined, 1, "initialize");
    expect(missing.statusCode).toBe(401);
    expect(missing.headers["www-authenticate"]).toContain(
      'resource_metadata="https://machbar.example/.well-known/oauth-protected-resource/api/mcp"',
    );
    expect(missing.headers["www-authenticate"]).not.toContain("error=");

    const invalid = await mcpRequest("Bearer not-a-jwt", 2, "initialize");
    expect(invalid.statusCode).toBe(401);
    expect(invalid.headers["www-authenticate"]).toContain(
      'error="invalid_token"',
    );
  });

  it("accepts a linked household token through the real MCP endpoint", async () => {
    const member = await createLinkedMember();
    const householdTask = ctx.handle.db
      .insert(schema.workItems)
      .values({
        title: "Household task",
        role: "task",
        status: "active",
      })
      .returning()
      .get();
    ctx.handle.db
      .insert(schema.workItems)
      .values({
        title: "Work task",
        role: "task",
        status: "active",
        scope: "work",
        ownerMemberId: member.id,
        ownerInheritanceMode: "explicit",
      })
      .run();
    const authorization = `Bearer ${await token({
      audience: ["ha-client", mcpOAuth.resourceUrl],
    })}`;

    expect((await mcpRequest(authorization, 1, "initialize")).statusCode).toBe(
      200,
    );
    const tools = await mcpRequest(authorization, 2, "tools/list");
    expect(tools.statusCode).toBe(200);
    const today = await mcpRequest(authorization, 3, "tools/call", {
      name: "machbar_today",
      arguments: { date: "2026-09-15" },
    });
    expect(today.statusCode).toBe(200);
    expect(JSON.stringify(today.json())).toContain(householdTask.title);
    expect(JSON.stringify(today.json())).not.toContain("Work task");
  });

  it("accepts a token expired within the clock-skew tolerance", async () => {
    await createLinkedMember();
    const response = await mcpRequest(
      oauthAuthorization(await token({
        expiration: Math.floor(Date.now() / 1000) - 30,
      })),
      1,
      "initialize",
    );
    expect(response.statusCode).toBe(200);
  });

  it("creates a household task through the OAuth MCP write path", async () => {
    const member = await createLinkedMember();
    const title = "OAuth-created household task";
    const response = await mcpRequest(
      oauthAuthorization(await token()),
      1,
      "tools/call",
      {
        name: "machbar_create_task",
        arguments: {
          title,
          activateIfReady: true,
        },
      },
    );
    expect(response.statusCode).toBe(200);
    expect(response.json().result.structuredContent.result).toEqual(
      expect.objectContaining({
        title,
        effectiveOwnerId: null,
      }),
    );
    const created = ctx.handle.db
      .select()
      .from(schema.workItems)
      .all()
      .find((item) => item.title === title);
    expect(created).toEqual(
      expect.objectContaining({
        title,
        scope: "household",
        createdByMemberId: member.id,
      }),
    );
  });

  it("binds Pocket ID v3.4 client claims to one member and enforces read-only grants", async () => {
    const mappedMember = await createLinkedMember();
    const otherMember = await createLinkedMember("subject-alex", "Alex");
    const todayDate = new Date().toISOString().slice(0, 10);
    const householdTask = ctx.handle.db
      .insert(schema.workItems)
      .values({
        title: "Mapped household task",
        role: "task",
        status: "active",
        scheduledDate: todayDate,
      })
      .returning()
      .get();
    const workTask = ctx.handle.db
      .insert(schema.workItems)
      .values({
        title: "Other member work task",
        role: "task",
        status: "active",
        scope: "work",
        ownerMemberId: otherMember.id,
        ownerInheritanceMode: "explicit",
      })
      .returning()
      .get();
    createMachineMapping(
      "site-household-read",
      mappedMember.id,
      "household",
      true,
      false,
    );
    const readScope = MCP_OPERATION_SCOPES.household.read;
    const authorization = oauthAuthorization(
      await machineToken("site-household-read", [readScope]),
    );

    expect((await mcpRequest(authorization, 1, "initialize")).statusCode).toBe(
      200,
    );
    const discovered = await mcpRequest(authorization, 2, "tools/list");
    expect(discovered.statusCode).toBe(200);
    const toolNames = discovered.json().result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(toolNames).toContain("machbar_today");
    expect(toolNames).toContain("machbar_search");
    expect(toolNames).not.toContain("machbar_create_task");
    expect(toolNames).not.toContain("machbar_list_goals");

    const search = await mcpRequest(authorization, 3, "tools/call", {
      name: "machbar_search",
      arguments: { text: "Mapped" },
    });
    expect(JSON.stringify(search.json())).toContain(householdTask.title);
    expect(JSON.stringify(search.json())).not.toContain(workTask.title);

    const today = await mcpRequest(authorization, 4, "tools/call", {
      name: "machbar_today",
      arguments: { date: todayDate },
    });
    expect(JSON.stringify(today.json())).toContain(householdTask.title);
    const details = await mcpRequest(authorization, 5, "tools/call", {
      name: "machbar_get_task",
      arguments: { taskId: householdTask.id },
    });
    expect(JSON.stringify(details.json())).toContain(householdTask.title);

    const write = await mcpRequest(authorization, 6, "tools/call", {
      name: "machbar_create_task",
      arguments: { title: "Must not be created", activateIfReady: true },
    });
    expect(write.statusCode).toBe(200);
    expect(write.json().result.isError).toBe(true);
    expect(
      ctx.handle.db
        .select()
        .from(schema.workItems)
        .all()
        .some((item) => item.title === "Must not be created"),
    ).toBe(false);

    expect(ctx.handle.db.select().from(schema.mcpAgentAudit).all()).toEqual([]);

    createMachineMapping("site-work-read", otherMember.id, "work", true, false);
    const otherClient = oauthAuthorization(
      await machineToken("site-work-read", [MCP_OPERATION_SCOPES.work.read]),
    );
    const otherSearch = await mcpRequest(otherClient, 7, "tools/call", {
      name: "machbar_search",
      arguments: { text: "Other member" },
    });
    expect(JSON.stringify(otherSearch.json())).toContain(workTask.title);
    expect(JSON.stringify(otherSearch.json())).not.toContain(householdTask.title);
  });

  it("creates and revokes member-owned Pocket ID mappings without returning credentials", async () => {
    const member = await createLinkedMember();
    const requestMapping = (input: Record<string, unknown>, actorId = member.id) =>
      Promise.resolve(createSession(ctx.handle.db, actorId, 30)).then(
        ({ token: session }) =>
          ctx.app.inject({
            method: "POST",
            url: "/api/integrations/mcp/agents",
            headers: {
              cookie: `${SESSION_COOKIE}=${session}`,
              origin: oidc.publicUrl,
            },
            payload: input,
          }),
      );
    const created = await requestMapping({
      name: "Sites household reader",
      scope: "household",
      credentialType: "pocket_id",
      issuerUrl: oidc.issuerUrl,
      clientId: "sites-household-reader",
      canRead: true,
      canWrite: false,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      token: null,
      endpoint: "/api/mcp",
      agent: {
        memberId: member.id,
        credentialType: "pocket_id",
        issuerUrl: oidc.issuerUrl,
        clientId: "sites-household-reader",
        scope: "household",
        canRead: true,
        canWrite: false,
      },
    });
    expect(
      await requestMapping({
        name: "Duplicate",
        scope: "work",
        credentialType: "pocket_id",
        issuerUrl: oidc.issuerUrl,
        clientId: "sites-household-reader",
        canRead: true,
        canWrite: false,
      }),
    ).toMatchObject({ statusCode: 409 });
    expect(
      await requestMapping({
        name: "Untrusted issuer",
        scope: "work",
        credentialType: "pocket_id",
        issuerUrl: "https://other.example",
        clientId: "another-client",
        canRead: true,
        canWrite: true,
      }),
    ).toMatchObject({ statusCode: 400 });

    const agentId = created.json().agent.id as number;
    const otherMember = await createLinkedMember("subject-other", "Alex");
    const otherSession = createSession(ctx.handle.db, otherMember.id, 30).token;
    const unauthorizedRevoke = await ctx.app.inject({
      method: "DELETE",
      url: `/api/integrations/mcp/agents/${agentId}`,
      headers: {
        cookie: `${SESSION_COOKIE}=${otherSession}`,
        origin: oidc.publicUrl,
      },
    });
    expect(unauthorizedRevoke.statusCode).toBe(404);
    const memberSession = createSession(ctx.handle.db, member.id, 30).token;
    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/integrations/mcp/agents/${agentId}`,
      headers: {
        cookie: `${SESSION_COOKIE}=${memberSession}`,
        origin: oidc.publicUrl,
      },
    });
    expect(revoked.statusCode).toBe(204);
  });

  it("never revives a revoked machine token through a replacement mapping", async () => {
    const owner = await createLinkedMember();
    const other = await createLinkedMember("subject-other", "Alex");
    const session = (memberId: number) => ({
      cookie: `${SESSION_COOKIE}=${createSession(ctx.handle.db, memberId, 30).token}`,
      origin: oidc.publicUrl,
    });
    const payload = {
      name: "Original", credentialType: "pocket_id", scope: "work",
      issuerUrl: oidc.issuerUrl, clientId: "permanent-client",
      canRead: true, canWrite: false,
    };
    const create = (memberId: number, body = payload) => ctx.app.inject({
      method: "POST", url: "/api/integrations/mcp/agents",
      headers: session(memberId), payload: body,
    });
    const created = await create(owner.id);
    expect(created.statusCode).toBe(201);
    const jwt = oauthAuthorization(await machineToken(payload.clientId, [MCP_OPERATION_SCOPES.work.read]));
    expect((await mcpRequest(jwt, 1, "initialize")).statusCode).toBe(200);
    expect((await ctx.app.inject({
      method: "DELETE", url: `/api/integrations/mcp/agents/${created.json().agent.id}`,
      headers: session(owner.id),
    })).statusCode).toBe(204);
    expect((await mcpRequest(jwt, 2, "initialize")).statusCode).toBe(401);
    expect((await create(owner.id)).statusCode).toBe(409);
    expect((await create(other.id)).statusCode).toBe(409);
    expect((await mcpRequest(jwt, 3, "initialize")).statusCode).toBe(401);
    ctx.handle.db.delete(schema.members).where(eq(schema.members.id, owner.id)).run();
    expect((await create(other.id)).statusCode).toBe(409);
    expect((await mcpRequest(jwt, 4, "initialize")).statusCode).toBe(401);
    expect((await create(other.id, { ...payload, clientId: "fresh-client" })).statusCode).toBe(201);
    const fresh = oauthAuthorization(await machineToken("fresh-client", [MCP_OPERATION_SCOPES.work.read]));
    expect((await mcpRequest(fresh, 5, "initialize")).statusCode).toBe(200);
  });

  it("blocks work-only clients from backing personal interventions", async () => {
    const member = await createLinkedMember();
    createMachineMapping("work-backing", member.id, "work", false, true);
    const authorization = oauthAuthorization(await machineToken("work-backing", [MCP_OPERATION_SCOPES.work.write]));
    const createIntervention = (area: "personal" | "work") => {
      const goal = ctx.handle.db.insert(schema.goals).values({
        title: `${area} goal`, area, ownerMemberId: member.id,
      }).returning().get();
      return ctx.handle.db.insert(schema.interventions).values({
        goalId: goal.id, type: "commitment_stake", commitment: "Test",
        startDate: "2026-01-01", revisitDate: "2027-01-01", source: "manual",
      }).returning().get();
    };
    const personal = createIntervention("personal");
    const work = createIntervention("work");
    const call = (id: number) => mcpRequest(authorization, id, "tools/call", {
      name: "machbar_back_intervention",
      arguments: { interventionId: id === 1 ? personal.id : work.id, expectedRevision: 1, title: `Task ${id}` },
    });
    const denied = await call(1);
    expect(denied.json().result.isError).toBe(true);
    expect(ctx.handle.db.select().from(schema.interventionTasks).all()).toEqual([]);
    expect(ctx.handle.db.select().from(schema.workItems).all()).toEqual([]);
    expect(ctx.handle.db.select().from(schema.interventions).where(eq(schema.interventions.id, personal.id)).get()).toMatchObject({ revision: 1, backingTaskId: null });
    const allowed = await call(2);
    expect(allowed.json().result.isError).not.toBe(true);
    expect(ctx.handle.db.select().from(schema.workItems).all()).toEqual([
      expect.objectContaining({ title: "Task 2", scope: "work", ownerMemberId: member.id }),
    ]);
    const legacy = createMcpAgent(ctx.handle.db, "Legacy", member.id, "work", "/api/mcp");
    const legacyResult = await mcpRequest(oauthAuthorization(legacy.token!), 3, "tools/call", {
      name: "machbar_back_intervention",
      arguments: { interventionId: personal.id, expectedRevision: 1, title: "Legacy personal task" },
    });
    expect(legacyResult.json().result.isError).not.toBe(true);
    expect(ctx.handle.db.select().from(schema.workItems).all()).toContainEqual(
      expect.objectContaining({ title: "Legacy personal task", scope: "household" }),
    );
  });

  it("prevents work-only intervention cleanup from changing household tasks even after a goal changes area", async () => {
    const member = await createLinkedMember();
    createMachineMapping("work-cleanup", member.id, "work", false, true);
    const authorization = oauthAuthorization(await machineToken("work-cleanup", [MCP_OPERATION_SCOPES.work.write]));
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Changed goal", area: "work", ownerMemberId: member.id,
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Test",
      startDate: "2026-01-01", revisitDate: "2027-01-01", source: "manual",
    }).returning().get();
    const task = ctx.handle.db.insert(schema.workItems).values({
      title: "Household generated task", role: "task", status: "active", scope: "household",
    }).returning().get();
    ctx.handle.db.insert(schema.interventionTasks).values({
      interventionId: intervention.id, key: "one", taskId: task.id,
      originalTaskId: task.id, title: task.title, input: { key: "one", title: task.title },
    }).run();
    for (const [index, name, args] of [
      [1, "machbar_conclude_intervention", { expectedRevision: 1 }],
      [2, "machbar_review_intervention", {
        expectedRevision: 1, decision: "stop", backingCleanup: "stop", reviewKey: "stop-test",
        band: "no_evidence", rationaleMd: "Stop", digestWindowStart: "2026-01-01", digestWindowEnd: "2026-01-01",
      }],
    ] as const) {
      const response = await mcpRequest(authorization, index, "tools/call", {
        name, arguments: { interventionId: intervention.id, ...args },
      });
      expect(response.json().result.isError).toBe(true);
    }
    ctx.handle.db.update(schema.interventions).set({ status: "concluded" }).where(eq(schema.interventions.id, intervention.id)).run();
    const deletion = await mcpRequest(authorization, 3, "tools/call", {
      name: "machbar_delete_intervention", arguments: { interventionId: intervention.id, expectedRevision: 1 },
    });
    expect(deletion.json().result.isError).toBe(true);
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()?.status).toBe("active");
    expect(ctx.handle.db.select().from(schema.interventionTasks).all()).toHaveLength(1);
  });

  it("keeps historical household backing and assessment evidence out of work machine projections", async () => {
    const member = await createLinkedMember();
    createMachineMapping("work-evidence", member.id, "work", true, true);
    const auth = oauthAuthorization(await machineToken("work-evidence", [
      MCP_OPERATION_SCOPES.work.read, MCP_OPERATION_SCOPES.work.write,
    ]));
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Personal journal", area: "personal", ownerMemberId: member.id,
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Test",
      startDate: "2026-12-01", revisitDate: "2027-01-01", source: "manual",
    }).returning().get();
    const task = ctx.handle.db.insert(schema.workItems).values({
      title: "PRIVATE-HOUSEHOLD-TASK", notes: "PRIVATE-HOUSEHOLD-NOTE", role: "task",
      status: "active", scope: "household",
    }).returning().get();
    ctx.handle.db.insert(schema.interventionTasks).values({
      interventionId: intervention.id, key: "household", taskId: task.id,
      originalTaskId: task.id, title: task.title, input: { key: "household", title: task.title },
    }).run();
    ctx.handle.db.insert(schema.interventionAssessments).values({
      interventionId: intervention.id, assessedAt: "2026-12-02T00:00:00Z",
      band: "no_evidence", rationaleMd: "Prior assessment", digestWindowStart: "2026-12-01",
      digestWindowEnd: "2026-12-01", source: "manual", countedItemIdsJson: "[]",
      evidence: { activity: { secret: "PRIVATE-HOUSEHOLD-HISTORY" } } as never,
    }).run();
    for (const [id, name, args] of [
      [1, "machbar_list_goals", {}],
      [2, "machbar_intervention_evidence", { interventionId: intervention.id }],
    ] as const) {
      const response = await mcpRequest(auth, id, "tools/call", { name, arguments: args });
      expect(response.json().result.isError).not.toBe(true);
      expect(JSON.stringify(response.json())).not.toContain("PRIVATE-HOUSEHOLD");
    }
  });

  it("returns no evidence to a write-only machine when recording an intervention review", async () => {
    const member = await createLinkedMember();
    createMachineMapping("write-only-review", member.id, "work", false, true);
    const auth = oauthAuthorization(await machineToken("write-only-review", [MCP_OPERATION_SCOPES.work.write]));
    const today = new Date().toISOString().slice(0, 10);
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Work goal", area: "work", ownerMemberId: member.id,
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Test",
      startDate: today, revisitDate: today, source: "manual",
    }).returning().get();
    const response = await mcpRequest(auth, 1, "tools/call", {
      name: "machbar_review_intervention", arguments: {
        interventionId: intervention.id, band: "no_evidence", rationaleMd: "Review",
        digestWindowStart: today, digestWindowEnd: today,
      },
    });
    expect(response.json().result.isError).not.toBe(true);
    expect(response.json().result.structuredContent).toEqual({ result: { ok: true } });
    expect(JSON.stringify(response.json())).not.toContain("activity");
    expect(ctx.handle.db.select().from(schema.interventionAssessments).all()).toHaveLength(1);
  });

  it("replays a write-only review receipt after the intervention window changes", async () => {
    const member = await createLinkedMember();
    createMachineMapping("review-replay", member.id, "work", false, true);
    const auth = oauthAuthorization(await machineToken("review-replay", [MCP_OPERATION_SCOPES.work.write]));
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Work goal", area: "work", ownerMemberId: member.id,
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Test",
      startDate: "2026-01-01", revisitDate: "2027-01-01", source: "manual",
    }).returning().get();
    const args = {
      interventionId: intervention.id, reviewKey: "replay-review", band: "no_evidence",
      rationaleMd: "Review", digestWindowStart: "2026-01-01", digestWindowEnd: "2026-01-02",
    };
    const first = await mcpRequest(auth, 1, "tools/call", { name: "machbar_review_intervention", arguments: args });
    expect(first.json().result.structuredContent).toEqual({ result: { ok: true } });
    ctx.handle.db.update(schema.interventions).set({ startDate: "2026-02-01" })
      .where(eq(schema.interventions.id, intervention.id)).run();
    const replay = await mcpRequest(auth, 2, "tools/call", { name: "machbar_review_intervention", arguments: args });
    expect(replay.json().result.structuredContent).toEqual({ result: { ok: true } });
    expect(ctx.handle.db.select().from(schema.interventionAssessments).all()).toHaveLength(1);
  });

  it("does not return task or project data to a write-only machine", async () => {
    const member = await createLinkedMember();
    createMachineMapping("write-only-items", member.id, "work", false, true);
    const auth = oauthAuthorization(await machineToken("write-only-items", [MCP_OPERATION_SCOPES.work.write]));
    const task = ctx.handle.db.insert(schema.workItems).values({
      title: "Existing private task", role: "task", status: "captured", scope: "work",
      ownerMemberId: member.id, ownerInheritanceMode: "explicit",
    }).returning().get();
    for (const [id, name, args] of [
      [1, "machbar_update_task", { taskId: task.id, expectedRevision: task.revision, dueDate: "2027-01-01" }],
      [2, "machbar_create_project", { title: "Project" }],
    ] as const) {
      const response = await mcpRequest(auth, id, "tools/call", { name, arguments: args });
      expect(response.json().result.isError).not.toBe(true);
      expect(response.json().result.structuredContent).toEqual({ result: { ok: true } });
    }
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()?.dueDate).toBe("2027-01-01");
  });

  it("does not delete household-backed intervention history through a goal cascade", async () => {
    const member = await createLinkedMember();
    createMachineMapping("work-goal-delete", member.id, "work", false, true);
    const auth = oauthAuthorization(await machineToken("work-goal-delete", [MCP_OPERATION_SCOPES.work.write]));
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Concluded goal", area: "personal", ownerMemberId: member.id, status: "concluded",
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Test", status: "concluded",
      startDate: "2026-01-01", revisitDate: "2027-01-01", source: "manual",
    }).returning().get();
    const task = ctx.handle.db.insert(schema.workItems).values({
      title: "Household task", role: "task", status: "captured", scope: "household",
    }).returning().get();
    ctx.handle.db.insert(schema.interventionTasks).values({
      interventionId: intervention.id, key: "one", taskId: task.id,
      originalTaskId: task.id, title: task.title, input: { key: "one", title: task.title },
    }).run();
    const response = await mcpRequest(auth, 1, "tools/call", {
      name: "machbar_delete_goal", arguments: { goalId: goal.id, expectedRevision: goal.revision },
    });
    expect(response.json().result.isError).toBe(true);
    expect(ctx.handle.db.select().from(schema.goals).where(eq(schema.goals.id, goal.id)).get()).toBeDefined();
    expect(ctx.handle.db.select().from(schema.interventions).where(eq(schema.interventions.id, intervention.id)).get()).toBeDefined();
    expect(ctx.handle.db.select().from(schema.interventionTasks).all()).toHaveLength(1);
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()).toBeDefined();
    ctx.handle.db.update(schema.interventionTasks).set({ taskId: null }).where(eq(schema.interventionTasks.interventionId, intervention.id)).run();
    const unknownScope = await mcpRequest(auth, 2, "tools/call", {
      name: "machbar_delete_goal", arguments: { goalId: goal.id, expectedRevision: goal.revision },
    });
    expect(unknownScope.json().result.isError).toBe(true);
    ctx.handle.db.update(schema.workItems).set({ scope: "work" }).where(eq(schema.workItems.id, task.id)).run();
    ctx.handle.db.update(schema.interventionTasks).set({ taskId: task.id }).where(eq(schema.interventionTasks.interventionId, intervention.id)).run();
    const unknownOwner = await mcpRequest(auth, 3, "tools/call", {
      name: "machbar_delete_goal", arguments: { goalId: goal.id, expectedRevision: goal.revision },
    });
    expect(unknownOwner.json().result.isError).toBe(true);
    ctx.handle.db.update(schema.workItems).set({ ownerMemberId: member.id, ownerInheritanceMode: "explicit" }).where(eq(schema.workItems.id, task.id)).run();
    const allowed = await mcpRequest(auth, 4, "tools/call", {
      name: "machbar_delete_goal", arguments: { goalId: goal.id, expectedRevision: goal.revision },
    });
    expect(allowed.json().result.isError).not.toBe(true);
    expect(ctx.handle.db.select().from(schema.goals).where(eq(schema.goals.id, goal.id)).get()).toBeUndefined();
  });

  it("denies backing cleanup for work tasks no longer visible to the mapped member", async () => {
    const member = await createLinkedMember();
    const other = await createLinkedMember("other-cleanup", "Other");
    createMachineMapping("visibility-cleanup", member.id, "work", false, true);
    const auth = oauthAuthorization(await machineToken("visibility-cleanup", [MCP_OPERATION_SCOPES.work.write]));
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Work goal", area: "work", ownerMemberId: member.id,
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Test", status: "active",
      startDate: "2026-01-01", revisitDate: "2027-01-01", source: "manual",
    }).returning().get();
    const task = ctx.handle.db.insert(schema.workItems).values({
      title: "Backed", role: "task", status: "captured", scope: "work",
      ownerMemberId: other.id, ownerInheritanceMode: "explicit",
    }).returning().get();
    const child = ctx.handle.db.insert(schema.workItems).values({
      title: "Child", role: "task", status: "captured", scope: "work", parentId: task.id,
      ownerMemberId: member.id, ownerInheritanceMode: "explicit",
    }).returning().get();
    ctx.handle.db.insert(schema.interventionTasks).values({
      interventionId: intervention.id, key: "one", taskId: task.id,
      originalTaskId: task.id, title: task.title, input: { key: "one", title: task.title },
    }).run();
    const conclude = await mcpRequest(auth, 8, "tools/call", {
      name: "machbar_conclude_intervention",
      arguments: { interventionId: intervention.id, expectedRevision: intervention.revision, backingCleanup: "stop" },
    });
    expect(conclude.json().result.isError).toBe(true);
    expect(ctx.handle.db.select().from(schema.interventions).where(eq(schema.interventions.id, intervention.id)).get()?.status).toBe("active");
    ctx.handle.db.update(schema.interventions).set({ status: "concluded" }).where(eq(schema.interventions.id, intervention.id)).run();
    const remove = (id: number) => mcpRequest(auth, id, "tools/call", {
      name: "machbar_delete_intervention", arguments: { interventionId: intervention.id, expectedRevision: intervention.revision },
    });
    expect((await remove(1)).json().result.isError).toBe(true);
    ctx.handle.db.update(schema.workItems).set({ ownerMemberId: member.id }).where(eq(schema.workItems.id, task.id)).run();
    ctx.handle.db.update(schema.workItems).set({ privacyOwnerMemberId: other.id }).where(eq(schema.workItems.id, child.id)).run();
    expect((await remove(2)).json().result.isError).toBe(true);
    expect(ctx.handle.db.select().from(schema.interventionTasks).all()).toHaveLength(1);
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()?.status).toBe("captured");
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, child.id)).get()?.status).toBe("captured");
    ctx.handle.db.update(schema.workItems).set({ parentId: null }).where(eq(schema.workItems.id, child.id)).run();
    const visibleChild = ctx.handle.db.insert(schema.workItems).values({
      title: "Visible child", role: "task", status: "captured", scope: "work", parentId: task.id,
      ownerMemberId: member.id, ownerInheritanceMode: "explicit",
    }).returning().get();
    expect((await remove(3)).json().result.isError).not.toBe(true);
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, visibleChild.id)).get()?.status).toBe("cancelled");
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, child.id)).get()?.status).toBe("captured");
  });

  it("omits household AI context from work-machine coach requests", async () => {
    const member = await createLinkedMember();
    createMachineMapping("work-coach", member.id, "work", true, true);
    const auth = oauthAuthorization(await machineToken("work-coach", [
      MCP_OPERATION_SCOPES.work.read, MCP_OPERATION_SCOPES.work.write,
    ]));
    ctx.handle.db.insert(schema.homeAssistantIntegrations).values({
      instanceId: "test-instance", tokenHash: "test-hash", protocolVersion: 3,
      connectedAt: new Date().toISOString(),
    }).run();
    ctx.handle.db.insert(schema.householdAiContext).values({
      id: 1, householdDescription: "PRIVATE-HOUSEHOLD-CONTEXT",
    }).run();
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Work goal", area: "work", ownerMemberId: member.id,
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Test",
      startDate: "2026-01-01", revisitDate: "2027-01-01", source: "manual",
    }).returning().get();
    for (const [id, name, args] of [
      [1, "machbar_suggest_intervention", { goalId: goal.id }],
      [2, "machbar_assess_intervention", { interventionId: intervention.id }],
    ] as const) {
      const response = await mcpRequest(auth, id, "tools/call", { name, arguments: args });
      expect(response.json().result.isError).not.toBe(true);
    }
    const requests = ctx.handle.db.select().from(schema.homeAssistantRequests).all();
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(request.payloadJson).not.toContain("PRIVATE-HOUSEHOLD-CONTEXT");
    const legacy = createMcpAgent(ctx.handle.db, "Legacy", member.id, "work", "/api/mcp");
    const legacyAuth = oauthAuthorization(legacy.token!);
    for (const [id, name, args] of [
      [3, "machbar_suggest_intervention", { goalId: goal.id }],
      [4, "machbar_assess_intervention", { interventionId: intervention.id }],
    ] as const) {
      const response = await mcpRequest(legacyAuth, id, "tools/call", { name, arguments: args });
      expect(response.json().result.isError).not.toBe(true);
    }
    const legacyRequests = ctx.handle.db.select().from(schema.homeAssistantRequests).all().slice(2);
    expect(legacyRequests).toHaveLength(2);
    for (const request of legacyRequests) expect(request.payloadJson).toContain("PRIVATE-HOUSEHOLD-CONTEXT");
  });

  it("requires a Pocket ID write scope for direct writes and audits mapped attribution", async () => {
    const member = await createLinkedMember();
    const mapping = createMachineMapping(
      "site-work-writer",
      member.id,
      "work",
      false,
      true,
    );
    const authorization = oauthAuthorization(
      await machineToken("site-work-writer", [
        MCP_OPERATION_SCOPES.work.write,
      ]),
    );
    const discovered = await mcpRequest(authorization, 1, "tools/list");
    const toolNames = discovered.json().result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(toolNames).toContain("machbar_create_task");
    expect(toolNames).not.toContain("machbar_today");

    const deniedRead = await mcpRequest(authorization, 2, "tools/call", {
      name: "machbar_today",
      arguments: {},
    });
    expect(deniedRead.json().result.isError).toBe(true);
    const created = await mcpRequest(authorization, 3, "tools/call", {
      name: "machbar_create_task",
      arguments: {
        title: "Audited mapped work task",
        activateIfReady: true,
      },
    });
    expect(created.json().error).toBeUndefined();
    expect(ctx.handle.db.select().from(schema.mcpAgentAudit).all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          memberId: member.id,
          agentId: mapping.id,
          clientId: "site-work-writer",
          credentialType: "pocket_id",
          scope: "work",
          toolName: "machbar_create_task",
          succeeded: true,
        }),
      ]),
    );
  });

  it("rejects mismatched client claims, ambiguous scopes, unknown clients and revoked mappings", async () => {
    const member = await createLinkedMember();
    const mapping = createMachineMapping(
      "site-work-reader",
      member.id,
      "work",
      true,
      false,
    );
    const validScopes = [MCP_OPERATION_SCOPES.work.read];
    const valid = await machineToken("site-work-reader", validScopes);

    for (const invalid of [
      await machineToken("site-work-reader", validScopes, {
        subject: "client-different",
      }),
      await machineToken("site-work-reader", validScopes, {
        audience: [mcpOAuth.resourceUrl, oidc.issuerUrl],
      }),
      await machineToken("site-work-reader", validScopes, {
        issuer: "https://wrong-pocket.example",
      }),
      await machineToken("site-work-reader", validScopes, {
        extraClaims: { client_id: "different-client" },
      }),
      await machineToken("site-work-reader", validScopes, {
        arrayScopes: [MCP_OPERATION_SCOPES.work.write],
      }),
      await machineToken("unknown-site", validScopes),
      await machineToken("site-work-reader", validScopes, {
        extraClaims: { preferred_username: "Mira" },
      }),
    ]) {
      const response = await mcpRequest(oauthAuthorization(invalid), 1, "initialize");
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe("mcp_oauth_invalid_token");
    }

    const wrongScope = await mcpRequest(
      oauthAuthorization(
        await machineToken("site-work-reader", [
          MCP_OPERATION_SCOPES.household.read,
        ]),
      ),
      2,
      "initialize",
    );
    expect(wrongScope.statusCode).toBe(403);
    expect(wrongScope.json().error.code).toBe("mcp_oauth_insufficient_scope");

    ctx.handle.db
      .update(schema.mcpAgents)
      .set({ revokedAt: new Date().toISOString() })
      .where(eq(schema.mcpAgents.id, mapping.id))
      .run();
    const afterRevocation = await mcpRequest(
      oauthAuthorization(valid),
      3,
      "initialize",
    );
    expect(afterRevocation.statusCode).toBe(401);
  });

  it("rejects insufficient scope, wrong audience, and unlinked subjects", async () => {
    await createLinkedMember();
    const insufficient = await mcpRequest(
      `Bearer ${await token({ scope: "openid" })}`,
      1,
      "initialize",
    );
    expect(insufficient.statusCode).toBe(403);
    expect(insufficient.json().error.code).toBe("mcp_oauth_insufficient_scope");
    expect(insufficient.headers["www-authenticate"]).toContain(
      'error="insufficient_scope"',
    );

    const wrongAudience = await mcpRequest(
      `Bearer ${await token({ audience: "ha-client" })}`,
      2,
      "initialize",
    );
    expect(wrongAudience.statusCode).toBe(401);
    expect(wrongAudience.json().error.code).toBe("mcp_oauth_invalid_token");

    const unlinked = await mcpRequest(
      `Bearer ${await token({ subject: "unknown-subject" })}`,
      3,
      "initialize",
    );
    expect(unlinked.statusCode).toBe(403);
    expect(unlinked.json().error.code).toBe("mcp_oauth_member_unlinked");
    expect(unlinked.headers["www-authenticate"]).toBeUndefined();
  });

  it("returns 503 without an invalid-token challenge when discovery fails", async () => {
    const failedProvider = new McpOAuthProvider(oidc, mcpOAuth, {
      discover: async () => {
        throw new Error("Pocket ID is unavailable");
      },
    });
    const failedContext = createTestContext({
      oidc,
      mcpOAuth,
      mcpOAuthProvider: failedProvider,
    });
    try {
      const response = await failedContext.app.inject({
        method: "POST",
        url: "/api/mcp",
        headers: {
          authorization: oauthAuthorization(await token()),
          accept: "application/json, text/event-stream",
        },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {},
        },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe(
        "mcp_oauth_provider_unavailable",
      );
      expect(response.headers["www-authenticate"]).toBeUndefined();
    } finally {
      await closeTestContext(failedContext);
    }
  });

  it("returns 503 without an invalid-token challenge when JWKS retrieval fails", async () => {
    await createLinkedMember();
    jwksAvailable = false;
    try {
      const response = await mcpRequest(
        oauthAuthorization(await token()),
        1,
        "initialize",
      );
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe(
        "mcp_oauth_provider_unavailable",
      );
      expect(response.headers["www-authenticate"]).toBeUndefined();
    } finally {
      jwksAvailable = true;
    }
  });

  it("rejects discovery metadata with a mismatched issuer or insecure endpoint", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          issuer: "https://other.example",
          authorization_endpoint: "https://pocket.example/authorize",
          token_endpoint: "https://pocket.example/token",
          jwks_uri: "https://pocket.example/jwks.json",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const discoveryProvider = new McpOAuthProvider(oidc, mcpOAuth);
      await expect(discoveryProvider.metadata()).rejects.toThrow(
        "issuer does not match",
      );

      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: oidc.issuerUrl,
            authorization_endpoint: "http://pocket.example/authorize",
            token_endpoint: "https://pocket.example/token",
            jwks_uri: "https://pocket.example/jwks.json",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      const insecureProvider = new McpOAuthProvider(oidc, mcpOAuth);
      await expect(insecureProvider.metadata()).rejects.toThrow(
        "requires an HTTPS",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails closed for invalid signatures, expiry, issuer, subject, and scope claims", async () => {
    await createLinkedMember();
    const otherKey = (await generateKeyPair("RS256")).privateKey;
    const cases = [
      { name: "wrong signature", options: { signingKey: otherKey } },
      {
        name: "expired token",
        options: { expiration: Math.floor(Date.now() / 1000) - 61 },
      },
      { name: "missing expiration", options: { expiration: null } },
      { name: "wrong issuer", options: { issuer: "https://other.example" } },
      { name: "missing subject", options: { subject: null } },
      {
        name: "missing scope",
        options: { scope: undefined },
        expectedStatus: 403,
      },
      {
        name: "malformed scope",
        options: { scope: ["machbar:mcp:household"] },
        expectedStatus: 403,
      },
    ];
    for (const testCase of cases) {
      const response = await mcpRequest(
        `Bearer ${await token(testCase.options)}`,
        1,
        "initialize",
      );
      expect(response.statusCode, testCase.name).toBe(
        testCase.expectedStatus ?? 401,
      );
      if ((testCase.expectedStatus ?? 401) === 401) {
        expect(response.json().error.code, testCase.name).toBe(
          "mcp_oauth_invalid_token",
        );
      }
    }
  });

  it("does not reinterpret an invalid static token as OAuth", async () => {
    const response = await mcpRequest("Bearer mbmcp_revoked", 1, "initialize");
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("integration_token_revoked");
  });
});
