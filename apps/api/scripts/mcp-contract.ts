import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { createMember } from "../src/domain/members.js";
import { createMcpAgent } from "../src/integrations/mcp.js";
import type { Env } from "../src/env.js";

export async function exportBearerContracts(): Promise<Record<`bearer-${"household" | "work"}`, unknown[]>> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "machbar-mcp-contract-"));
  const handle = openDb(":memory:");
  let app: ReturnType<typeof buildApp> | undefined;
  try {
    runMigrations(handle.db);
    const env: Env = {
      port: 0, host: "127.0.0.1", dataDir, databaseFile: "unused.db",
      databasePath: ":memory:", basePath: "/", seedDatabase: false,
      webDistDir: path.join(dataDir, "no-web"), oidc: null, mcpOAuth: null,
      mcpTrustedProxyIps: [], push: null, paperless: null,
    };
    app = buildApp({ db: handle.db, env });
    const member = createMember(handle.db, "Fixture");
    const contracts = {} as Record<`bearer-${"household" | "work"}`, unknown[]>;
    for (const scope of ["household", "work"] as const) {
      const credential = createMcpAgent(handle.db, "Fixture", member.id, scope, "/api/mcp");
      const response = await app.inject({
        method: "POST",
        url: "/api/mcp",
        headers: {
          authorization: ["Bearer", credential.token].join(" "),
          accept: "application/json, text/event-stream",
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      });
      if (response.statusCode !== 200) throw new Error(`MCP discovery failed: ${response.statusCode}`);
      const result = response.json().result;
      if (!Array.isArray(result?.tools) || result.nextCursor) throw new Error("Incomplete MCP discovery");
      contracts[`bearer-${scope}`] = result.tools;
    }
    return contracts;
  } finally {
    await app?.close();
    handle.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}
