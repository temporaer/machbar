import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "../src/db/schema.js";
import { offerResponsibility, resolveResponsibilityHandoff, listResponsibilityHandoffs } from "../src/domain/responsibilityHandoffs.js";
import { enqueueOverdueResponsibilityHandoffs } from "../src/notifications/outbox.js";
import { buildNotificationPayload } from "../src/notifications/delivery.js";
import { closeTestContext, createTestContext, insertTestTask, type TestContext } from "./helpers.js";

describe("responsibility handoffs", () => {
  let ctx: TestContext;
  let sender: number;
  let recipient: number;

  beforeEach(() => {
    ctx = createTestContext();
    sender = ctx.handle.db.insert(schema.members).values({ name: "Sender", color: "#123456" }).returning().get().id;
    recipient = ctx.handle.db.insert(schema.members).values({ name: "Recipient", color: "#654321" }).returning().get().id;
  });

  afterEach(async () => closeTestContext(ctx));

  it("keeps the sender responsible until acceptance, then transfers through task CRUD", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Shared task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const child = insertTestTask(ctx.handle.db, { title: "Inherited child", parentTaskId: task.id, ownerMemberId: null, ownerInheritanceMode: "inherit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()?.ownerMemberId).toBe(sender);

    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "accept", { actorMemberId: recipient });
    const updated = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get();
    expect(updated?.ownerMemberId).toBe(recipient);
    expect(updated?.ownerInheritanceMode).toBe("explicit");
    const updatedChild = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, child.id)).get();
    expect(updatedChild?.ownerMemberId).toBeNull();
    expect(updatedChild?.ownerInheritanceMode).toBe("inherit");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get()?.status).toBe("accepted");
  });

  it("keeps ownership on decline and redacts private work from the recipient", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Private task", scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    const incoming = listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: recipient });
    expect(incoming.find((entry) => entry.id === offer.id)?.item).toBeNull();

    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "decline", { actorMemberId: recipient });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()?.ownerMemberId).toBe(sender);
    expect(listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: sender }).find((entry) => entry.id === offer.id)?.status).toBe("declined");
  });

  it("queues one push batch at 24 hours and durably covers those requests once", () => {
    const now = new Date("2026-12-25T12:00:02.000Z");
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/subscription", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    ctx.handle.db.insert(schema.responsibilityHandoffs).values([
      { workItemId: 9001, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T12:00:00.000Z", revisionAtRequest: 1 },
      { workItemId: 9002, entityType: "project", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T12:00:01.000Z", revisionAtRequest: 1 },
      { workItemId: 9003, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-25T11:00:00.000Z", revisionAtRequest: 1 },
    ]).run();

    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(0);
    const events = ctx.handle.db.select().from(schema.notificationEvents).all();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "responsibility_handoff_batch", recipientMemberId: recipient, entityTitle: "2" });
    expect(buildNotificationPayload(ctx.handle.db, events[0]!, "en")).toMatchObject({ entity: null, recipientMemberId: recipient, body: expect.stringContaining("2 responsibility handoffs") });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).all().filter((row) => row.overduePushCoveredAt !== null)).toHaveLength(2);
  });
});
