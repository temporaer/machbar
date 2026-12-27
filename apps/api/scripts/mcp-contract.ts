import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { createMember } from "../src/domain/members.js";
import { createMcpAgent, createPocketIdMcpAgent } from "../src/integrations/mcp.js";
import { McpOAuthProvider } from "../src/integrations/mcpOAuth.js";
import * as schema from "../src/db/schema.js";
import { MCP_OPERATION_SCOPES, type Env } from "../src/env.js";

export async function exportContracts(): Promise<Record<string, unknown[]>> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "machbar-mcp-contract-"));
  const handle = openDb(":memory:");
  let app: ReturnType<typeof buildApp> | undefined;
  try {
    runMigrations(handle.db);
    const oidc = {
      issuerUrl: "https://issuer.example", clientId: "fixture", clientSecret: "fixture",
      publicUrl: "https://machbar.example", sessionTtlDays: 1,
    };
    const mcpOAuth = {
      resourceUrl: "https://machbar.example/api/mcp",
      requiredScope: "machbar:mcp:household" as const,
    };
    const keys = await generateKeyPair("RS256");
    const jwk = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256" };
    const provider = new McpOAuthProvider(oidc, mcpOAuth, {
      discover: async () => ({
        issuer: oidc.issuerUrl, authorizationEndpoint: `${oidc.issuerUrl}/authorize`,
        tokenEndpoint: `${oidc.issuerUrl}/token`, jwksUri: `${oidc.issuerUrl}/jwks`,
      }),
      jwksFetch: async () => Response.json({ keys: [jwk] }),
    });
    const env: Env = {
      port: 0, host: "127.0.0.1", dataDir, databaseFile: "unused.db",
      databasePath: ":memory:", basePath: "/", seedDatabase: false,
      webDistDir: path.join(dataDir, "no-web"), oidc, mcpOAuth,
      mcpTrustedProxyIps: [], push: null, paperless: null,
    };
    app = buildApp({ db: handle.db, env, mcpOAuthProvider: provider });
    const member = createMember(handle.db, "Fixture");
    handle.db.insert(schema.memberOidcIdentities).values({
      issuer: oidc.issuerUrl, subject: "fixture-member", memberId: member.id,
    }).run();
    const contracts: Record<string, unknown[]> = {};
    const discover = async (profile: string, token: string) => {
      const response = await app!.inject({
        method: "POST",
        url: "/api/mcp",
        headers: {
          authorization: ["Bearer", token].join(" "),
          accept: "application/json, text/event-stream",
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      });
      if (response.statusCode !== 200) throw new Error(`MCP discovery failed for ${profile}: ${response.statusCode}`);
      const result = response.json().result;
      if (!Array.isArray(result?.tools) || result.nextCursor) throw new Error("Incomplete MCP discovery");
      contracts[profile] = result.tools;
    };
    const sign = (claims: Record<string, unknown>, subject: string) => new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "fixture" })
      .setIssuer(oidc.issuerUrl).setAudience(mcpOAuth.resourceUrl)
      .setSubject(subject).setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
    for (const scope of ["household", "work"] as const) {
      const credential = createMcpAgent(handle.db, "Fixture", member.id, scope, "/api/mcp");
      await discover(`bearer-${scope}`, credential.token!);
      for (const [label, canRead, canWrite] of [
        ["read", true, false], ["write", false, true], ["read-write", true, true],
      ] as const) {
        const clientId = `fixture-${scope}-${label}`;
        createPocketIdMcpAgent(handle.db, {
          name: "Fixture", memberId: member.id, scope, issuerUrl: oidc.issuerUrl,
          expectedIssuer: oidc.issuerUrl, clientId, canRead, canWrite,
        }, "/api/mcp");
        const scopes = [
          ...(canRead ? [MCP_OPERATION_SCOPES[scope].read] : []),
          ...(canWrite ? [MCP_OPERATION_SCOPES[scope].write] : []),
        ];
        await discover(`pocket-id-${scope}-${label}`, await sign({
          client_id: clientId, scope: scopes.join(" "), scp: scopes,
        }, `client-${clientId}`));
      }
    }
    await discover("delegated-household", await sign({ scope: mcpOAuth.requiredScope }, "fixture-member"));
    return contracts;
  } finally {
    await app?.close();
    handle.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}
