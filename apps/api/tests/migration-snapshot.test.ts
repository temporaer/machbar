import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "../src/db/schema.js";
import { createSession, hashSecret } from "../src/auth/repository.js";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";

it("keeps the latest migration snapshot chained and produces no duplicate schema migration", () => {
  const output = mkdtempSync(join(tmpdir(), "machbar-schema-drift-"));
  try {
    cpSync(resolve("drizzle"), output, { recursive: true });
    const journal = JSON.parse(readFileSync(join(output, "meta/_journal.json"), "utf8"));
    const latest = journal.entries.at(-1);
    const prior = journal.entries.at(-2);
    const snapshot = JSON.parse(readFileSync(join(output, `meta/${String(latest.idx).padStart(4, "0")}_snapshot.json`), "utf8"));
    const preceding = JSON.parse(readFileSync(join(output, `meta/${String(prior.idx).padStart(4, "0")}_snapshot.json`), "utf8"));
    expect(snapshot.prevId).toBe(preceding.id);
    const before = readdirSync(output).filter(name => name.endsWith(".sql")).sort();
    execFileSync("drizzle-kit", ["generate", "--dialect", "sqlite", "--schema", "./src/db/schema.ts", "--out", output], {
      cwd: process.cwd(), timeout: 8000, stdio: ["ignore", "pipe", "pipe"],
    });
    expect(readdirSync(output).filter(name => name.endsWith(".sql")).sort()).toEqual(before);
  } finally { rmSync(output, { recursive: true, force: true }); }
}, 10000);

it("upgrades the released schema without backfilling foreground presence or losing sessions", () => {
  const output = mkdtempSync(join(tmpdir(), "machbar-presence-upgrade-"));
  const oldDb = openDb(":memory:");
  const freshDb = openDb(":memory:");
  try {
    cpSync(resolve("drizzle"), output, { recursive: true });
    const journalPath = join(output, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    journal.entries.splice(-4);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    unlinkSync(join(output, "0040_add_task_sepa_transfer.sql"));
    unlinkSync(join(output, "0041_context_notification_retirement.sql"));
    unlinkSync(join(output, "0039_add_boolean_contexts.sql"));
    unlinkSync(join(output, "0038_critical_attention.sql"));
    unlinkSync(join(output, "meta/0040_snapshot.json"));
    unlinkSync(join(output, "meta/0041_snapshot.json"));
    unlinkSync(join(output, "meta/0039_snapshot.json"));
    unlinkSync(join(output, "meta/0038_snapshot.json"));

    oldDb.sqlite.pragma("foreign_keys = OFF");
    try {
      migrate(oldDb.db, { migrationsFolder: output });
    } finally {
      oldDb.sqlite.pragma("foreign_keys = ON");
    }
    const member = oldDb.db.insert(schema.members)
      .values({ name: "Existing member", color: "#123456" }).returning().get();
    const session = createSession(oldDb.db, member.id, 30, new Date("2026-04-01T12:00:00.000Z"));

    runMigrations(oldDb.db);
    runMigrations(oldDb.db);
    runMigrations(freshDb.db);

    expect(oldDb.db.select().from(schema.members).all()).toHaveLength(1);
    expect(oldDb.db.select().from(schema.authSessions).get()?.tokenHash)
      .toBe(hashSecret(session.token));
    expect(oldDb.db.select().from(schema.memberForegroundPresence).all()).toEqual([]);
    expect(oldDb.db.select().from(schema.criticalAttentionCoverage).all()).toEqual([]);
    const schemaSql = "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";
    const upgradeSchema = oldDb.sqlite.prepare(schemaSql).all();
    const freshSchema = freshDb.sqlite.prepare(schemaSql).all();
    expect(upgradeSchema).toEqual(freshSchema);
    expect(oldDb.sqlite.pragma("foreign_key_check")).toEqual([]);
    expect(freshDb.sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    oldDb.close();
    freshDb.close();
    rmSync(output, { recursive: true, force: true });
  }
});

it("migrates only context receipts while retaining their identities and durable receipts", () => {
  const output = mkdtempSync(join(tmpdir(), "machbar-context-receipts-"));
  const oldDb = openDb(":memory:");
  try {
    cpSync(resolve("drizzle"), output, { recursive: true });
    const journalPath = join(output, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    journal.entries.pop();
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    unlinkSync(join(output, "0041_context_notification_retirement.sql"));
    unlinkSync(join(output, "meta/0041_snapshot.json"));
    oldDb.sqlite.pragma("foreign_keys = OFF");
    try {
      migrate(oldDb.db, { migrationsFolder: output });
    } finally {
      oldDb.sqlite.pragma("foreign_keys = ON");
    }
    const sqlite = oldDb.sqlite;
    sqlite.prepare("INSERT INTO members (id, name, color) VALUES (1, 'Mira', '#123456')").run();
    sqlite.prepare("INSERT INTO push_subscriptions (id, endpoint, member_id, p256dh, auth, locale) VALUES (9, 'https://push.example/device', 1, 'key', 'auth', 'de')").run();
    sqlite.prepare(`INSERT INTO notification_events
      (id, kind, recipient_member_id, entity_type, entity_id, entity_title, source_key)
      VALUES (?, ?, 1, 'task', 1, 'Task', ?)`).run(11, "context_entered", "old-context");
    sqlite.prepare(`INSERT INTO notification_events
      (id, kind, recipient_member_id, entity_type, entity_id, entity_title, source_key)
      VALUES (?, ?, 1, 'task', 1, 'Task', ?)`).run(12, "task_reminder", "old-reminder");
    sqlite.prepare("INSERT INTO notification_deliveries (id, notification_event_id, push_subscription_id, delivered_at) VALUES (?, ?, 9, ?)")
      .run(41, 11, "2026-01-01T00:00:00.000Z");
    sqlite.prepare("INSERT INTO notification_deliveries (id, notification_event_id, push_subscription_id, delivered_at) VALUES (?, ?, 9, ?)")
      .run(42, 12, "2026-01-01T00:01:00.000Z");

    runMigrations(oldDb.db);
    runMigrations(oldDb.db);
    expect(oldDb.db.select().from(schema.pushSubscriptions).get()?.contextEventCutoff).toBe(0);
    expect(oldDb.db.select().from(schema.contextNotificationDeliveries).all()).toEqual([{
      id: 41, notificationEventId: 11, pushSubscriptionId: 9, deliveredAt: "2026-01-01T00:00:00.000Z",
    }]);
    expect(oldDb.db.select().from(schema.notificationDeliveries).all()).toEqual([{
      id: 42, notificationEventId: 12, pushSubscriptionId: 9, deliveredAt: "2026-01-01T00:01:00.000Z",
    }]);
    sqlite.prepare("DELETE FROM push_subscriptions WHERE id = 9").run();
    expect(oldDb.db.select().from(schema.contextNotificationDeliveries).all()).toHaveLength(1);
    expect(oldDb.db.select().from(schema.notificationDeliveries).all()).toHaveLength(0);
    sqlite.prepare("DELETE FROM notification_events WHERE id = 11").run();
    expect(oldDb.db.select().from(schema.contextNotificationDeliveries).all()).toHaveLength(0);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  } finally {
    oldDb.close();
    rmSync(output, { recursive: true, force: true });
  }
});
