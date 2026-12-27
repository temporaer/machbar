import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { listResponsibilityHandoffs, offerResponsibility, resolveResponsibilityHandoff } from "../src/domain/responsibilityHandoffs.js";

const drizzleDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "drizzle");

describe("responsibility handoff attention migration", () => {
  it("upgrades existing data from 0036 and preserves handoff behavior across restart", () => {
    const currentJournal = JSON.parse(readFileSync(path.join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    expect(currentJournal.entries.find((entry) => entry.idx === 37)?.tag).toBe("0037_responsibility_handoffs");
    expect(currentJournal.entries.some((entry) => entry.tag === "0038_acknowledge_responsibility_handoff_attention")).toBe(false);
    const previousSnapshot = JSON.parse(readFileSync(path.join(drizzleDir, "meta", "0036_snapshot.json"), "utf8")) as { id: string };
    const finalSnapshot = JSON.parse(readFileSync(path.join(drizzleDir, "meta", "0037_snapshot.json"), "utf8")) as { prevId: string };
    expect(finalSnapshot.prevId).toBe(previousSnapshot.id);
    const dir = mkdtempSync(path.join(tmpdir(), "machbar-handoff-attention-migration-"));
    const priorMigrations = path.join(dir, "drizzle");
    cpSync(drizzleDir, priorMigrations, { recursive: true });
    const journalPath = path.join(priorMigrations, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number }>;
    };
    journal.entries = journal.entries.filter((entry) => entry.idx <= 36);
    writeFileSync(journalPath, JSON.stringify(journal));
    const databasePath = path.join(dir, "upgraded.sqlite");
    let upgraded = openDb(databasePath);
    const fresh = openDb(":memory:");
    try {
      upgraded.sqlite.pragma("foreign_keys = OFF");
      migrate(upgraded.db, { migrationsFolder: priorMigrations });
      upgraded.sqlite.pragma("foreign_keys = ON");
      upgraded.sqlite.exec(`
        INSERT INTO members (id, name, color) VALUES (7, 'Requester', 'blue'), (8, 'Recipient', 'red');
        INSERT INTO work_items
          (id, role, title, notes, status, owner_member_id, owner_inheritance_mode, task_kind, revision)
        VALUES (501, 'task', 'Existing task', 'Keep these notes', 'actionable', 7, 'explicit', 'action', 3);
      `);

      runMigrations(upgraded.db);
      runMigrations(upgraded.db);
      runMigrations(fresh.db);

      const schema = (sqlite: typeof upgraded.sqlite) => sqlite.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      ).all();
      expect(schema(upgraded.sqlite)).toEqual(schema(fresh.sqlite));
      expect(upgraded.sqlite.prepare("SELECT id, title, notes, owner_member_id, revision FROM work_items WHERE id = 501").get())
        .toEqual({ id: 501, title: "Existing task", notes: "Keep these notes", owner_member_id: 7, revision: 3 });
      expect(upgraded.sqlite.prepare("SELECT id, name, color FROM members ORDER BY id").all())
        .toEqual([{ id: 7, name: "Requester", color: "blue" }, { id: 8, name: "Recipient", color: "red" }]);

      const offer = offerResponsibility(upgraded.db, "task", 501, 8, 3, { actorMemberId: 7 });
      expect(() => upgraded.sqlite.prepare(`
        INSERT INTO responsibility_handoffs
          (work_item_id, entity_type, requester_member_id, recipient_member_id, status, requested_at, revision_at_request)
        VALUES (501, 'task', 7, 8, 'pending', '2026-01-01', 3)
      `).run()).toThrow(/UNIQUE constraint failed/);
      expect(() => upgraded.sqlite.prepare(`
        INSERT INTO responsibility_handoffs
          (work_item_id, entity_type, requester_member_id, recipient_member_id, status, requested_at, revision_at_request)
        VALUES (502, 'task', 7, 999, 'pending', '2026-01-01', 3)
      `).run()).toThrow(/FOREIGN KEY constraint failed/);

      resolveResponsibilityHandoff(upgraded.db, offer.id, "decline", { actorMemberId: 8 });
      expect(listResponsibilityHandoffs(upgraded.db, { actorMemberId: 7 }).find((row) => row.id === offer.id))
        .toMatchObject({ status: "declined", needsAttention: true, attentionAcknowledgedAt: null });
      const acknowledged = resolveResponsibilityHandoff(upgraded.db, offer.id, "retain", { actorMemberId: 7 });
      expect(acknowledged.attentionAcknowledgedAt).toEqual(expect.any(String));

      upgraded.close();
      upgraded = openDb(databasePath);
      runMigrations(upgraded.db);
      expect(listResponsibilityHandoffs(upgraded.db, { actorMemberId: 7 }).find((row) => row.id === offer.id))
        .toMatchObject({ status: "declined", needsAttention: false, attentionAcknowledgedAt: acknowledged.attentionAcknowledgedAt });
      expect(resolveResponsibilityHandoff(upgraded.db, offer.id, "retain", { actorMemberId: 7 }).attentionAcknowledgedAt)
        .toBe(acknowledged.attentionAcknowledgedAt);
      expect(upgraded.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(fresh.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      upgraded.close();
      fresh.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
