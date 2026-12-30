import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { expect, it } from "vitest";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";

it("upgrades released 0039 tasks and materials without changing existing data", () => {
  const output = mkdtempSync(join(tmpdir(), "machbar-sepa-migration-"));
  const db = openDb(":memory:");
  try {
    cpSync(resolve("drizzle"), output, { recursive: true });
    const journalPath = join(output, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
    expect(journal.entries.pop()?.tag).toBe("0040_add_task_sepa_transfer");
    expect(journal.entries.at(-1)?.tag).toBe("0039_add_boolean_contexts");
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    unlinkSync(join(output, "0040_add_task_sepa_transfer.sql"));
    db.sqlite.pragma("foreign_keys = OFF");
    migrate(db.db, { migrationsFolder: output });
    db.sqlite.pragma("foreign_keys = ON");
    db.sqlite.exec(`
      INSERT INTO work_items (id, role, title, notes, task_kind, status)
      VALUES (1, 'task', 'Existing task', 'Existing notes', 'action', 'captured'),
             (2, 'task', 'Existing material', 'Material notes', 'reference', 'captured');
    `);
    const before = db.sqlite.prepare("SELECT * FROM work_items ORDER BY id").all();
    runMigrations(db.db);
    runMigrations(db.db);
    const after = db.sqlite.prepare("SELECT * FROM work_items ORDER BY id").all() as Array<Record<string, unknown>>;
    expect(after.map(({ sepa_transfer, ...row }) => {
      expect(sepa_transfer).toBeNull();
      return row;
    })).toEqual(before);
    expect(db.sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
    rmSync(output, { recursive: true, force: true });
  }
});
