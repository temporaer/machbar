import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { expect, it } from "vitest";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";

it("preserves existing context references and keeps home quiet when adding signal metadata", () => {
  const output = mkdtempSync(join(tmpdir(), "machbar-boolean-contexts-migration-"));
  const db = openDb(":memory:");
  try {
    cpSync(resolve("drizzle"), output, { recursive: true });
    const journalPath = join(output, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    expect(journal.entries.pop()?.tag).toBe("0041_context_notification_retirement");
    expect(journal.entries.at(-1)?.tag).toBe("0040_add_task_sepa_transfer");
    journal.entries.pop();
    unlinkSync(join(output, "0040_add_task_sepa_transfer.sql"));
    unlinkSync(join(output, "meta/0040_snapshot.json"));
    expect(journal.entries.at(-1)?.tag).toBe("0039_add_boolean_contexts");
    journal.entries.pop();
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    unlinkSync(join(output, "0039_add_boolean_contexts.sql"));
    unlinkSync(join(output, "meta/0039_snapshot.json"));

    db.sqlite.pragma("foreign_keys = OFF");
    migrate(db.db, { migrationsFolder: output });
    db.sqlite.pragma("foreign_keys = ON");
    db.sqlite.exec(`
      INSERT INTO physical_contexts (id, source, external_id, name, active, updated_at)
      VALUES
        (1, 'home_assistant', 'zone.home', 'Home', 1, '2026-01-01T00:00:00.000Z'),
        (2, 'home_assistant', 'zone.office', 'Office', 1, '2026-01-01T00:00:00.000Z');
      INSERT INTO work_items (id, role, title) VALUES (10, 'task', 'Existing work');
      INSERT INTO work_item_physical_contexts (work_item_id, context_id) VALUES (10, 2);
    `);

    runMigrations(db.db);
    runMigrations(db.db);

    expect(
      db.sqlite
        .prepare(
          "SELECT id, external_id, kind, applicability, notify_on_available, state, observed_at FROM physical_contexts ORDER BY id",
        )
        .all(),
    ).toEqual([
      {
        id: 1,
        external_id: "zone.home",
        kind: "zone",
        applicability: "person",
        notify_on_available: 0,
        state: "unknown",
        observed_at: null,
      },
      {
        id: 2,
        external_id: "zone.office",
        kind: "zone",
        applicability: "person",
        notify_on_available: 1,
        state: "unknown",
        observed_at: null,
      },
    ]);
    expect(
      db.sqlite
        .prepare("SELECT work_item_id, context_id FROM work_item_physical_contexts")
        .all(),
    ).toEqual([{ work_item_id: 10, context_id: 2 }]);
    expect(db.sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
    rmSync(output, { recursive: true, force: true });
  }
});
