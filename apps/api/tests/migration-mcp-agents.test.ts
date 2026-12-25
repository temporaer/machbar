import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const drizzleDir = path.join(__dirname, "..", "drizzle");

function applyMigration(sqlite: ReturnType<typeof openDb>["sqlite"], file: string) {
  sqlite.exec(readFileSync(path.join(drizzleDir, file), "utf8"));
}

describe("MCP agent migrations", () => {
  it("preserves existing legacy agents and enforces unique active Pocket ID clients", () => {
    const { sqlite, close } = openDb(":memory:");
    try {
      applyMigration(sqlite, "0000_baseline.sql");
      applyMigration(sqlite, "0005_add_mcp_agents.sql");
      sqlite.exec(`
        INSERT INTO members (id, name, color) VALUES (7, 'Existing member', 'blue');
        INSERT INTO mcp_agents
          (id, name, member_id, scope, token_hash, created_at, last_used_at)
        VALUES
          (11, 'Existing bearer', 7, 'work', 'existing-hash', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      `);

      applyMigration(sqlite, "0034_mcp_pocket_id_clients.sql");
      applyMigration(sqlite, "0035_mcp_agent_audit.sql");
      applyMigration(sqlite, "0036_mcp_active_client_mapping.sql");

      const existing = sqlite
        .prepare(
          `SELECT id, name, member_id, scope, credential_type, token_hash,
                  issuer_url, client_id, can_read, can_write, created_at,
                  last_used_at, revoked_at
           FROM mcp_agents WHERE id = 11`,
        )
        .get();
      expect(existing).toEqual({
        id: 11,
        name: "Existing bearer",
        member_id: 7,
        scope: "work",
        credential_type: "bearer",
        token_hash: "existing-hash",
        issuer_url: null,
        client_id: null,
        can_read: 1,
        can_write: 1,
        created_at: "2026-01-01T00:00:00.000Z",
        last_used_at: "2026-01-02T00:00:00.000Z",
        revoked_at: null,
      });

      const insertMapping = sqlite.prepare(`
        INSERT INTO mcp_agents
          (name, member_id, scope, credential_type, issuer_url, client_id)
        VALUES (?, 7, 'work', 'pocket_id', 'https://id.example.test', 'site-client')
      `);
      insertMapping.run("Machine mapping");
      expect(() => insertMapping.run("Duplicate mapping")).toThrow();
      sqlite.exec("UPDATE mcp_agents SET revoked_at = '2026-01-03T00:00:00.000Z' WHERE id = 12");
      expect(() => insertMapping.run("Replacement mapping")).not.toThrow();
      applyMigration(sqlite, "0037_mcp_client_reservations.sql");
      expect(sqlite.prepare("SELECT issuer_url, client_id FROM mcp_client_reservations").all()).toEqual([
        { issuer_url: "https://id.example.test", client_id: "site-client" },
      ]);
      expect(sqlite.prepare("SELECT count(*) AS n FROM mcp_agents WHERE credential_type = 'pocket_id' AND revoked_at IS NULL").get()).toEqual({ n: 0 });
      sqlite.exec("DELETE FROM members WHERE id = 7");
      expect(sqlite.prepare("SELECT count(*) AS n FROM mcp_client_reservations").get()).toEqual({ n: 1 });
    } finally {
      close();
    }
  });
});
