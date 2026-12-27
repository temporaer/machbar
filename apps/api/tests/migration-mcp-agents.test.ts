import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPair, jwtVerify, SignJWT } from "jose";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import {
  createPocketIdMcpAgent,
  listMcpAgents,
  reregisterPocketIdMcpAgent,
} from "../src/integrations/mcp.js";

const drizzleDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "drizzle");

describe("MCP agent migrations", () => {
  it("adds responsibility handoffs to a 0036 database without losing MCP agents", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "machbar-handoff-migration-"));
    const oldMigrations = path.join(dir, "drizzle");
    cpSync(drizzleDir, oldMigrations, { recursive: true });
    const journalPath = path.join(oldMigrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number }> };
    journal.entries = journal.entries.filter(entry => entry.idx <= 36);
    writeFileSync(journalPath, JSON.stringify(journal));
    const legacy = openDb(path.join(dir, "legacy.sqlite"));
    const fresh = openDb(":memory:");
    try {
      legacy.sqlite.pragma("foreign_keys = OFF");
      migrate(legacy.db, { migrationsFolder: oldMigrations });
      legacy.sqlite.pragma("foreign_keys = ON");
      legacy.sqlite.exec(`
        INSERT INTO members (id, name, color) VALUES (7, 'Existing member', 'blue');
        INSERT INTO mcp_agents (id, name, member_id, scope, token_hash)
        VALUES (11, 'Existing agent', 7, 'work', 'existing-hash');
      `);
      runMigrations(legacy.db);
      runMigrations(legacy.db);
      runMigrations(fresh.db);
      expect(legacy.sqlite.prepare("SELECT id, name, token_hash FROM mcp_agents").all())
        .toEqual([{ id: 11, name: "Existing agent", token_hash: "existing-hash" }]);
      expect(legacy.sqlite.prepare("SELECT count(*) AS n FROM responsibility_handoffs").get()).toEqual({ n: 0 });
      const schema = (sqlite: typeof legacy.sqlite) => sqlite.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN ('mcp_agents', 'mcp_agent_audit', 'mcp_client_reservations', 'responsibility_handoffs') ORDER BY type, name",
      ).all();
      expect(schema(legacy.sqlite)).toEqual(schema(fresh.sqlite));
      expect(legacy.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(fresh.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      legacy.close();
      fresh.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backfills verifiable client owners and leaves deleted or unknown owners ineligible", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "machbar-mcp-owner-migration-"));
    const oldMigrations = path.join(dir, "drizzle");
    cpSync(drizzleDir, oldMigrations, { recursive: true });
    const journalPath = path.join(oldMigrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number }>;
    };
    journal.entries = journal.entries.filter((entry) => entry.idx <= 34);
    writeFileSync(journalPath, JSON.stringify(journal));
    const legacy = openDb(path.join(dir, "legacy.sqlite"));
    try {
      legacy.sqlite.pragma("foreign_keys = OFF");
      migrate(legacy.db, { migrationsFolder: oldMigrations });
      legacy.sqlite.pragma("foreign_keys = ON");
      legacy.sqlite.exec(`
        INSERT INTO members (id, name, color)
        VALUES (7, 'Original owner', 'blue'), (8, 'Conflicting owner', 'red');
        INSERT INTO mcp_agents
          (id, name, member_id, scope, credential_type, issuer_url, client_id, revoked_at, last_used_at)
        VALUES
          (11, 'Revoked Pocket ID', 7, 'work', 'pocket_id',
            'https://id.example', 'owned-client', '2026-03-01',
            '2026-03-01T00:00:10.000Z'),
          (12, 'First ambiguous owner', 7, 'work', 'pocket_id',
            'https://id.example', 'ambiguous-client', '2026-03-01', NULL),
          (13, 'Second ambiguous owner', 8, 'work', 'pocket_id',
            'https://id.example', 'ambiguous-client', '2026-03-02', NULL);
        INSERT INTO mcp_client_reservations (issuer_url, client_id)
        VALUES ('https://id.example', 'ambiguous-client'),
          ('https://id.example', 'owned-client'),
          ('https://id.example', 'deleted-owner-client');
      `);
      runMigrations(legacy.db);

      expect(legacy.sqlite.prepare(`
        SELECT client_id, owner_member_id FROM mcp_client_reservations
        ORDER BY client_id
      `).all()).toEqual([
        { client_id: "ambiguous-client", owner_member_id: null },
        { client_id: "deleted-owner-client", owner_member_id: null },
        { client_id: "owned-client", owner_member_id: 7 },
      ]);
      expect(legacy.sqlite.prepare(
        "SELECT iat_not_before FROM mcp_agents WHERE id = 11",
      ).get()).toEqual({ iat_not_before: null });
      legacy.sqlite.prepare("DELETE FROM members WHERE id = 7").run();
      expect(legacy.sqlite.prepare(
        "SELECT owner_member_id FROM mcp_client_reservations WHERE client_id = 'owned-client'",
      ).get()).toEqual({ owner_member_id: 7 });
      expect(legacy.sqlite.prepare(`
        SELECT last_observed_at, last_accepted_iat
        FROM mcp_client_reservations
        WHERE client_id = 'owned-client'
      `).get()).toEqual({
        last_observed_at: expect.any(Number),
        last_accepted_iat:
          Math.floor(Date.parse("2026-03-01T00:00:10.000Z") / 1000) + 60,
      });
      expect(legacy.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      legacy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a legacy reservation ineligible after 0036 even when an unseen future-iAT token was valid", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "machbar-mcp-future-iat-upgrade-"));
    const oldMigrations = path.join(dir, "drizzle");
    cpSync(drizzleDir, oldMigrations, { recursive: true });
    const journalPath = path.join(oldMigrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number }>;
    };
    journal.entries = journal.entries.filter((entry) => entry.idx <= 35);
    writeFileSync(journalPath, JSON.stringify(journal));
    const legacy = openDb(path.join(dir, "legacy.sqlite"));
    try {
      legacy.sqlite.pragma("foreign_keys = OFF");
      migrate(legacy.db, { migrationsFolder: oldMigrations });
      legacy.sqlite.pragma("foreign_keys = ON");
      legacy.sqlite.exec(`
        INSERT INTO members (id, name, color)
        VALUES (7, 'Original owner', 'blue'), (8, 'Other member', 'red');
        INSERT INTO mcp_agents
          (id, name, member_id, scope, credential_type, issuer_url, client_id,
            last_used_at, revoked_at)
        VALUES
          (21, 'Legacy client', 7, 'household', 'pocket_id',
            'https://id.example', 'legacy-client',
            '2026-12-27T00:00:00.000Z', '2026-12-27T00:01:00.000Z');
        INSERT INTO mcp_client_reservations
          (issuer_url, client_id, owner_member_id)
        VALUES ('https://id.example', 'legacy-client', 7);
      `);

      const { publicKey, privateKey } = await generateKeyPair("RS256");
      const issuedAt = Math.floor(Date.now() / 1000) + 3600;
      const token = await new SignJWT({
        client_id: "legacy-client",
        scope: "machbar:mcp:household:read",
        scp: ["machbar:mcp:household:read"],
      })
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer("https://id.example")
        .setSubject("client-legacy-client")
        .setAudience("https://machbar.example/api/mcp")
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + 300)
        .sign(privateKey);
      const acceptedByLegacyJwtChecks = await jwtVerify(token, publicKey, {
        issuer: "https://id.example",
        audience: "https://machbar.example/api/mcp",
        requiredClaims: ["exp"],
        clockTolerance: 60,
        algorithms: ["RS256"],
      });
      expect(acceptedByLegacyJwtChecks.payload.iat).toBe(issuedAt);

      runMigrations(legacy.db);
      expect(listMcpAgents(legacy.db, 7)).toEqual([
        expect.objectContaining({
          id: 21,
          canReregister: false,
          resetUnsafe: false,
        }),
      ]);
      expect(() => reregisterPocketIdMcpAgent(legacy.db, {
        agentId: 21,
        memberId: 7,
      })).toThrow(/new client ID/);

      const clock = vi.spyOn(Date, "now")
        .mockReturnValue((issuedAt - 60) * 1000);
      try {
        expect(() => reregisterPocketIdMcpAgent(legacy.db, {
          agentId: 21,
          memberId: 7,
        })).toThrow(/new client ID/);
      } finally {
        clock.mockRestore();
      }

      const newClient = {
        name: "Replacement",
        memberId: 7,
        scope: "household" as const,
        issuerUrl: "https://id.example",
        expectedIssuer: "https://id.example",
        clientId: "new-client",
        canRead: true,
        canWrite: false,
      };
      expect(createPocketIdMcpAgent(legacy.db, newClient, "/api/mcp").agent)
        .toMatchObject({ clientId: "new-client", revokedAt: null });
      expect(() => createPocketIdMcpAgent(
        legacy.db,
        { ...newClient, memberId: 8, clientId: "legacy-client" },
        "/api/mcp",
      )).toThrow();
      expect(legacy.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      legacy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("upgrades the 0033 database without losing legacy agents and matches a fresh database", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "machbar-mcp-migration-"));
    const oldMigrations = path.join(dir, "drizzle");
    cpSync(drizzleDir, oldMigrations, { recursive: true });
    const journalPath = path.join(oldMigrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number }> };
    journal.entries = journal.entries.filter(entry => entry.idx <= 33);
    writeFileSync(journalPath, JSON.stringify(journal));
    const legacy = openDb(path.join(dir, "legacy.sqlite"));
    const fresh = openDb(":memory:");
    try {
      legacy.sqlite.pragma("foreign_keys = OFF");
      migrate(legacy.db, { migrationsFolder: oldMigrations });
      legacy.sqlite.pragma("foreign_keys = ON");
      legacy.sqlite.exec(`
        INSERT INTO members (id, name, color) VALUES (7, 'Existing member', 'blue'), (8, 'Other member', 'red');
        INSERT INTO mcp_agents (id, name, member_id, scope, token_hash, created_at, last_used_at, revoked_at)
        VALUES
          (11, 'Active', 7, 'work', 'active-hash', '2026-01-01', '2026-01-02', NULL),
          (12, 'Revoked', 7, 'household', 'revoked-hash', '2026-02-01', '2026-02-02', '2026-02-03');
      `);
      runMigrations(legacy.db);
      runMigrations(fresh.db);

      expect(legacy.sqlite.prepare(`SELECT id, name, member_id, scope, token_hash, created_at, last_used_at,
        revoked_at, credential_type, issuer_url, client_id, can_read, can_write FROM mcp_agents ORDER BY id`).all()).toEqual([
        { id: 11, name: "Active", member_id: 7, scope: "work", token_hash: "active-hash",
          created_at: "2026-01-01", last_used_at: "2026-01-02", revoked_at: null,
          credential_type: "bearer", issuer_url: null, client_id: null, can_read: 1, can_write: 1 },
        { id: 12, name: "Revoked", member_id: 7, scope: "household", token_hash: "revoked-hash",
          created_at: "2026-02-01", last_used_at: "2026-02-02", revoked_at: "2026-02-03",
          credential_type: "bearer", issuer_url: null, client_id: null, can_read: 1, can_write: 1 },
      ]);
      const schema = (sqlite: typeof legacy.sqlite) => sqlite.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN ('mcp_agents', 'mcp_agent_audit', 'mcp_client_reservations') ORDER BY type, name",
      ).all();
      expect(schema(legacy.sqlite)).toEqual(schema(fresh.sqlite));
      expect(legacy.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(fresh.sqlite.pragma("foreign_key_check")).toEqual([]);

      const input = {
        name: "Machine", memberId: 7, scope: "work" as const,
        issuerUrl: "https://id.example.test", expectedIssuer: "https://id.example.test",
        clientId: "dedicated-client", canRead: true, canWrite: false,
      };
      createPocketIdMcpAgent(legacy.db, input, "/api/mcp");
      expect(() => legacy.sqlite.prepare(`INSERT INTO mcp_agents
        (name, member_id, scope, credential_type, issuer_url, client_id)
        VALUES ('Duplicate', 8, 'work', 'pocket_id', ?, ?)`).run(input.issuerUrl, input.clientId)).toThrow();
      legacy.sqlite.exec("UPDATE mcp_agents SET revoked_at = '2026-03-01' WHERE credential_type = 'pocket_id'");
      expect(() => createPocketIdMcpAgent(legacy.db, input, "/api/mcp")).toThrow();
      expect(() => createPocketIdMcpAgent(legacy.db, { ...input, memberId: 8 }, "/api/mcp")).toThrow();
      legacy.sqlite.exec("DELETE FROM members WHERE id = 7");
      expect(() => createPocketIdMcpAgent(legacy.db, { ...input, memberId: 8 }, "/api/mcp")).toThrow();
      expect(legacy.sqlite.prepare("SELECT issuer_url, client_id FROM mcp_client_reservations").all())
        .toEqual([{ issuer_url: input.issuerUrl, client_id: input.clientId }]);
      expect(() => createPocketIdMcpAgent(legacy.db, { ...input, memberId: 8, clientId: "fresh-client" }, "/api/mcp")).not.toThrow();
      expect(legacy.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      legacy.close();
      fresh.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
