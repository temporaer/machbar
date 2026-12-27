import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";

const drizzleDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "drizzle");

describe("responsibility handoff attention migration", () => {
  it("adds acknowledgement without losing handoff history and matches a fresh database", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "machbar-handoff-attention-migration-"));
    const priorMigrations = path.join(dir, "drizzle");
    cpSync(drizzleDir, priorMigrations, { recursive: true });
    const journalPath = path.join(priorMigrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number }>;
    };
    journal.entries = journal.entries.filter((entry) => entry.idx <= 37);
    writeFileSync(journalPath, JSON.stringify(journal));
    const upgraded = openDb(path.join(dir, "upgraded.sqlite"));
    const fresh = openDb(":memory:");
    try {
      upgraded.sqlite.pragma("foreign_keys = OFF");
      migrate(upgraded.db, { migrationsFolder: priorMigrations });
      upgraded.sqlite.pragma("foreign_keys = ON");
      upgraded.sqlite.exec(`
        INSERT INTO members (id, name, color) VALUES (7, 'Requester', 'blue'), (8, 'Recipient', 'red');
        INSERT INTO responsibility_handoffs
          (id, work_item_id, entity_type, requester_member_id, recipient_member_id,
           status, requested_at, resolved_at, resolved_by_member_id, revision_at_request,
           overdue_push_covered_at)
        VALUES
          (41, 501, 'task', 7, 8, 'declined', '2026-01-01T10:00:00.000Z',
           '2026-01-02T10:00:00.000Z', 8, 3, NULL);
      `);

      runMigrations(upgraded.db);
      runMigrations(upgraded.db);
      runMigrations(fresh.db);

      expect(upgraded.sqlite.prepare(`
        SELECT id, work_item_id, status, requested_at, resolved_at,
          resolved_by_member_id, revision_at_request, overdue_push_covered_at,
          attention_acknowledged_at
        FROM responsibility_handoffs
      `).all()).toEqual([{
        id: 41,
        work_item_id: 501,
        status: "declined",
        requested_at: "2026-01-01T10:00:00.000Z",
        resolved_at: "2026-01-02T10:00:00.000Z",
        resolved_by_member_id: 8,
        revision_at_request: 3,
        overdue_push_covered_at: null,
        attention_acknowledged_at: null,
      }]);
      const schema = (sqlite: typeof upgraded.sqlite) => sqlite.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name = 'responsibility_handoffs' ORDER BY type, name",
      ).all();
      expect(schema(upgraded.sqlite)).toEqual(schema(fresh.sqlite));
      expect(upgraded.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(fresh.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      upgraded.close();
      fresh.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
