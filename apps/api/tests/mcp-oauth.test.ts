import { createServer, request, type Server } from "node:http";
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
import {
  createMcpAgent,
  reregisterPocketIdMcpAgent,
  revokeMcpAgent,
} from "../src/integrations/mcp.js";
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
      issuedAt?: number | null;
      invalidIssuedAt?: string;
    } = {},
  ) {
    const invalidIssuedAt = Object.prototype.hasOwnProperty.call(
      overrides,
      "invalidIssuedAt",
    );
    const builder = new SignJWT({
      client_id: clientId,
      scope: scopes.join(" "),
      scp: overrides.arrayScopes ?? scopes,
      ...overrides.extraClaims,
      ...(invalidIssuedAt ? { iat: overrides.invalidIssuedAt } : {}),
    } as never)
      .setProtectedHeader({ alg: "RS256", kid: "mcp-test" })
      .setIssuer(overrides.issuer ?? oidc.issuerUrl)
      .setSubject(overrides.subject ?? `client-${clientId}`)
      .setAudience(overrides.audience ?? [mcpOAuth.resourceUrl]);
    if (!invalidIssuedAt && overrides.issuedAt !== null) {
      builder.setIssuedAt(overrides.issuedAt);
    }
    return builder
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
    ctx.handle.db.insert(schema.mcpClientReservations).values({
      issuerUrl: oidc.issuerUrl,
      clientId,
      ownerMemberId: memberId,
      lastObservedAt: Math.floor(Date.now() / 1000),
    }).run();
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

  it.each(["expiry", "unlinked"] as const)("rechecks OAuth %s after a delayed request body", async (change) => {
    await createLinkedMember();
    const now = Date.now();
    const accessToken = await token({ expiration: Math.floor(now / 1000) + 30 });
    const payload = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "machbar_create_task", arguments: { title: "Must not exist" } },
    });
    let releaseHeaders!: () => void;
    const headersAccepted = new Promise<void>((resolve) => { releaseHeaders = resolve; });
    ctx.app.addHook("onRequest", async (incoming) => {
      if (incoming.routeOptions.url === "/api/mcp") releaseHeaders();
    });
    const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const response = await new Promise<{ status: number; challenge: string | undefined }>((resolve, reject) => {
        const req = request(`${address}/api/mcp`, {
          method: "POST",
          headers: {
            authorization: oauthAuthorization(accessToken),
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "content-length": Buffer.byteLength(payload),
          },
        }, (res) => {
          res.resume();
          res.on("end", () => resolve({
            status: res.statusCode!,
            challenge: res.headers["www-authenticate"],
          }));
        });
        req.on("error", reject);
        req.write(payload.slice(0, 1));
        void headersAccepted.then(() => {
          if (change === "expiry") {
            vi.setSystemTime(now + 120_000);
          } else {
            ctx.handle.db.delete(schema.memberOidcIdentities).run();
          }
          req.end(payload.slice(1));
        });
      });
      expect(response.status).toBe(change === "expiry" ? 401 : 403);
      if (change === "expiry") expect(response.challenge).toContain('error="invalid_token"');
      expect(ctx.handle.sqlite.prepare("SELECT count(*) AS count FROM work_items").get()).toEqual({ count: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["expiry", "mapping revocation", "mapping reset"] as const)(
    "authenticates machine credentials before parsing and rechecks %s before dispatch",
    async (change) => {
      const member = await createLinkedMember();
      const mapping = createMachineMapping(
        "delayed-machine",
        member.id,
        "household",
        true,
        true,
      );
      const now = Date.now();
      const accessToken = await machineToken(
        mapping.clientId!,
        [MCP_OPERATION_SCOPES.household.read, MCP_OPERATION_SCOPES.household.write],
        { expiration: Math.floor(now / 1000) + 30 },
      );
      let releaseHeaders: (() => void) | undefined;
      ctx.app.addHook("onRequest", async (incoming) => {
        if (incoming.headers["x-gated-test"] === "yes") releaseHeaders?.();
      });
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const post = (
        body: string,
        bearer: string,
        options: {
          gate?: () => Promise<void>;
          afterGate?: () => void | Promise<void>;
        } = {},
      ) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request(`${address}/api/mcp`, {
            method: "POST",
            headers: {
              authorization: oauthAuthorization(bearer),
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "content-length": Buffer.byteLength(body),
              ...(options.gate ? { "x-gated-test": "yes" } : {}),
            },
          }, (res) => {
            let responseBody = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => { responseBody += chunk; });
            res.on("end", () => resolve({ status: res.statusCode!, body: responseBody }));
          });
          req.on("error", reject);
          if (!options.gate) {
            req.end(body);
            return;
          }
          req.write(body.slice(0, 1));
          void options.gate().then(() => {
            return options.afterGate?.();
          }).then(() => {
            req.end(body.slice(1));
          }, reject);
        });

      try {
        const initializeBody = JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "machine-http", version: "1.0.0" },
          },
        });
        const initialized = await post(initializeBody, accessToken);
        expect(initialized.status).toBe(200);
        expect(JSON.parse(initialized.body).result.serverInfo.name).toBe("machbar");

        const invalid = await post("{", "not-a-machine-token");
        expect(invalid.status).toBe(401);
        expect(JSON.parse(invalid.body).error.code).toBe("mcp_oauth_invalid_token");

        const headersAccepted = new Promise<void>((resolve) => { releaseHeaders = resolve; });
        const mutationBody = JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "machbar_create_task",
            arguments: { title: "Must not exist" },
          },
        });
        const delayed = await post(mutationBody, accessToken, {
          gate: () => headersAccepted,
          afterGate: async () => {
            if (change === "expiry") {
              vi.setSystemTime(now + 120_000);
            } else if (change === "mapping revocation") {
              ctx.handle.db.update(schema.mcpAgents)
                .set({ revokedAt: new Date().toISOString() })
                .where(eq(schema.mcpAgents.id, mapping.id))
                .run();
            } else {
              ctx.handle.db.update(schema.mcpAgents)
                .set({ revokedAt: new Date().toISOString() })
                .where(eq(schema.mcpAgents.id, mapping.id))
                .run();
              reregisterPocketIdMcpAgent(
                ctx.handle.db,
                {
                  agentId: mapping.id,
                  memberId: member.id,
                  expectedIssuer: oidc.issuerUrl,
                  name: "Replacement",
                  scope: "household",
                  canRead: true,
                  canWrite: false,
                },
                "/api/mcp",
              );
            }
          },
        });
        expect(delayed.status).toBe(401);
        expect(JSON.parse(delayed.body).error.code).toBe("mcp_oauth_invalid_token");
        expect(ctx.handle.sqlite.prepare("SELECT count(*) AS count FROM work_items").get()).toEqual({ count: 0 });
        expect(ctx.handle.db.select().from(schema.mcpAgentAudit).all()).toEqual([]);
      } finally {
        vi.useRealTimers();
        await ctx.app.close();
      }
    },
  );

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
    const householdDependency = ctx.handle.db
      .insert(schema.workItems)
      .values({ title: "Mapped dependency", role: "task", status: "active" })
      .returning()
      .get();
    const householdProject = ctx.handle.db
      .insert(schema.workItems)
      .values({ title: "Mapped project", role: "story", status: "backlog" })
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
    expect(toolNames).not.toContain("machbar_convert_task_to_project");
    expect(toolNames).not.toContain("machbar_manage_dependency");
    expect(toolNames).not.toContain("machbar_manage_project_criterion");
    expect(toolNames).not.toContain("machbar_update_task");
    expect(toolNames).not.toContain("machbar_update_project");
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
    const deniedConversion = await mcpRequest(authorization, 60, "tools/call", {
      name: "machbar_convert_task_to_project",
      arguments: { taskId: householdTask.id, expectedRevision: householdTask.revision, status: "backlog", expectedDescendantRevisions: [] },
    });
    expect(deniedConversion.json().result.isError).toBe(true);
    for (const [name, args] of [
      ["machbar_manage_dependency", { taskId: householdTask.id, dependsOnTaskId: householdTask.id, expectedRevision: householdTask.revision, operation: "add" }],
      ["machbar_manage_project_criterion", { projectId: householdProject.id, expectedRevision: householdProject.revision, operation: "add", text: "Denied" }],
      ["machbar_update_task", { taskId: householdTask.id, expectedRevision: householdTask.revision, notes: "Denied notes" }],
      ["machbar_update_project", { projectId: householdProject.id, expectedRevision: householdProject.revision, notes: "Denied project notes" }],
    ] as const) {
      const denied = await mcpRequest(authorization, 61, "tools/call", { name, arguments: args });
      expect(denied.json().result.isError).toBe(true);
    }
    const validDependencyWrite = await mcpRequest(authorization, 62, "tools/call", {
      name: "machbar_manage_dependency",
      arguments: { taskId: householdTask.id, dependsOnTaskId: householdDependency.id, expectedRevision: householdTask.revision, operation: "add" },
    });
    expect(validDependencyWrite.json().result.isError).toBe(true);
    expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toEqual([]);
    expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()).toEqual([]);
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, householdTask.id)).get())
      .toMatchObject({ notes: "", revision: householdTask.revision });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, householdProject.id)).get())
      .toMatchObject({ notes: "", revision: householdProject.revision });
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

  it.each([
    ["household", true, false], ["household", false, true], ["household", true, true],
    ["work", true, false], ["work", false, true], ["work", true, true],
  ] as const)("excludes every goal tool for %s clients (read=%s, write=%s)", async (scope, canRead, canWrite) => {
    const excluded = [
      "machbar_intervention_evidence", "machbar_review_intervention", "machbar_intervention_observations",
      "machbar_set_observation_plan", "machbar_record_observation", "machbar_list_goals",
      "machbar_create_goal", "machbar_update_goal", "machbar_conclude_goal", "machbar_delete_goal",
      "machbar_start_intervention", "machbar_adjust_intervention", "machbar_back_intervention",
      "machbar_conclude_intervention", "machbar_delete_intervention",
      "machbar_suggest_intervention", "machbar_assess_intervention",
    ];
    const householdContextAllowed = scope === "household" && canRead;
    if (!householdContextAllowed) {
      excluded.push("machbar_get_household_ai_context");
    }
    const member = await createLinkedMember();
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Existing goal", ownerMemberId: member.id, area: "work",
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Existing intervention",
      startDate: "2026-01-01", revisitDate: "2027-01-01", source: "manual",
    }).returning().get();
    ctx.handle.db.insert(schema.interventionAssessments).values({
      interventionId: intervention.id, assessedAt: "2026-01-02T00:00:00Z",
      band: "no_evidence", rationaleMd: "Existing assessment",
      digestWindowStart: "2026-01-01", digestWindowEnd: "2026-01-01",
      countedItemIdsJson: "[]", source: "coach",
    }).run();
    const integration = ctx.handle.db.insert(schema.homeAssistantIntegrations).values({
      instanceId: "test-instance", tokenHash: "fixture-hash", protocolVersion: 3,
      connectedAt: new Date().toISOString(), capabilitiesJson: JSON.stringify({ aiTask: { state: "ok" } }),
    }).returning().get();
    ctx.handle.db.insert(schema.homeAssistantRequests).values({
      id: "existing-request", integrationId: integration.id, kind: "goal_suggest",
      payloadJson: "{}", resultJson: '{"question":"Existing coach content"}',
      status: "succeeded", createdAt: new Date().toISOString(),
    }).run();
    const snapshot = () => ({
      goals: ctx.handle.db.select().from(schema.goals).all(),
      interventions: ctx.handle.db.select().from(schema.interventions).all(),
      assessments: ctx.handle.db.select().from(schema.interventionAssessments).all(),
      tasks: ctx.handle.db.select().from(schema.workItems).all(),
      backing: ctx.handle.db.select().from(schema.interventionTasks).all(),
      observations: ctx.handle.db.select().from(schema.interventionObservations).all(),
      requests: ctx.handle.db.select().from(schema.homeAssistantRequests).all(),
      audit: ctx.handle.db.select().from(schema.mcpAgentAudit).all(),
    });
    const before = snapshot();
    const clientId = `excluded-${scope}-${canRead}-${canWrite}`;
    createMachineMapping(clientId, member.id, scope, canRead, canWrite);
    const scopes = [
      ...(canRead ? [MCP_OPERATION_SCOPES[scope].read] : []),
      ...(canWrite ? [MCP_OPERATION_SCOPES[scope].write] : []),
    ];
    const auth = oauthAuthorization(await machineToken(clientId, scopes));
    const discovered = (await mcpRequest(auth, 1, "tools/list")).json().result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    for (const name of excluded) expect(discovered).not.toContain(name);
    if (canRead) expect(discovered).toContain("machbar_get_task");
    if (canWrite) expect(discovered).toContain("machbar_create_task");
    if (householdContextAllowed) {
      expect(discovered).toContain("machbar_get_household_ai_context");
      const context = await mcpRequest(auth, 20, "tools/call", {
        name: "machbar_get_household_ai_context",
        arguments: {},
      });
      expect(context.json().result.isError).not.toBe(true);
      expect(context.json().result.structuredContent.result).toEqual({
        householdDescription: null,
        longTermDirection: null,
        suggestionGuidance: null,
      });
    }
    for (const [index, name] of [...excluded, "machbar_unknown_tool"].entries()) {
      const response = await mcpRequest(auth, index + 2, "tools/call", {
        name, arguments: { goalId: goal.id, interventionId: intervention.id, title: "Should not exist", expectedRevision: 1 },
      });
      expect(response.json().result.isError, name).toBe(true);
      expect(JSON.stringify(response.json().result.content), name).toContain("not found");
    }
    expect(snapshot()).toEqual(before);
  });

  it.each(["household", "work"] as const)(
    "serves project search through the real %s machine-reader route without leaking other scopes",
    async (scope) => {
      const member = await createLinkedMember(`project-search-${scope}`, "Owner");
      const otherMember = await createLinkedMember(`project-search-other-${scope}`, "Other");
      const matchingTitle = `Machine search ${scope} visible`;
      const visibleParent = ctx.handle.db.insert(schema.workItems).values({
        title: `Parent ${scope} visible`,
        role: "story",
        status: "active",
        scope,
        ...(scope === "work" ? { ownerMemberId: member.id } : {}),
      }).returning().get();
      const visibleProject = ctx.handle.db.insert(schema.workItems).values({
        title: matchingTitle,
        notes: `Notes for ${matchingTitle}`,
        role: "story",
        status: "active",
        scope,
        parentId: visibleParent.id,
        ...(scope === "work" ? { ownerMemberId: member.id } : {}),
      }).returning().get();
      const hiddenPrivate = ctx.handle.db.insert(schema.workItems).values({
        title: `Machine search ${scope} private sentinel`,
        role: "story",
        status: "active",
        scope: "household",
        privacyOwnerMemberId: otherMember.id,
      }).returning().get();
      const otherMemberWork = ctx.handle.db.insert(schema.workItems).values({
        title: `Machine search ${scope} other member sentinel`,
        role: "story",
        status: "active",
        scope: "work",
        ownerMemberId: otherMember.id,
      }).returning().get();
      const oppositeScope = scope === "household" ? "work" : "household";
      const otherScopeProject = ctx.handle.db.insert(schema.workItems).values({
        title: `Machine search ${scope} opposite scope sentinel`,
        role: "story",
        status: "active",
        scope: oppositeScope,
        ...(oppositeScope === "work" ? { ownerMemberId: member.id } : {}),
      }).returning().get();
      const crossScopeParentChild = ctx.handle.db.insert(schema.workItems).values({
        title: `Machine search ${scope} cross-scope parent child`,
        role: "story",
        status: "active",
        scope,
        parentId: otherScopeProject.id,
        ...(scope === "work" ? { ownerMemberId: member.id } : {}),
      }).returning().get();
      const privateParent = ctx.handle.db.insert(schema.workItems).values({
        title: `Machine search ${scope} private parent sentinel`,
        role: "story",
        status: "active",
        scope: "household",
        privacyOwnerMemberId: otherMember.id,
      }).returning().get();
      const privateParentChild = ctx.handle.db.insert(schema.workItems).values({
        title: `Machine search ${scope} private parent child`,
        role: "story",
        status: "active",
        scope,
        parentId: privateParent.id,
        ...(scope === "work" ? { ownerMemberId: member.id } : {}),
      }).returning().get();
      const clientId = `machine-search-${scope}`;
      createMachineMapping(clientId, member.id, scope, true, false);
      const auth = oauthAuthorization(await machineToken(
        clientId,
        [MCP_OPERATION_SCOPES[scope].read],
      ));

      const discovered = await mcpRequest(auth, 1, "tools/list");
      expect(discovered.statusCode).toBe(200);
      expect(discovered.json().result.tools.map(
        (tool: { name: string }) => tool.name,
      )).toContain("machbar_search_projects");

      const search = await mcpRequest(auth, 2, "tools/call", {
        name: "machbar_search_projects",
        arguments: { query: `Machine search ${scope}`, limit: 50 },
      });
      expect(search.statusCode).toBe(200);
      expect(search.json().result.isError).not.toBe(true);
      const results = search.json().result.structuredContent.result;
      expect(results.items).toContainEqual(expect.objectContaining({
        id: visibleProject.id,
        revision: visibleProject.revision,
        parent: {
          id: visibleParent.id,
          title: visibleParent.title,
          role: "story",
        },
      }));
      expect(results.items).toContainEqual(expect.objectContaining({
        id: crossScopeParentChild.id,
        parent: null,
      }));
      expect(results.items.map((item: { id: number }) => item.id)).not.toContain(
        privateParentChild.id,
      );
      expect(results.items.map((item: { id: number }) => item.id)).not.toContain(
        hiddenPrivate.id,
      );
      expect(results.items.map((item: { id: number }) => item.id)).not.toContain(
        otherMemberWork.id,
      );
      expect(results.items.map((item: { id: number }) => item.id)).not.toContain(
        otherScopeProject.id,
      );
      const serialized = JSON.stringify(results);
      expect(serialized).not.toContain(hiddenPrivate.title);
      expect(serialized).not.toContain(otherMemberWork.title);
      expect(serialized).not.toContain(otherScopeProject.title);
      expect(serialized).not.toContain(privateParent.title);
      expect(serialized).not.toContain(`Notes for ${matchingTitle}`);
      expect(serialized).not.toContain(`Parent ${oppositeScope} visible`);
    },
  );

  it("omits project search for write-only machines and rejects direct calls", async () => {
    const member = await createLinkedMember("project-search-write-only");
    const sentinel = ctx.handle.db.insert(schema.workItems).values({
      title: "Write-only project search sentinel",
      role: "story",
      status: "active",
      scope: "household",
    }).returning().get();
    const clientId = "project-search-write-only";
    createMachineMapping(clientId, member.id, "household", false, true);
    const auth = oauthAuthorization(await machineToken(
      clientId,
      [MCP_OPERATION_SCOPES.household.write],
    ));
    const discovered = await mcpRequest(auth, 1, "tools/list");
    expect(discovered.statusCode).toBe(200);
    expect(discovered.json().result.tools.map(
      (tool: { name: string }) => tool.name,
    )).not.toContain("machbar_search_projects");
    expect(discovered.json().result.tools.map(
      (tool: { name: string }) => tool.name,
    )).not.toContain("machbar_get_household_ai_context");

    for (const [id, name, args] of [
      [2, "machbar_search_projects", { query: "Write-only project search sentinel" }],
      [3, "machbar_get_household_ai_context", {}],
    ] as const) {
      const denied = await mcpRequest(auth, id, "tools/call", {
        name,
        arguments: args,
      });
      expect(denied.statusCode).toBe(200);
      expect(denied.json().result.isError).toBe(true);
      expect(JSON.stringify(denied.json().result)).not.toContain(sentinel.title);
    }
  });

  it.each([
    ["machbar_search_projects", { query: "anything" }],
    ["machbar_get_household_ai_context", {}],
  ] as const)("requires authentication for direct unauthenticated %s calls", async (name, args) => {
    const unauthenticated = await mcpRequest(undefined, 1, "tools/call", {
      name,
      arguments: args,
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json().error.code).toBe(
      "integration_authentication_required",
    );
    expect(unauthenticated.headers["www-authenticate"]).toContain(
      "Bearer",
    );
  });

  it.each(["household", "work"] as const)("does not include goal or coach content in ordinary %s tool results", async (scope) => {
    const member = await createLinkedMember();
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "SENTINEL-GOAL", notes: "SENTINEL-GOAL-NOTES", ownerMemberId: member.id, area: "work",
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "SENTINEL-INTERVENTION",
      startDate: "2026-01-01", revisitDate: "2027-01-01", source: "coach",
    }).returning().get();
    ctx.handle.db.insert(schema.interventionAssessments).values({
      interventionId: intervention.id, assessedAt: "2026-01-02T00:00:00Z",
      band: "no_evidence", rationaleMd: "SENTINEL-COACH",
      digestWindowStart: "2026-01-01", digestWindowEnd: "2026-01-01",
      countedItemIdsJson: "[]", source: "coach",
    }).run();
    const owner = scope === "work" ? { ownerMemberId: member.id, ownerInheritanceMode: "explicit" } : {};
    const project = ctx.handle.db.insert(schema.workItems).values({
      title: "Ordinary project", role: "story", status: "active", scope, ...owner,
    }).returning().get();
    const task = ctx.handle.db.insert(schema.workItems).values({
      title: "Ordinary task", role: "task", status: "active", scope, parentId: project.id, ...owner,
    }).returning().get();
    createMachineMapping(`projection-${scope}`, member.id, scope, true, false);
    const auth = oauthAuthorization(await machineToken(`projection-${scope}`, [MCP_OPERATION_SCOPES[scope].read]));
    for (const [index, name, args] of [
      [1, "machbar_today", {}],
      [2, "machbar_search", { text: "Ordinary" }],
      [3, "machbar_get_task", { taskId: task.id }],
      [4, "machbar_get_project", { projectId: project.id }],
      [5, "machbar_list_projects", {}],
      [6, "machbar_list_contexts", {}],
      [7, "machbar_list_members", {}],
      [8, "machbar_review", {}],
      [9, "machbar_waiting", {}],
    ] as const) {
      const response = (await mcpRequest(auth, index, "tools/call", { name, arguments: args })).json();
      expect(response.result.isError, name).not.toBe(true);
      expect(response.result.content, name).toBeDefined();
      expect(response.result.structuredContent, name).toBeDefined();
      expect(JSON.stringify(response.result), name).not.toContain("SENTINEL-");
    }
  });

  it("preserves goal and coach calls for legacy and delegated credentials", async () => {
    const member = await createLinkedMember();
    const integration = ctx.handle.db.insert(schema.homeAssistantIntegrations).values({
      instanceId: "test-instance", tokenHash: "fixture-hash", protocolVersion: 3,
      connectedAt: new Date().toISOString(), capabilitiesJson: JSON.stringify({ aiTask: { state: "ok" } }),
    }).returning().get();
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Legacy goal", ownerMemberId: member.id,
    }).returning().get();
    const legacy = createMcpAgent(ctx.handle.db, "legacy", member.id, "household", "/api/mcp");
    if (!legacy.token) throw new Error("Expected a legacy agent token");
    const credentials = [oauthAuthorization(legacy.token), oauthAuthorization(await token())];
    for (const [index, auth] of credentials.entries()) {
      const listed = (await mcpRequest(auth, 10 + index * 2, "tools/call", {
        name: "machbar_list_goals", arguments: {},
      })).json();
      expect(listed.result.isError).not.toBe(true);
      expect(JSON.stringify(listed.result)).toContain("Legacy goal");
      const suggest = (await mcpRequest(auth, 11 + index * 2, "tools/call", {
        name: "machbar_suggest_intervention", arguments: { goalId: goal.id },
      })).json();
      expect(suggest.result.isError).not.toBe(true);
    }
    expect(ctx.handle.db.select().from(schema.homeAssistantRequests)
      .where(eq(schema.homeAssistantRequests.integrationId, integration.id)).all()).toHaveLength(2);
  });

  it("replays a delegated review receipt without rebuilding its changed evidence window", async () => {
    const member = await createLinkedMember();
    const auth = oauthAuthorization(await token());
    const goal = ctx.handle.db.insert(schema.goals).values({
      title: "Goal", ownerMemberId: member.id,
    }).returning().get();
    const intervention = ctx.handle.db.insert(schema.interventions).values({
      goalId: goal.id, type: "commitment_stake", commitment: "Test",
      startDate: "2026-01-01", revisitDate: "2027-01-01", source: "manual",
    }).returning().get();
    const args = {
      interventionId: intervention.id, reviewKey: "replay-review", band: "no_evidence",
      rationaleMd: "Review", digestWindowStart: "2026-01-01", digestWindowEnd: "2026-01-02",
    };
    const first = (await mcpRequest(auth, 1, "tools/call", {
      name: "machbar_review_intervention", arguments: args,
    })).json();
    expect(first.result.isError).not.toBe(true);
    ctx.handle.db.update(schema.interventions).set({ startDate: "2026-02-01" })
      .where(eq(schema.interventions.id, intervention.id)).run();
    const replay = (await mcpRequest(auth, 2, "tools/call", {
      name: "machbar_review_intervention", arguments: args,
    })).json();
    expect(replay.result.structuredContent).toEqual(first.result.structuredContent);
    expect(ctx.handle.db.select().from(schema.interventionAssessments).all()).toHaveLength(1);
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

  it("re-registers a revoked client for its owner and requires a post-cutoff token", async () => {
    const owner = await createLinkedMember();
    const session = createSession(ctx.handle.db, owner.id, 30).token;
    const headers = {
      cookie: `${SESSION_COOKIE}=${session}`,
      origin: oidc.publicUrl,
    };
    const payload = {
      name: "Original reader",
      scope: "work",
      credentialType: "pocket_id",
      issuerUrl: oidc.issuerUrl,
      clientId: "resettable-client",
      canRead: true,
      canWrite: true,
    };
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/integrations/mcp/agents",
      headers,
      payload,
    });
    expect(created.statusCode).toBe(201);
    const original = created.json().agent;
    expect((await ctx.app.inject({
      method: "GET",
      url: "/api/integrations/mcp/agents",
      headers,
    })).json()).toEqual([
      expect.objectContaining({ id: original.id, canReregister: false }),
    ]);
    const issuedAt = Math.floor(Date.now() / 1000) - 5;
    const oldToken = await machineToken(
      payload.clientId,
      [
        MCP_OPERATION_SCOPES.work.read,
        MCP_OPERATION_SCOPES.work.write,
        MCP_OPERATION_SCOPES.household.read,
        MCP_OPERATION_SCOPES.household.write,
      ],
      { issuedAt },
    );
    const oldAuthorization = oauthAuthorization(oldToken);
    expect((await mcpRequest(oldAuthorization, 1, "initialize")).statusCode).toBe(200);
    const auditRequest = await mcpRequest(oldAuthorization, 2, "tools/call", {
      name: "machbar_create_task",
      arguments: { title: "Original mapping audit" },
    });
    expect(auditRequest.statusCode).toBe(200);
    expect(
      ctx.handle.db.select().from(schema.mcpAgentAudit)
        .where(eq(schema.mcpAgentAudit.agentId, original.id)).all(),
    ).toHaveLength(1);

    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/integrations/mcp/agents/${original.id}`,
      headers,
    });
    expect(revoked.statusCode).toBe(204);
    expect((await ctx.app.inject({
      method: "GET",
      url: "/api/integrations/mcp/agents",
      headers,
    })).json()).toEqual([
      expect.objectContaining({ id: original.id, canReregister: true }),
    ]);
    const reset = await ctx.app.inject({
      method: "POST",
      url: `/api/integrations/mcp/agents/${original.id}/reregister`,
      headers,
      payload: {
        name: "Replacement writer",
        scope: "household",
        canRead: true,
        canWrite: true,
      },
    });
    expect(reset.statusCode).toBe(201);
    const replacement = reset.json().agent;
    expect(reset.json()).toMatchObject({
      token: null,
      agent: {
        memberId: owner.id,
        scope: "household",
        canRead: true,
        canWrite: true,
        revokedAt: null,
      },
    });
    expect(replacement.id).not.toBe(original.id);
    expect((await ctx.app.inject({
      method: "GET",
      url: "/api/integrations/mcp/agents",
      headers,
    })).json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: original.id, canReregister: false }),
      expect.objectContaining({ id: replacement.id, canReregister: false }),
    ]));
    const storedReplacement = ctx.handle.db
      .select()
      .from(schema.mcpAgents)
      .where(eq(schema.mcpAgents.id, replacement.id))
      .get();
    expect(storedReplacement?.iatNotBefore).toBeGreaterThan(issuedAt);
    expect(
      ctx.handle.db.select().from(schema.mcpAgents)
        .where(eq(schema.mcpAgents.id, original.id)).get()?.revokedAt,
    ).not.toBeNull();
    expect(
      ctx.handle.db.select().from(schema.mcpAgentAudit)
        .where(eq(schema.mcpAgentAudit.agentId, original.id)).all(),
    ).toHaveLength(1);

    const staleWrite = await mcpRequest(oldAuthorization, 3, "tools/call", {
      name: "machbar_create_task",
      arguments: { title: "Must not inherit replacement permissions" },
    });
    expect(staleWrite.statusCode).toBe(401);
    expect(staleWrite.json().error.code).toBe("mcp_oauth_invalid_token");
    expect(ctx.handle.sqlite.prepare(
      "SELECT count(*) AS count FROM work_items WHERE title = ?",
    ).get("Must not inherit replacement permissions")).toEqual({ count: 0 });

    const cutoff = storedReplacement!.iatNotBefore!;
    const sameSecond = await machineToken(
      payload.clientId,
      [MCP_OPERATION_SCOPES.household.write],
      { issuedAt: cutoff },
    );
    expect((await mcpRequest(
      oauthAuthorization(sameSecond),
      4,
      "initialize",
    )).statusCode).toBe(401);

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue((cutoff + 1) * 1000);
    try {
      const fresh = await machineToken(
        payload.clientId,
        [MCP_OPERATION_SCOPES.household.write],
        {
          issuedAt: cutoff + 1,
          expiration: cutoff + 300,
        },
      );
      const freshWrite = await mcpRequest(
        oauthAuthorization(fresh),
        5,
        "tools/call",
        {
          name: "machbar_create_task",
          arguments: { title: "Fresh token write" },
        },
      );
      expect(freshWrite.statusCode).toBe(200);
      expect(freshWrite.json().result.isError).not.toBe(true);
      expect(ctx.handle.sqlite.prepare(
        "SELECT count(*) AS count FROM work_items WHERE title = ?",
      ).get("Fresh token write")).toEqual({ count: 1 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("fails closed on a backward clock and carries live-token issuance into later reset cutoffs", async () => {
    const owner = await createLinkedMember();
    const session = createSession(ctx.handle.db, owner.id, 30).token;
    const headers = {
      cookie: `${SESSION_COOKIE}=${session}`,
      origin: oidc.publicUrl,
    };
    const clock = vi.spyOn(Date, "now");
    const resetAt = Math.floor(Date.now() / 1000);
    clock.mockReturnValue(resetAt * 1000);
    try {
      const created = await ctx.app.inject({
        method: "POST",
        url: "/api/integrations/mcp/agents",
        headers,
        payload: {
          name: "Original reader",
          scope: "work",
          credentialType: "pocket_id",
          issuerUrl: oidc.issuerUrl,
          clientId: "rollback-reset",
          canRead: true,
          canWrite: false,
        },
      });
      expect(created.statusCode).toBe(201);
      const originalId = created.json().agent.id as number;
      expect((await ctx.app.inject({
        method: "DELETE",
        url: `/api/integrations/mcp/agents/${originalId}`,
        headers,
      })).statusCode).toBe(204);

      const firstReset = await ctx.app.inject({
        method: "POST",
        url: `/api/integrations/mcp/agents/${originalId}/reregister`,
        headers,
        payload: {
          name: "First replacement",
          scope: "household",
          canRead: true,
          canWrite: false,
        },
      });
      expect(firstReset.statusCode).toBe(201);
      const firstReplacement = firstReset.json().agent;
      const oldTokenIat = resetAt + 61;
      const oldToken = await machineToken(
        "rollback-reset",
        [MCP_OPERATION_SCOPES.household.write],
        { issuedAt: oldTokenIat },
      );
      clock.mockReturnValue((resetAt + 2) * 1000);
      const acceptedOldToken = await mcpRequest(
        oauthAuthorization(oldToken),
        1,
        "tools/call",
        {
          name: "machbar_create_task",
          arguments: { title: "Accepted before second reset" },
        },
      );
      expect(acceptedOldToken.statusCode).toBe(403);
      expect(acceptedOldToken.json().error.code).toBe(
        "mcp_oauth_insufficient_scope",
      );
      expect(ctx.handle.db.select()
        .from(schema.mcpClientReservations)
        .where(eq(schema.mcpClientReservations.clientId, "rollback-reset"))
        .get()?.lastAcceptedIat).toBe(oldTokenIat);

      clock.mockReturnValue((resetAt + 3) * 1000);
      expect((await ctx.app.inject({
        method: "DELETE",
        url: `/api/integrations/mcp/agents/${firstReplacement.id}`,
        headers,
      })).statusCode).toBe(204);
      const auditCount = ctx.handle.db.select().from(schema.mcpAgentAudit)
        .where(eq(schema.mcpAgentAudit.agentId, firstReplacement.id))
        .all().length;

      clock.mockReturnValue((resetAt - 10) * 1000);
      const rollbackReset = await ctx.app.inject({
        method: "POST",
        url: `/api/integrations/mcp/agents/${firstReplacement.id}/reregister`,
        headers,
        payload: {
          name: "Rollback replacement",
          scope: "household",
          canRead: true,
          canWrite: true,
        },
      });
      expect(rollbackReset.statusCode).toBe(409);
      expect((await ctx.app.inject({
        method: "GET",
        url: "/api/integrations/mcp/agents",
        headers,
      })).json()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: firstReplacement.id, canReregister: false }),
      ]));
      const rejectedWhileRevoked = await mcpRequest(
        oauthAuthorization(oldToken),
        2,
        "tools/call",
        {
          name: "machbar_create_task",
          arguments: { title: "Must remain denied while revoked" },
        },
      );
      expect(rejectedWhileRevoked.statusCode).toBe(401);

      clock.mockReturnValue((resetAt + 62) * 1000);
      const secondReset = await ctx.app.inject({
        method: "POST",
        url: `/api/integrations/mcp/agents/${firstReplacement.id}/reregister`,
        headers,
        payload: {
          name: "Forward-time replacement",
          scope: "household",
          canRead: true,
          canWrite: true,
        },
      });
      expect(secondReset.statusCode).toBe(201);
      const finalAgent = ctx.handle.db.select().from(schema.mcpAgents)
        .where(eq(schema.mcpAgents.id, secondReset.json().agent.id))
        .get()!;
      expect(finalAgent.iatNotBefore).toBeGreaterThan(oldTokenIat);

      clock.mockReturnValue((resetAt + 62) * 1000);
      const staleAfterReset = await mcpRequest(
        oauthAuthorization(oldToken),
        3,
        "tools/call",
        {
          name: "machbar_create_task",
          arguments: { title: "Must not inherit replacement grants" },
        },
      );
      expect(staleAfterReset.statusCode).toBe(401);
      expect((await mcpRequest(
        oauthAuthorization(oldToken),
        4,
        "tools/list",
      )).statusCode).toBe(401);
      expect(ctx.handle.sqlite.prepare(
        "SELECT count(*) AS count FROM work_items WHERE title IN (?, ?)",
      ).get(
        "Accepted before second reset",
        "Must not inherit replacement grants",
      )).toEqual({ count: 0 });
      expect(ctx.handle.db.select().from(schema.mcpAgentAudit)
        .where(eq(schema.mcpAgentAudit.agentId, firstReplacement.id))
        .all()).toHaveLength(auditCount);
      expect(ctx.handle.db.select().from(schema.mcpAgentAudit)
        .where(eq(schema.mcpAgentAudit.agentId, finalAgent.id))
        .all()).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects unsafe re-registration and fails closed under concurrent attempts", async () => {
    const owner = await createLinkedMember();
    const other = await createLinkedMember("subject-other", "Alex");
    const session = (memberId: number) => ({
      cookie: `${SESSION_COOKIE}=${createSession(ctx.handle.db, memberId, 30).token}`,
      origin: oidc.publicUrl,
    });
    const initial = await ctx.app.inject({
      method: "POST",
      url: "/api/integrations/mcp/agents",
      headers: session(owner.id),
      payload: {
        name: "Original",
        scope: "work",
        credentialType: "pocket_id",
        issuerUrl: oidc.issuerUrl,
        clientId: "concurrent-reset",
        canRead: true,
        canWrite: false,
      },
    });
    expect(initial.statusCode).toBe(201);
    const agentId = initial.json().agent.id as number;
    expect((await ctx.app.inject({
      method: "DELETE",
      url: `/api/integrations/mcp/agents/${agentId}`,
      headers: session(owner.id),
    })).statusCode).toBe(204);

    const reset = (memberId: number, name: string) => ctx.app.inject({
      method: "POST",
      url: `/api/integrations/mcp/agents/${agentId}/reregister`,
      headers: session(memberId),
      payload: {
        name,
        scope: "household",
        canRead: true,
        canWrite: false,
      },
    });
    expect((await reset(other.id, "Cross-member")).statusCode).toBe(404);
    const responses = await Promise.all([
      reset(owner.id, "Concurrent one"),
      reset(owner.id, "Concurrent two"),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    expect(ctx.handle.db.select().from(schema.mcpAgents)
      .where(eq(schema.mcpAgents.clientId, "concurrent-reset"))
      .all().filter((agent) => agent.revokedAt === null)).toHaveLength(1);

    ctx.handle.db.delete(schema.members).where(eq(schema.members.id, owner.id)).run();
    expect((await reset(other.id, "Deleted-member reclaim")).statusCode).toBe(404);
    expect((await ctx.app.inject({
      method: "POST",
      url: "/api/integrations/mcp/agents",
      headers: session(other.id),
      payload: {
        name: "Cross-member create",
        scope: "work",
        credentialType: "pocket_id",
        issuerUrl: oidc.issuerUrl,
        clientId: "concurrent-reset",
        canRead: true,
        canWrite: false,
      },
    })).statusCode).toBe(409);
  });

  it("serializes a revoke racing explicit re-registration without multiple active mappings", async () => {
    const owner = await createLinkedMember();
    const headers = {
      cookie: `${SESSION_COOKIE}=${createSession(ctx.handle.db, owner.id, 30).token}`,
      origin: oidc.publicUrl,
    };
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/integrations/mcp/agents",
      headers,
      payload: {
        name: "Racing mapping",
        scope: "work",
        credentialType: "pocket_id",
        issuerUrl: oidc.issuerUrl,
        clientId: "revoke-reset-race",
        canRead: true,
        canWrite: false,
      },
    });
    expect(created.statusCode).toBe(201);
    const agentId = created.json().agent.id as number;
    const [revoked, reset] = await Promise.all([
      ctx.app.inject({
        method: "DELETE",
        url: `/api/integrations/mcp/agents/${agentId}`,
        headers,
      }),
      ctx.app.inject({
        method: "POST",
        url: `/api/integrations/mcp/agents/${agentId}/reregister`,
        headers,
        payload: {
          name: "Racing replacement",
          scope: "household",
          canRead: true,
          canWrite: false,
        },
      }),
    ]);
    expect(revoked.statusCode).toBe(204);
    expect([201, 409]).toContain(reset.statusCode);
    expect(ctx.handle.db.select().from(schema.mcpAgents)
      .where(eq(schema.mcpAgents.clientId, "revoke-reset-race"))
      .all().filter((agent) => agent.revokedAt === null)).toHaveLength(
        reset.statusCode === 201 ? 1 : 0,
      );
  });

  it("requires valid non-future issuance claims on machine tokens only", async () => {
    const owner = await createLinkedMember();
    createMachineMapping("iat-validation", owner.id, "household", true, false);
    const now = Math.floor(Date.now() / 1000);
    for (const invalid of [
      await machineToken("iat-validation", [MCP_OPERATION_SCOPES.household.read], {
        issuedAt: null,
      }),
      await machineToken("iat-validation", [MCP_OPERATION_SCOPES.household.read], {
        invalidIssuedAt: "not-a-number",
      }),
      await machineToken("iat-validation", [MCP_OPERATION_SCOPES.household.read], {
        issuedAt: now + 61,
      }),
      await machineToken("iat-validation", [MCP_OPERATION_SCOPES.household.read], {
        issuedAt: 1.5,
      }),
    ]) {
      const response = await mcpRequest(oauthAuthorization(invalid), 1, "initialize");
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe("mcp_oauth_invalid_token");
    }
    expect((await mcpRequest(
      oauthAuthorization(await token()),
      2,
      "initialize",
    )).statusCode).toBe(200);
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

  it("does not return task or project data to a write-only machine", async () => {
    const member = await createLinkedMember();
    createMachineMapping("write-only-items", member.id, "work", false, true);
    const auth = oauthAuthorization(await machineToken("write-only-items", [MCP_OPERATION_SCOPES.work.write]));
    const task = ctx.handle.db.insert(schema.workItems).values({
      title: "Existing private task", role: "task", status: "captured", scope: "work",
      ownerMemberId: member.id, ownerInheritanceMode: "explicit", notes: "Initial notes",
    }).returning().get();
    for (const [id, name, args] of [
      [1, "machbar_update_task", { taskId: task.id, expectedRevision: task.revision, dueDate: "2027-01-01", notes: "Updated task notes" }],
      [2, "machbar_create_project", { title: "Project" }],
    ] as const) {
      const response = await mcpRequest(auth, id, "tools/call", { name, arguments: args });
      expect(response.json().result.isError).not.toBe(true);
      expect(response.json().result.structuredContent).toEqual({ result: { ok: true } });
    }
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get())
      .toMatchObject({ dueDate: "2027-01-01", notes: "Updated task notes" });
    const project = ctx.handle.db.select().from(schema.workItems).all()
      .find((item) => item.title === "Project" && item.role === "story")!;
    const projectUpdate = await mcpRequest(auth, 4, "tools/call", {
      name: "machbar_update_project",
      arguments: { projectId: project.id, expectedRevision: project.revision, notes: "Updated project notes" },
    });
    expect(projectUpdate.json().result.structuredContent).toEqual({ result: { ok: true } });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()?.notes)
      .toBe("Updated project notes");
    const current = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()!;
    const converted = await mcpRequest(auth, 3, "tools/call", {
      name: "machbar_convert_task_to_project",
      arguments: { taskId: task.id, expectedRevision: current.revision, status: "backlog", expectedDescendantRevisions: [] },
    });
    expect(converted.json().result.structuredContent).toEqual({ result: { ok: true } });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()?.role).toBe("story");
  });

  it("enforces machine permissions and revocation for structured refinement writes", async () => {
    const member = await createLinkedMember();
    const mapping = createMachineMapping("refinement-writer", member.id, "household", false, true);
    const auth = oauthAuthorization(await machineToken("refinement-writer", [MCP_OPERATION_SCOPES.household.write]));
    const task = ctx.handle.db.insert(schema.workItems).values({ title: "Task", role: "task", status: "active" }).returning().get();
    const dependency = ctx.handle.db.insert(schema.workItems).values({ title: "Dependency", role: "task", status: "active" }).returning().get();
    const project = ctx.handle.db.insert(schema.workItems).values({ title: "Project", role: "story", status: "backlog" }).returning().get();
    const names = (await mcpRequest(auth, 1, "tools/list")).json().result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("machbar_manage_dependency");
    expect(names).toContain("machbar_manage_project_criterion");
    for (const [id, name, args] of [
      [2, "machbar_manage_dependency", { taskId: task.id, dependsOnTaskId: dependency.id, expectedRevision: task.revision, operation: "add" }],
      [3, "machbar_manage_project_criterion", { projectId: project.id, expectedRevision: project.revision, operation: "add", text: "Outcome" }],
    ] as const) {
      const response = await mcpRequest(auth, id, "tools/call", { name, arguments: args });
      expect(response.json().result.isError).not.toBe(true);
      expect(response.json().result.structuredContent).toEqual({ result: { ok: true } });
    }
    revokeMcpAgent(ctx.handle.db, mapping.id, member.id);
    const denied = await mcpRequest(auth, 4, "tools/call", {
      name: "machbar_manage_project_criterion",
      arguments: { projectId: project.id, expectedRevision: project.revision + 1, operation: "add", text: "Denied" },
    });
    expect(denied.statusCode).toBe(401);
    expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()).toHaveLength(1);
  });

  it("allows structured refinement through a delegated household credential", async () => {
    await createLinkedMember();
    const auth = oauthAuthorization(await token());
    const task = ctx.handle.db.insert(schema.workItems).values({ title: "Task", role: "task", status: "active" }).returning().get();
    const dependency = ctx.handle.db.insert(schema.workItems).values({ title: "Dependency", role: "task", status: "active" }).returning().get();
    const project = ctx.handle.db.insert(schema.workItems).values({ title: "Project", role: "story", status: "backlog" }).returning().get();
    const names = (await mcpRequest(auth, 1, "tools/list")).json().result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("machbar_manage_dependency");
    expect(names).toContain("machbar_manage_project_criterion");
    for (const [id, name, args] of [
      [2, "machbar_manage_dependency", { taskId: task.id, dependsOnTaskId: dependency.id, expectedRevision: task.revision, operation: "add" }],
      [3, "machbar_manage_project_criterion", { projectId: project.id, expectedRevision: project.revision, operation: "add", text: "Outcome" }],
    ] as const) {
      expect((await mcpRequest(auth, id, "tools/call", { name, arguments: args })).json().result.isError).not.toBe(true);
    }
    expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toHaveLength(1);
    expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()).toHaveLength(1);
  });

  it("rejects conversion after revoking the machine mapping", async () => {
    const member = await createLinkedMember();
    const mapping = createMachineMapping("conversion-revoked", member.id, "household", true, true);
    const auth = oauthAuthorization(await machineToken("conversion-revoked", [MCP_OPERATION_SCOPES.household.read, MCP_OPERATION_SCOPES.household.write]));
    const task = ctx.handle.db.insert(schema.workItems).values({ title: "Not converted", role: "task", status: "captured" }).returning().get();
    expect((await mcpRequest(auth, 1, "tools/list")).json().result.tools.map((tool: { name: string }) => tool.name)).toContain("machbar_convert_task_to_project");
    revokeMcpAgent(ctx.handle.db, mapping.id, member.id);
    const denied = await mcpRequest(auth, 2, "tools/call", {
      name: "machbar_convert_task_to_project",
      arguments: { taskId: task.id, expectedRevision: task.revision, status: "backlog", expectedDescendantRevisions: [] },
    });
    expect(denied.statusCode).toBe(401);
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()).toMatchObject({ role: "task", revision: task.revision });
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
    const revokedContextRead = await mcpRequest(
      oauthAuthorization(valid),
      4,
      "tools/call",
      {
        name: "machbar_get_household_ai_context",
        arguments: {},
      },
    );
    expect(revokedContextRead.statusCode).toBe(401);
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
