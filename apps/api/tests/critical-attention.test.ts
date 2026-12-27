import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../src/db/schema.js";
import { enqueueOverdueResponsibilityHandoffs } from "../src/notifications/outbox.js";
import {
  enqueueCriticalAttention,
  INACTIVE_FOREGROUND_THRESHOLD_MS,
} from "../src/notifications/criticalAttention.js";
import { dispatchNotificationEvents } from "../src/notifications/delivery.js";
import {
  closeTestContext,
  createTestContext,
  insertTestProject,
  insertTestTask,
  type TestContext,
} from "./helpers.js";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import {
  listResponsibilityHandoffs,
  offerResponsibility,
  resolveResponsibilityHandoff,
} from "../src/domain/responsibilityHandoffs.js";

const now = new Date("2026-04-02T12:00:00.000Z");
const subscription = {
  endpoint: "https://push.example/critical-attention",
  p256dh: "p256dh",
  auth: "auth",
  locale: "en",
  timezone: "UTC",
} as const;

describe("critical attention fallback", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
    ctx.handle.db.insert(schema.householdSettings)
      .values({ key: "timezone", value: "UTC" })
      .onConflictDoUpdate({
        target: schema.householdSettings.key,
        set: { value: "UTC" },
      }).run();
  });

  afterEach(async () => {
    await closeTestContext(ctx);
  });

  function member(name = "Hannes") {
    return ctx.handle.db.insert(schema.members)
      .values({ name, color: "#123456" }).returning().get();
  }

  function subscribe(
    memberId: number,
    endpoint: string = subscription.endpoint,
    locale: "de" | "en" = "en",
  ) {
    ctx.handle.db.insert(schema.pushSubscriptions)
      .values({ ...subscription, endpoint, locale, memberId }).run();
  }

  function setPresence(memberId: number, lastForegroundAt: string) {
    ctx.handle.db.insert(schema.memberForegroundPresence)
      .values({ memberId, lastForegroundAt }).run();
  }

  it("requires a real baseline and becomes eligible at 24 hours, not before", () => {
    const recipient = member();
    subscribe(recipient.id);
    insertTestTask(ctx.handle.db, { title: "Overdue", dueDate: "2026-04-01" });

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(0);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(0);

    setPresence(
      recipient.id,
      new Date(now.getTime() - INACTIVE_FOREGROUND_THRESHOLD_MS + 1).toISOString(),
    );
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(0);

    ctx.handle.db.update(schema.memberForegroundPresence)
      .set({ lastForegroundAt: new Date(now.getTime() - INACTIVE_FOREGROUND_THRESHOLD_MS).toISOString() })
      .run();
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(0);
  });

  it("aggregates only genuine deadlines, keeps payload private, and does not repeat covered work", async () => {
    const recipient = member();
    subscribe(recipient.id);
    subscribe(recipient.id, "https://push.example/critical-attention-de", "de");
    setPresence(recipient.id, "2026-04-01T12:00:00.000Z");
    insertTestTask(ctx.handle.db, { title: "Overdue private title", dueDate: "2026-04-01" });
    insertTestTask(ctx.handle.db, { title: "Today private title", dueDate: "2026-04-02", priority: 5 });
    insertTestTask(ctx.handle.db, { title: "Important private title", dueDate: "2026-04-04", priority: 2 });
    insertTestTask(ctx.handle.db, { title: "Normal priority", dueDate: "2026-04-03", priority: 3 });
    insertTestTask(ctx.handle.db, { title: "Planned only", scheduledDate: "2026-04-02" });
    insertTestTask(ctx.handle.db, { title: "Reference", taskKind: "reference", dueDate: "2026-04-01" });

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(0);
    const event = ctx.handle.db.select().from(schema.notificationEvents).get()!;
    expect(event).toMatchObject({
      kind: "critical_attention_batch",
      recipientMemberId: recipient.id,
      entityTitle: JSON.stringify({ overdue: 1, today: 1, overdueProject: 0, todayProject: 0, important: 1, incoming: 0, declined: 0 }),
    });
    expect(event.sourceKey).not.toContain("private title");

    const sent: string[] = [];
    await dispatchNotificationEvents(
      ctx.handle.db,
      { send: async (_device, payload) => { sent.push(payload); } },
      { error: vi.fn() },
      now,
    );
    expect(sent).toHaveLength(2);
    const payloads = sent.map((body) => JSON.parse(body) as {
      kind: string;
      title: string;
      body: string;
      entity: unknown;
      recipientMemberId: number;
    });
    const payload = payloads.find((entry) => entry.body.includes("items need"))!;
    expect(payload).toMatchObject({
      kind: "critical_attention_batch",
      entity: null,
      recipientMemberId: recipient.id,
    });
    expect(payload.body).toContain("3 items need your attention");
    expect(payload.body).not.toContain("private title");
    expect(sent[0]).not.toContain("Overdue private title");
    expect(payloads.find((entry) => entry.body.includes("Dinge brauchen"))?.body)
      .toContain("3 Dinge brauchen deine Aufmerksamkeit");
    expect(sent[1]).not.toContain("private title");

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(0);
    expect(ctx.handle.db.select().from(schema.criticalAttentionCoverage).all()).toHaveLength(3);
  });

  it("records meaningful urgency escalation once and drops stale events after a visit", async () => {
    const recipient = member();
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    const task = insertTestTask(ctx.handle.db, {
      title: "Deadline",
      dueDate: "2026-04-02",
      ownerMemberId: recipient.id,
      ownerInheritanceMode: "explicit",
    });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);

    ctx.handle.db.update(schema.workItems)
      .set({ dueDate: "2026-04-01" })
      .where(eq(schema.workItems.id, task.id)).run();
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    expect(ctx.handle.db.select().from(schema.criticalAttentionCoverage).all()).toHaveLength(2);

    ctx.handle.db.update(schema.memberForegroundPresence)
      .set({ lastForegroundAt: now.toISOString() })
      .where(eq(schema.memberForegroundPresence.memberId, recipient.id)).run();
    const send = vi.fn();
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() }, now);
    expect(send).not.toHaveBeenCalled();
    const pending = ctx.handle.db.select().from(schema.notificationEvents)
      .where(isNull(schema.notificationEvents.processedAt)).all();
    expect(pending).toHaveLength(0);
  });

  it("uses the household calendar date across a DST boundary", () => {
    const recipient = member();
    subscribe(recipient.id);
    ctx.handle.db.update(schema.householdSettings)
      .set({ value: "Europe/Berlin" })
      .where(eq(schema.householdSettings.key, "timezone")).run();
    const dstBoundary = new Date("2026-03-29T22:30:00.000Z");
    setPresence(recipient.id, "2026-03-28T20:00:00.000Z");
    insertTestTask(ctx.handle.db, {
      title: "Local today",
      dueDate: "2026-03-30",
      ownerMemberId: recipient.id,
      ownerInheritanceMode: "explicit",
    });

    expect(enqueueCriticalAttention(ctx.handle.db, dstBoundary)).toBe(1);
    expect(ctx.handle.db.select().from(schema.notificationEvents).get()?.entityTitle)
      .toBe(JSON.stringify({ overdue: 0, today: 1, overdueProject: 0, todayProject: 0, important: 0, incoming: 0, declined: 0 }));
  });

    it("keeps important real deadlines eligible regardless of Today planning lanes", async () => {
      const recipient = member();
      const other = member("Other");
      subscribe(recipient.id);
      setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
      insertTestTask(ctx.handle.db, {
        title: "Planned",
        dueDate: "2026-04-03",
        scheduledDate: "2026-04-02",
        priority: 1,
        ownerMemberId: recipient.id,
        ownerInheritanceMode: "explicit",
      });
      insertTestTask(ctx.handle.db, {
        title: "Revisit",
        dueDate: "2026-04-03",
        revisitAt: "2026-04-02T10:00:00.000Z",
        priority: 2,
      });
      const changed = insertTestTask(ctx.handle.db, {
        title: "Planned after enqueue",
        dueDate: "2026-04-03",
        priority: 1,
      });
      insertTestTask(ctx.handle.db, {
        title: "Other owner",
        dueDate: "2026-04-03",
        scheduledDate: "2026-04-02",
        priority: 1,
        ownerMemberId: other.id,
        ownerInheritanceMode: "explicit",
      });
      insertTestTask(ctx.handle.db, {
        title: "Completed",
        dueDate: "2026-04-03",
        scheduledDate: "2026-04-02",
        priority: 1,
        status: "done",
      });

      expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
      const event = ctx.handle.db.select().from(schema.notificationEvents).get()!;
      expect(JSON.parse(event.entityTitle).important).toBe(3);
      ctx.handle.db.update(schema.workItems)
        .set({ scheduledDate: "2026-04-02" })
        .where(eq(schema.workItems.id, changed.id)).run();
      const sent: string[] = [];
      await dispatchNotificationEvents(
        ctx.handle.db,
        { send: async (_device, payload) => { sent.push(payload); } },
        { error: vi.fn() },
        now,
      );
      expect(JSON.parse(sent[0]!).body).toContain("3 important");
    });

  it("includes open project deadlines without inheriting task priority", () => {
    const recipient = member();
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    insertTestProject(ctx.handle.db, {
      title: "Project overdue",
      status: "active",
      dueDate: "2026-04-01",
      ownerMemberId: recipient.id,
    });
    insertTestProject(ctx.handle.db, {
      title: "Project today",
      status: "backlog",
      dueDate: "2026-04-02",
      ownerMemberId: recipient.id,
    });
    insertTestProject(ctx.handle.db, {
      title: "Archived project",
      status: "archived",
      dueDate: "2026-04-01",
      ownerMemberId: recipient.id,
    });

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    expect(ctx.handle.db.select().from(schema.notificationEvents).get()?.entityTitle)
      .toBe(JSON.stringify({ overdue: 0, today: 0, overdueProject: 1, todayProject: 1, important: 0, incoming: 0, declined: 0 }));
  });

  it("rechecks effective ownership before delivery", async () => {
    const recipient = member();
    const other = member("Other");
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    const task = insertTestTask(ctx.handle.db, {
      title: "No longer mine",
      dueDate: "2026-04-01",
      ownerMemberId: recipient.id,
      ownerInheritanceMode: "explicit",
    });

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    ctx.handle.db.update(schema.workItems)
      .set({ ownerMemberId: other.id })
      .where(eq(schema.workItems.id, task.id)).run();

    const send = vi.fn();
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() }, now);
    expect(send).not.toHaveBeenCalled();
  });

  it("counts declined attention and deadline once and preserves the deadline when acknowledged", async () => {
    const sender = member();
    subscribe(sender.id);
    setPresence(sender.id, "2026-04-01T11:00:00.000Z");
    const task = insertTestTask(ctx.handle.db, {
      title: "Declined task",
      dueDate: "2026-04-02",
      ownerMemberId: sender.id,
      ownerInheritanceMode: "explicit",
    });
    const recipient = member("Decliner");
    const offer = offerResponsibility(
      ctx.handle.db,
      "task",
      task.id,
      recipient.id,
      task.revision,
      { actorMemberId: sender.id },
    );
    resolveResponsibilityHandoff(
      ctx.handle.db,
      offer.id,
      "decline",
      { actorMemberId: recipient.id },
    );
    expect(listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: sender.id }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: offer.id, needsAttention: true })]));

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    expect(ctx.handle.db.select().from(schema.notificationEvents).get()?.entityTitle)
      .toBe(JSON.stringify({ overdue: 0, today: 0, overdueProject: 0, todayProject: 0, important: 0, incoming: 0, declined: 1 }));
    ctx.handle.db.update(schema.responsibilityHandoffs)
      .set({ attentionAcknowledgedAt: now.toISOString() })
      .where(eq(schema.responsibilityHandoffs.workItemId, task.id)).run();

    const send = vi.fn();
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() }, now);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![1] as string).body).toContain("1 task due today");
    expect(JSON.parse(send.mock.calls[0]![1] as string).body).not.toContain("declined handoff");
  });

  it("drops acknowledged declined attention when no other fact remains live", async () => {
    const sender = member();
    const recipient = member("Decliner");
    subscribe(sender.id);
    setPresence(sender.id, "2026-04-01T11:00:00.000Z");
    const task = insertTestTask(ctx.handle.db, {
      title: "Declined without deadline", ownerMemberId: sender.id, ownerInheritanceMode: "explicit",
    });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient.id, task.revision, { actorMemberId: sender.id });
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "decline", { actorMemberId: recipient.id });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ attentionAcknowledgedAt: now.toISOString() })
      .where(eq(schema.responsibilityHandoffs.id, offer.id)).run();
    const send = vi.fn();
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() }, now);
    expect(send).not.toHaveBeenCalled();
  });

  it("retries only devices without a prior successful delivery", async () => {
    const recipient = member();
    const firstEndpoint = subscription.endpoint;
    const secondEndpoint = "https://push.example/critical-attention-second";
    subscribe(recipient.id, firstEndpoint);
    subscribe(recipient.id, secondEndpoint);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    insertTestTask(ctx.handle.db, { title: "Retry safely", dueDate: "2026-04-01" });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);

    let failSecond = true;
    const attempts: string[] = [];
    const transport = {
      send: async (device: { endpoint: string }) => {
        attempts.push(device.endpoint);
        if (device.endpoint === secondEndpoint && failSecond) throw new Error("temporary");
      },
    };
    await dispatchNotificationEvents(ctx.handle.db, transport, { error: vi.fn() }, now);
    expect(attempts).toEqual([firstEndpoint, secondEndpoint]);
    expect(ctx.handle.db.select().from(schema.notificationEvents).get()?.processedAt).toBeNull();
    failSecond = false;
    await dispatchNotificationEvents(ctx.handle.db, transport, { error: vi.fn() }, now);
    expect(attempts).toEqual([firstEndpoint, secondEndpoint, secondEndpoint]);
    expect(ctx.handle.db.select().from(schema.notificationEvents).get()?.processedAt).toBe(now.toISOString());
  });

  it("coalesces pending facts separately for each device after partial failure", async () => {
    const recipient = member();
    const second = "https://push.example/second";
    subscribe(recipient.id);
    subscribe(recipient.id, second);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    insertTestTask(ctx.handle.db, { title: "First", dueDate: "2026-04-01" });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (device) => { if (device.endpoint === second) throw new Error("offline"); },
    }, { error: vi.fn() }, now);
    insertTestTask(ctx.handle.db, { title: "Second", dueDate: "2026-04-01" });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    const sent: { endpoint: string; body: string }[] = [];
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (device, payload) => { sent.push({ endpoint: device.endpoint, body: JSON.parse(payload).body }); },
    }, { error: vi.fn() }, now, 1);
    expect(sent).toHaveLength(2);
    expect(sent.find((item) => item.endpoint === subscription.endpoint)?.body).toContain("1 overdue task");
    expect(sent.find((item) => item.endpoint === second)?.body).toContain("2 overdue tasks");
    expect(ctx.handle.db.select().from(schema.notificationDeliveries).all()).toHaveLength(4);
    expect(ctx.handle.db.select().from(schema.notificationEvents).where(isNull(schema.notificationEvents.processedAt)).all()).toHaveLength(0);
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(0);
  });

  it("coalesces newly eligible work with an entirely undelivered failed batch", async () => {
    const recipient = member();
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    insertTestTask(ctx.handle.db, { title: "First", dueDate: "2026-04-01" });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async () => { throw new Error("offline"); },
    }, { error: vi.fn() }, now);
    expect(ctx.handle.db.select().from(schema.notificationDeliveries).all()).toHaveLength(0);
    insertTestTask(ctx.handle.db, { title: "Second", dueDate: "2026-04-01" });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    const sent: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (_device, payload) => { sent.push(JSON.parse(payload).body); },
    }, { error: vi.fn() }, now, 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("2 overdue tasks");
    expect(ctx.handle.db.select().from(schema.notificationDeliveries).all()).toHaveLength(2);
  });

  it("removes a gone subscription without preventing delivery to the remaining device", async () => {
    const recipient = member();
    const gone = "https://push.example/gone";
    subscribe(recipient.id, gone);
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    insertTestTask(ctx.handle.db, { title: "First", dueDate: "2026-04-01" });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    const sent: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (device) => {
        if (device.endpoint === gone) throw Object.assign(new Error("gone"), { statusCode: 410 });
        sent.push(device.endpoint);
      },
    }, { error: vi.fn() }, now);
    expect(sent).toEqual([subscription.endpoint]);
    expect(ctx.handle.db.select().from(schema.pushSubscriptions).all()).toHaveLength(1);
    expect(ctx.handle.db.select().from(schema.notificationEvents).where(isNull(schema.notificationEvents.processedAt)).all()).toHaveLength(0);
  });

  it("coalesces an earlier standalone handoff with a later deadline beyond the dispatch limit", async () => {
    const sender = member("Sender");
    const recipient = member("Recipient");
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    const offered = insertTestTask(ctx.handle.db, {
      title: "Offer", ownerMemberId: sender.id, ownerInheritanceMode: "explicit",
    });
    ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      workItemId: offered.id, entityType: "task", requesterMemberId: sender.id,
      recipientMemberId: recipient.id, status: "pending", requestedAt: "2026-04-01T11:00:00.000Z",
      revisionAtRequest: offered.revision,
    }).run();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    insertTestTask(ctx.handle.db, {
      title: "Deadline", dueDate: "2026-04-01",
      ownerMemberId: recipient.id, ownerInheritanceMode: "explicit",
    });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    const sent: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (_device, payload) => { sent.push(JSON.parse(payload).body); },
    }, { error: vi.fn() }, now, 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("1 overdue task");
    expect(sent[0]).toContain("1 unanswered handoff");
    expect(ctx.handle.db.select().from(schema.notificationDeliveries).all()).toHaveLength(2);
  });

  it("rechecks a combined retry after a foreground visit without suppressing a standalone handoff", async () => {
    const sender = member("Sender");
    const recipient = member("Recipient");
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    const offered = insertTestTask(ctx.handle.db, { title: "Offer", ownerMemberId: sender.id, ownerInheritanceMode: "explicit" });
    ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      workItemId: offered.id, entityType: "task", requesterMemberId: sender.id,
      recipientMemberId: recipient.id, status: "pending", requestedAt: "2026-04-01T11:00:00.000Z",
      revisionAtRequest: offered.revision,
    }).run();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    insertTestTask(ctx.handle.db, { title: "Deadline", dueDate: "2026-04-01", ownerMemberId: recipient.id, ownerInheritanceMode: "explicit" });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async () => { throw new Error("offline"); },
    }, { error: vi.fn() }, now);
    ctx.handle.db.update(schema.memberForegroundPresence).set({ lastForegroundAt: now.toISOString() })
      .where(eq(schema.memberForegroundPresence.memberId, recipient.id)).run();
    const sent: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (_device, payload) => { sent.push(JSON.parse(payload).body); },
    }, { error: vi.fn() }, now);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("handoff");
    expect(sent[0]).not.toContain("overdue task");
    expect(ctx.handle.db.select().from(schema.notificationEvents).where(isNull(schema.notificationEvents.processedAt)).all()).toHaveLength(0);
  });

  it("omits a resolved handoff from a combined retry while retaining its live deadline", async () => {
    const sender = member("Sender");
    const recipient = member("Recipient");
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    const offered = insertTestTask(ctx.handle.db, { title: "Offer", ownerMemberId: sender.id, ownerInheritanceMode: "explicit" });
    const handoff = ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      workItemId: offered.id, entityType: "task", requesterMemberId: sender.id,
      recipientMemberId: recipient.id, status: "pending", requestedAt: "2026-04-01T11:00:00.000Z",
      revisionAtRequest: offered.revision,
    }).returning().get();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    insertTestTask(ctx.handle.db, { title: "Deadline", dueDate: "2026-04-01", ownerMemberId: recipient.id, ownerInheritanceMode: "explicit" });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async () => { throw new Error("offline"); },
    }, { error: vi.fn() }, now);
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ status: "withdrawn", resolvedAt: now.toISOString() })
      .where(eq(schema.responsibilityHandoffs.id, handoff.id)).run();
    const sent: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (_device, payload) => { sent.push(JSON.parse(payload).body); },
    }, { error: vi.fn() }, now);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("1 overdue task");
    expect(sent[0]).not.toContain("handoff");
  });

  it("alerts on increased deadline urgency after a declined handoff was already covered", async () => {
    const sender = member();
    const recipient = member("Decliner");
    subscribe(sender.id);
    setPresence(sender.id, "2026-04-01T11:00:00.000Z");
    const task = insertTestTask(ctx.handle.db, {
      title: "Declined", dueDate: "2026-04-03",
      ownerMemberId: sender.id, ownerInheritanceMode: "explicit",
    });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient.id, task.revision, { actorMemberId: sender.id });
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "decline", { actorMemberId: recipient.id });
    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    await dispatchNotificationEvents(ctx.handle.db, { send: async () => undefined }, { error: vi.fn() }, now);
    const tomorrow = new Date("2026-04-03T12:00:00.000Z");
    expect(enqueueCriticalAttention(ctx.handle.db, tomorrow)).toBe(1);
    const sent: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, { send: async (_device, payload) => { sent.push(payload); } }, { error: vi.fn() }, tomorrow);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).body).toContain("1 task due today");
    expect(JSON.parse(sent[0]!).body).not.toContain("declined handoff");
    const overdue = new Date("2026-04-04T12:00:00.000Z");
    expect(enqueueCriticalAttention(ctx.handle.db, overdue)).toBe(1);
    expect(enqueueCriticalAttention(ctx.handle.db, new Date("2026-04-05T12:00:00.000Z"))).toBe(0);
  });

  it("preserves per-item coverage through a database restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "machbar-critical-attention-"));
    const databasePath = path.join(dir, "coverage.sqlite");
    let handle = openDb(databasePath);
    try {
      runMigrations(handle.db);
      const recipient = handle.db.insert(schema.members)
        .values({ name: "Restart recipient", color: "#123456" }).returning().get();
      handle.db.insert(schema.pushSubscriptions)
        .values({ ...subscription, memberId: recipient.id }).run();
      handle.db.insert(schema.memberForegroundPresence)
        .values({ memberId: recipient.id, lastForegroundAt: "2026-04-01T11:00:00.000Z" }).run();
      insertTestTask(handle.db, { title: "Persistent coverage", dueDate: "2026-04-01" });

      expect(enqueueCriticalAttention(handle.db, now)).toBe(1);
      expect(handle.db.select().from(schema.criticalAttentionCoverage).all()).toHaveLength(1);
      handle.close();
      handle = openDb(databasePath);
      runMigrations(handle.db);

      expect(enqueueCriticalAttention(handle.db, now)).toBe(0);
      const sent: string[] = [];
      await dispatchNotificationEvents(
        handle.db,
        { send: async (_device, payload) => { sent.push(payload); } },
        { error: vi.fn() },
        now,
      );
      expect(sent).toHaveLength(1);
      expect(handle.db.select().from(schema.criticalAttentionCoverage).all()).toHaveLength(1);
    } finally {
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves partially delivered batches and merges only missing facts after restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "machbar-attention-retry-"));
    const databasePath = path.join(dir, "retry.sqlite");
    let handle = openDb(databasePath);
    try {
      runMigrations(handle.db);
      const recipient = handle.db.insert(schema.members).values({ name: "Retry", color: "#123456" }).returning().get();
      const second = "https://push.example/retry-two";
      handle.db.insert(schema.pushSubscriptions).values([
        { ...subscription, memberId: recipient.id },
        { ...subscription, endpoint: second, memberId: recipient.id },
      ]).run();
      handle.db.insert(schema.memberForegroundPresence)
        .values({ memberId: recipient.id, lastForegroundAt: "2026-04-01T11:00:00.000Z" }).run();
      insertTestTask(handle.db, { title: "First", dueDate: "2026-04-01" });
      expect(enqueueCriticalAttention(handle.db, now)).toBe(1);
      await dispatchNotificationEvents(handle.db, {
        send: async (device) => { if (device.endpoint === second) throw new Error("offline"); },
      }, { error: vi.fn() }, now);
      insertTestTask(handle.db, { title: "Second", dueDate: "2026-04-01" });
      expect(enqueueCriticalAttention(handle.db, now)).toBe(1);
      handle.close();
      handle = openDb(databasePath);
      runMigrations(handle.db);
      const sent: { endpoint: string; body: string }[] = [];
      await dispatchNotificationEvents(handle.db, {
        send: async (device, payload) => { sent.push({ endpoint: device.endpoint, body: JSON.parse(payload).body }); },
      }, { error: vi.fn() }, now);
      expect(sent.find((item) => item.endpoint === subscription.endpoint)?.body).toContain("1 overdue task");
      expect(sent.find((item) => item.endpoint === second)?.body).toContain("2 overdue tasks");
      expect(handle.db.select().from(schema.notificationDeliveries).all()).toHaveLength(4);
      expect(enqueueCriticalAttention(handle.db, now)).toBe(0);
    } finally {
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("combines overdue incoming handoffs with an inactive member's deadline batch", async () => {
    const requester = member("Sender");
    const recipient = member("Recipient");
    subscribe(recipient.id);
    setPresence(recipient.id, "2026-04-01T11:00:00.000Z");
    insertTestTask(ctx.handle.db, {
      title: "Recipient deadline",
      dueDate: "2026-04-01",
      ownerMemberId: recipient.id,
      ownerInheritanceMode: "explicit",
    });
    const offered = insertTestTask(ctx.handle.db, {
      title: "Offered task",
      ownerMemberId: requester.id,
      ownerInheritanceMode: "explicit",
    });
    ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      workItemId: offered.id,
      entityType: "task",
      requesterMemberId: requester.id,
      recipientMemberId: recipient.id,
      status: "pending",
      requestedAt: "2026-04-01T11:00:00.000Z",
      resolvedAt: null,
      resolvedByMemberId: null,
      revisionAtRequest: offered.revision,
    }).run();

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(0);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(1);
    expect(ctx.handle.db.select().from(schema.notificationEvents).get()?.entityTitle)
      .toBe(JSON.stringify({ overdue: 1, today: 0, overdueProject: 0, todayProject: 0, important: 0, incoming: 1, declined: 0 }));
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).get()?.overduePushCoveredAt)
      .toBe(now.toISOString());

    ctx.handle.db.update(schema.memberForegroundPresence)
      .set({ lastForegroundAt: now.toISOString() })
      .where(eq(schema.memberForegroundPresence.memberId, recipient.id)).run();
    const sent: string[] = [];
    await dispatchNotificationEvents(
      ctx.handle.db,
      { send: async (_device, payload) => { sent.push(payload); } },
      { error: vi.fn() },
      now,
    );
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).body).toContain("1 unanswered handoff");
    expect(JSON.parse(sent[0]!).body).not.toContain("overdue task");
  });
});
