import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "../src/db/schema.js";
import { openDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { dispatchNotificationEvents } from "../src/notifications/delivery.js";
import { offerResponsibility, resolveResponsibilityHandoff, listResponsibilityHandoffs } from "../src/domain/responsibilityHandoffs.js";
import { enqueueOverdueResponsibilityHandoffs } from "../src/notifications/outbox.js";
import { buildNotificationPayload } from "../src/notifications/delivery.js";
import { closeTestContext, createTestContext, insertTestProject, insertTestTask, type TestContext } from "./helpers.js";
import { deleteTask, updateTask } from "../src/domain/taskCrud.js";
import { deleteProject, updateProject } from "../src/domain/storyCrud.js";
import { convertStoryToTask, convertTaskToStory } from "../src/domain/roleConversion.js";
import { activateProject, completeProject, reopenProject, returnProjectToBacklog } from "../src/domain/storyWorkflow.js";
import { completeTask, reopenTask } from "../src/domain/taskWorkflow.js";
import { moveTask } from "../src/domain/structuralMoves.js";
import { Graph } from "../src/domain/graph.js";

describe("responsibility handoffs", () => {
  let ctx: TestContext;
  let sender: number;
  let recipient: number;

  beforeEach(() => {
    ctx = createTestContext();
    sender = ctx.handle.db.insert(schema.members).values({ name: "Sender", color: "#123456" }).returning().get().id;
    recipient = ctx.handle.db.insert(schema.members).values({ name: "Recipient", color: "#654321" }).returning().get().id;
  });

  describe("responsibility handoff reminders across restart", () => {
    it("delivers a later overdue request once without resending the earlier pending batch", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "machbar-handoff-reminder-"));
      const databasePath = path.join(dir, "notifications.sqlite");
      let handle = openDb(databasePath);
      try {
        runMigrations(handle.db);
        const sender = handle.db.insert(schema.members).values({ name: "Sender", color: "#123456" }).returning().get().id;
        const recipient = handle.db.insert(schema.members).values({ name: "Recipient", color: "#654321" }).returning().get().id;
        const subscription = handle.db.insert(schema.pushSubscriptions).values({
          endpoint: "https://push.example/restart", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en",
        }).returning().get();
        const oldTask = insertTestTask(handle.db, { title: "Old task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
        const oldOffer = offerResponsibility(handle.db, "task", oldTask.id, recipient, oldTask.revision, { actorMemberId: sender });
        handle.db.update(schema.responsibilityHandoffs).set({ requestedAt: "2026-12-24T11:00:00.000Z" })
          .where(eq(schema.responsibilityHandoffs.id, oldOffer.id)).run();

        const firstDispatch = new Date("2026-12-25T12:00:00.000Z");
        const payloads: string[] = [];
        const transport = { send: async (_subscription: unknown, payload: string) => { payloads.push(payload); } };
        const logger = { error: () => undefined };
        expect(enqueueOverdueResponsibilityHandoffs(handle.db, firstDispatch)).toBe(1);
        await dispatchNotificationEvents(handle.db, transport, logger, firstDispatch);

        const newTask = insertTestTask(handle.db, { title: "New task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
        const newOffer = offerResponsibility(handle.db, "task", newTask.id, recipient, newTask.revision, { actorMemberId: sender });
        handle.db.update(schema.responsibilityHandoffs).set({ requestedAt: "2026-12-25T13:00:00.000Z" })
          .where(eq(schema.responsibilityHandoffs.id, newOffer.id)).run();
        handle.close();
        handle = openDb(databasePath);
        runMigrations(handle.db);

        const atBoundary = new Date("2026-12-26T13:00:00.000Z");
        expect(enqueueOverdueResponsibilityHandoffs(handle.db, atBoundary)).toBe(0);
        await dispatchNotificationEvents(handle.db, transport, logger, atBoundary);
        expect(payloads).toHaveLength(1);
        expect(handle.db.select().from(schema.responsibilityHandoffs).all()).toMatchObject([
          { id: oldOffer.id, status: "pending", overduePushCoveredAt: firstDispatch.toISOString() },
          { id: newOffer.id, status: "pending", overduePushCoveredAt: null },
        ]);

        const afterBoundary = new Date("2026-12-26T13:00:00.001Z");
        expect(enqueueOverdueResponsibilityHandoffs(handle.db, afterBoundary)).toBe(1);
        await dispatchNotificationEvents(handle.db, transport, logger, afterBoundary);
        expect(enqueueOverdueResponsibilityHandoffs(handle.db, afterBoundary)).toBe(0);
        await dispatchNotificationEvents(handle.db, transport, logger, afterBoundary);

        expect(payloads).toHaveLength(2);
        expect(payloads.map((payload) => JSON.parse(payload).body)).toEqual([
          expect.stringContaining("A responsibility handoff has been waiting"),
          expect.stringContaining("A responsibility handoff has been waiting"),
        ]);
        expect(handle.db.select().from(schema.responsibilityHandoffs).all()).toMatchObject([
          { id: oldOffer.id, status: "pending", overduePushCoveredAt: firstDispatch.toISOString() },
          { id: newOffer.id, status: "pending", overduePushCoveredAt: afterBoundary.toISOString() },
        ]);
        const events = handle.db.select().from(schema.notificationEvents).all();
        expect(events).toHaveLength(2);
        expect(events).toMatchObject([
          { kind: "responsibility_handoff_batch", recipientMemberId: recipient, sourceKey: `responsibility-handoff-batch:${recipient}:${oldOffer.id}`, processedAt: firstDispatch.toISOString() },
          { kind: "responsibility_handoff_batch", recipientMemberId: recipient, sourceKey: `responsibility-handoff-batch:${recipient}:${newOffer.id}`, processedAt: afterBoundary.toISOString() },
        ]);
        expect(handle.db.select().from(schema.notificationDeliveries).all()).toMatchObject([
          { notificationEventId: events[0]!.id, pushSubscriptionId: subscription.id, deliveredAt: firstDispatch.toISOString() },
          { notificationEventId: events[1]!.id, pushSubscriptionId: subscription.id, deliveredAt: afterBoundary.toISOString() },
        ]);
      } finally {
        handle.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  afterEach(async () => closeTestContext(ctx));

  it("keeps the sender responsible until acceptance, then transfers through task CRUD", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Shared task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const child = insertTestTask(ctx.handle.db, { title: "Inherited child", parentTaskId: task.id, ownerMemberId: null, ownerInheritanceMode: "inherit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()?.ownerMemberId).toBe(sender);
    expect(ctx.handle.db.select().from(schema.activityEvents).all().some((event) =>
      (event.metadata as { changedFields?: string[] }).changedFields?.includes("responsibility_handoff_offered"))).toBe(true);

    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "accept", { actorMemberId: recipient });
    const updated = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get();
    expect(updated?.ownerMemberId).toBe(recipient);
    expect(updated?.ownerInheritanceMode).toBe("explicit");
    const updatedChild = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, child.id)).get();
    expect(updatedChild?.ownerMemberId).toBeNull();
    expect(updatedChild?.ownerInheritanceMode).toBe("inherit");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get()?.status).toBe("accepted");
    expect(ctx.handle.db.select().from(schema.activityEvents).all().some((event) =>
      (event.metadata as { changedFields?: string[] }).changedFields?.includes("responsibility_handoff_accepted"))).toBe(true);
  });

  it.each(["task", "project"] as const)("accepts an offered work %s together with its inherited branch", type => {
    const db = ctx.handle.db;
    const root = type === "task"
      ? insertTestTask(db, { title: "Root", scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" })
      : insertTestProject(db, { title: "Root", scope: "work", ownerMemberId: sender });
    const child = insertTestTask(db, { title: "Step", scope: "work", ownerInheritanceMode: "inherit",
      ...(type === "task" ? { parentTaskId: root.id } : { projectId: root.id }) });
    const offer = offerResponsibility(db, type, root.id, recipient, root.revision, { actorMemberId: sender });
    expect(resolveResponsibilityHandoff(db, offer.id, "accept", { actorMemberId: recipient }).status).toBe("accepted");
    expect(Graph.load(db, undefined, sender).tasksById.has(child.id)).toBe(false);
    expect(Graph.load(db, undefined, recipient).tasksById.get(child.id)?.effectiveOwnerId).toBe(recipient);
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

  it("acknowledges declined sender attention without removing participant history", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Keep responsibility", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "decline", { actorMemberId: recipient });
    const before = listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: sender }).find((row) => row.id === offer.id)!;

    expect(() => resolveResponsibilityHandoff(ctx.handle.db, offer.id, "retain", { actorMemberId: recipient })).toThrow();
    const acknowledged = resolveResponsibilityHandoff(ctx.handle.db, offer.id, "retain", { actorMemberId: sender });
    const repeated = resolveResponsibilityHandoff(ctx.handle.db, offer.id, "retain", { actorMemberId: sender });

    expect(acknowledged).toMatchObject({ status: "declined", resolvedAt: before.resolvedAt });
    expect(acknowledged.attentionAcknowledgedAt).toBeTruthy();
    expect(repeated.attentionAcknowledgedAt).toBe(acknowledged.attentionAcknowledgedAt);
    expect(listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: sender }).find((row) => row.id === offer.id))
      .toMatchObject({ status: "declined", attentionAcknowledgedAt: acknowledged.attentionAcknowledgedAt });
    expect(listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: recipient }).find((row) => row.id === offer.id)?.status).toBe("declined");
  });

  it.each(["task", "project"] as const)("does not revive declined %s attention after reassignment and restoration", (type) => {
    const item = type === "task"
      ? insertTestTask(ctx.handle.db, { title: "Task", ownerMemberId: sender, ownerInheritanceMode: "explicit" })
      : insertTestProject(ctx.handle.db, { title: "Project", status: "active", ownerMemberId: sender });
    const offer = offerResponsibility(ctx.handle.db, type, item.id, recipient, item.revision, { actorMemberId: sender });
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "decline", { actorMemberId: recipient });
    const declined = ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get()!;
    const context = { actorMemberId: sender, viewerMemberId: sender };
    const edit = type === "task" ? updateTask : updateProject;
    const renamed = edit(ctx.handle.db, item.id, { title: "Renamed", expectedRevision: item.revision }, context);
    expect(listResponsibilityHandoffs(ctx.handle.db, context).find(row => row.id === offer.id)?.needsAttention).toBe(true);
    const reassigned = edit(ctx.handle.db, item.id, { ownerMemberId: recipient, expectedRevision: renamed.revision }, context);
    edit(ctx.handle.db, item.id, { ownerMemberId: sender, expectedRevision: reassigned.revision }, context);
    expect(listResponsibilityHandoffs(ctx.handle.db, context).find(row => row.id === offer.id))
      .toMatchObject({ status: "declined", resolvedAt: declined.resolvedAt, needsAttention: false, attentionAcknowledgedAt: expect.any(String) });
  });

  it.each(["task", "project"] as const)("does not revive declined %s attention after completion and reopening", (type) => {
    const item = type === "task"
      ? insertTestTask(ctx.handle.db, { title: "Task", taskKind: "action", status: "actionable", ownerMemberId: sender, ownerInheritanceMode: "explicit" })
      : insertTestProject(ctx.handle.db, { title: "Project", status: "active", ownerMemberId: sender });
    const offer = offerResponsibility(ctx.handle.db, type, item.id, recipient, item.revision, { actorMemberId: sender });
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "decline", { actorMemberId: recipient });
    const context = { actorMemberId: sender, viewerMemberId: sender };
    const done = type === "task"
      ? completeTask(ctx.handle.db, item.id, undefined, context, undefined, item.revision)
      : completeProject(ctx.handle.db, item.id, context, item.revision);
    if (type === "task") reopenTask(ctx.handle.db, item.id, context, done.revision);
    else reopenProject(ctx.handle.db, item.id, context, done.revision, sender, "Resume");
    expect(listResponsibilityHandoffs(ctx.handle.db, context).find(row => row.id === offer.id))
      .toMatchObject({ status: "declined", needsAttention: false, attentionAcknowledgedAt: expect.any(String) });
  });

  it("retires inherited task attention only when its effective owner changes", () => {
    const project = insertTestProject(ctx.handle.db, { title: "Project", status: "active", ownerMemberId: sender });
    const task = insertTestTask(ctx.handle.db, { title: "Inherited", projectId: project.id, ownerInheritanceMode: "inherit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "decline", { actorMemberId: recipient });
    const context = { actorMemberId: sender, viewerMemberId: sender };
    const updated = updateProject(ctx.handle.db, project.id, { ownerMemberId: recipient, expectedRevision: project.revision }, context);
    updateProject(ctx.handle.db, project.id, { ownerMemberId: sender, expectedRevision: updated.revision }, context);
    expect(listResponsibilityHandoffs(ctx.handle.db, context).find(row => row.id === offer.id))
      .toMatchObject({ status: "declined", needsAttention: false, attentionAcknowledgedAt: expect.any(String) });
  });

  it("rejects private and terminal work before creating a request", () => {
    const privateTask = insertTestTask(ctx.handle.db, { title: "Durably private", scope: "work", privacyOwnerMemberId: sender, ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    expect(() => offerResponsibility(ctx.handle.db, "task", privateTask.id, recipient, privateTask.revision, { actorMemberId: sender })).toThrow();
    const hiddenFromCurrentOwner = insertTestTask(ctx.handle.db, { title: "Retained privacy owner", scope: "work", privacyOwnerMemberId: sender, ownerMemberId: recipient, ownerInheritanceMode: "explicit" });
    expect(() => offerResponsibility(ctx.handle.db, "task", hiddenFromCurrentOwner.id, sender, hiddenFromCurrentOwner.revision, { actorMemberId: recipient })).toThrow();
    const completedTask = insertTestTask(ctx.handle.db, { title: "Finished", ownerMemberId: sender, ownerInheritanceMode: "explicit", status: "done" });
    expect(() => offerResponsibility(ctx.handle.db, "task", completedTask.id, recipient, completedTask.revision, { actorMemberId: sender })).toThrow();
    const completedProject = insertTestProject(ctx.handle.db, { title: "Archived project", status: "archived", ownerMemberId: sender });
    expect(() => offerResponsibility(ctx.handle.db, "project", completedProject.id, recipient, 1, { actorMemberId: sender })).toThrow();
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).all()).toHaveLength(0);
  });

  it.each(["task", "project"] as const)("only offers a work %s when its whole tree can transfer", (type) => {
    const db = ctx.handle.db;
    const context = { actorMemberId: sender, viewerMemberId: sender };
    const assignment = { scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" } as const;
    const root = type === "task"
      ? insertTestTask(db, { title: "Root", ...assignment })
      : insertTestProject(db, { title: "Root", ...assignment });
    const child = insertTestTask(db, { title: "Inherited", parentTaskId: root.id, scope: "work", ownerInheritanceMode: "inherit" });
    const offer = (kind: "task" | "project", item: { id: number; revision: number }) =>
      offerResponsibility(db, kind, item.id, recipient, item.revision, context);
    const blocked = expect.objectContaining({ code: "handoff_not_actionable" });
    expect(() => offer("task", child)).toThrow(blocked);
    const nested = insertTestProject(db, { title: "Nested project", parentId: child.id, scope: "work", ownerMemberId: sender });
    expect(() => offer("project", nested)).toThrow(blocked);
    expect(() => offer(type, root)).toThrow(blocked);
    db.delete(schema.workItems).where(eq(schema.workItems.id, nested.id)).run();
    const explicit = insertTestTask(db, { title: "Explicit", parentTaskId: child.id, ...assignment });
    expect(() => offer(type, root)).toThrow(blocked);
    expect(db.select().from(schema.responsibilityHandoffs).all()).toHaveLength(0);
    expect(db.select().from(schema.activityEvents).all()).toHaveLength(0);

    db.delete(schema.workItems).where(eq(schema.workItems.id, explicit.id)).run();
    const request = offer(type, root);
    expect(resolveResponsibilityHandoff(db, request.id, "accept", { actorMemberId: recipient }).status).toBe("accepted");
    expect(Graph.load(db, undefined, recipient).tasksById.get(child.id)?.effectiveOwnerId).toBe(recipient);
  });

  it.each(["list", "accept"] as const)("retires a work offer on %s if a new descendant cannot transfer", (action) => {
    const db = ctx.handle.db;
    const root = insertTestTask(db, { title: "Root", scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const offer = offerResponsibility(db, "task", root.id, recipient, root.revision, { actorMemberId: sender });
    insertTestProject(db, { title: "New project", parentId: root.id, scope: "work", ownerMemberId: sender });
    const context = { actorMemberId: recipient };
    const result = action === "list"
      ? listResponsibilityHandoffs(db, context).find(row => row.id === offer.id)
      : resolveResponsibilityHandoff(db, offer.id, "accept", context);
    expect(result?.status).toBe("stale");
    expect(Graph.load(db, undefined, recipient).tasksById.has(root.id)).toBe(false);
  });

  it("replaces a same-recipient offer when the work revision changes", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Revised task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const first = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    const updated = updateTask(ctx.handle.db, task.id, { title: "Revised task title", expectedRevision: task.revision }, { actorMemberId: sender, viewerMemberId: sender });
    const second = offerResponsibility(ctx.handle.db, "task", task.id, recipient, updated.revision, { actorMemberId: sender });
    expect(second.id).not.toBe(first.id);
    expect(second.revisionAtRequest).toBe(updated.revision);
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, first.id)).get()?.status).toBe("superseded");
  });

  it("retires edited offers before list presentation and overdue notification enqueue", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Needs review", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ requestedAt: "2026-12-24T11:00:00.000Z" })
      .where(eq(schema.responsibilityHandoffs.id, offer.id)).run();

    updateTask(ctx.handle.db, task.id, {
      title: "Updated task",
      dueDate: "2026-12-28",
      expectedRevision: task.revision,
    }, { actorMemberId: sender, viewerMemberId: sender });

    expect(listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: recipient }).find((row) => row.id === offer.id)?.status).toBe("stale");
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/stale", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, new Date("2026-12-25T12:00:00.000Z"))).toBe(0);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(0);
  });

  it("does not transfer after an item edit races with acceptance", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Before edit", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });

    updateTask(ctx.handle.db, task.id, { title: "After edit", expectedRevision: task.revision }, { actorMemberId: sender, viewerMemberId: sender });
    const result = resolveResponsibilityHandoff(ctx.handle.db, offer.id, "accept", { actorMemberId: recipient });

    expect(result.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()?.ownerMemberId).toBe(sender);
  });

  it("retires task and project offers when deleting a mixed-role subtree", () => {
    const root = insertTestTask(ctx.handle.db, { title: "Container", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const nestedProject = insertTestProject(ctx.handle.db, { title: "Nested project", status: "active", ownerMemberId: sender, parentId: root.id });
    const nestedTask = insertTestTask(ctx.handle.db, { title: "Nested project task", projectId: nestedProject.id, ownerInheritanceMode: "inherit" });
    const taskOffer = offerResponsibility(ctx.handle.db, "task", root.id, recipient, root.revision, { actorMemberId: sender });
    const projectOffer = offerResponsibility(ctx.handle.db, "project", nestedProject.id, recipient, nestedProject.revision, { actorMemberId: sender });
    const nestedTaskOffer = offerResponsibility(ctx.handle.db, "task", nestedTask.id, recipient, nestedTask.revision, { actorMemberId: sender });

    deleteTask(ctx.handle.db, root.id, { actorMemberId: sender, viewerMemberId: sender });

    const history = listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: recipient });
    expect(history.find((row) => row.id === taskOffer.id)).toMatchObject({ status: "stale", item: null });
    expect(history.find((row) => row.id === projectOffer.id)).toMatchObject({ status: "stale", item: null });
    expect(history.find((row) => row.id === nestedTaskOffer.id)).toMatchObject({ status: "stale", item: null });
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/deleted", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, new Date("2026-12-25T12:00:00.000Z"))).toBe(0);
  });

  it("advances detached work revisions once and rejects pre-deletion writes", () => {
    const db = ctx.handle.db;
    const context = { actorMemberId: sender, viewerMemberId: sender };
    const project = insertTestProject(db, { title: "Project", scope: "work", ownerMemberId: sender });
    const task = insertTestTask(db, { title: "Inherited", scope: "work", projectId: project.id, ownerInheritanceMode: "inherit" });
    const child = insertTestTask(db, { title: "Child", scope: "work", parentTaskId: task.id, ownerInheritanceMode: "inherit" });
    const nested = insertTestProject(db, { title: "Nested", scope: "work", parentId: project.id, ownerMemberId: sender });
    deleteProject(db, project.id, {}, context);
    const row = (id: number) => db.select().from(schema.workItems).where(eq(schema.workItems.id, id)).get();
    expect(row(task.id)).toMatchObject({ parentId: null, revision: task.revision + 1, ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    expect(row(nested.id)).toMatchObject({ parentId: null, revision: nested.revision + 1 });
    expect(row(child.id)).toMatchObject({ parentId: task.id, revision: child.revision });
    expect(() => updateTask(db, task.id, { title: "Old edit", expectedRevision: task.revision }, context))
      .toThrow(expect.objectContaining({ code: "stale_write_conflict" }));
  });

  it("preserves valid retained handoffs and attention on project-only deletion", () => {
    const db = ctx.handle.db;
    const context = { actorMemberId: sender, viewerMemberId: sender };
    const project = insertTestProject(db, { title: "Deleted project", status: "active", ownerMemberId: sender });
    const inherited = insertTestTask(db, { title: "Inherited root", projectId: project.id, ownerInheritanceMode: "inherit" });
    const changed = insertTestTask(db, { title: "Changed owner", parentTaskId: inherited.id, ownerInheritanceMode: "inherit" });
    const changedDeclined = insertTestTask(db, { title: "Changed declined", parentTaskId: inherited.id, ownerInheritanceMode: "inherit" });
    const explicit = insertTestTask(db, { title: "Explicit root", projectId: project.id, ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const retained = insertTestTask(db, { title: "Retained owner", parentTaskId: explicit.id, ownerInheritanceMode: "inherit" });
    const retainedDeclined = insertTestTask(db, { title: "Retained declined", parentTaskId: explicit.id, ownerInheritanceMode: "inherit" });
    const nested = insertTestProject(db, { title: "Retained project", parentId: project.id, status: "active", ownerMemberId: sender });
    const nestedDeclined = insertTestProject(db, { title: "Retained project decline", parentId: project.id, status: "active", ownerMemberId: sender });
    const makeOffer = (type: "task" | "project", item: { id: number; revision: number }) =>
      offerResponsibility(db, type, item.id, recipient, item.revision, context);
    const deletedOffer = makeOffer("project", project);
    const explicitOffer = makeOffer("task", explicit);
    const edited = insertTestTask(db, { title: "Edited", projectId: project.id, ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const staleOffer = makeOffer("task", edited);
    updateTask(db, edited.id, { title: "New title", expectedRevision: edited.revision }, context);
    const changedOffer = makeOffer("task", changed);
    const changedDecline = makeOffer("task", changedDeclined);
    const retainedOffer = makeOffer("task", retained);
    const retainedDecline = makeOffer("task", retainedDeclined);
    const nestedOffer = makeOffer("project", nested);
    const nestedDecline = makeOffer("project", nestedDeclined);
    resolveResponsibilityHandoff(db, changedDecline.id, "decline", { actorMemberId: recipient });
    resolveResponsibilityHandoff(db, retainedDecline.id, "decline", { actorMemberId: recipient });
    resolveResponsibilityHandoff(db, nestedDecline.id, "decline", { actorMemberId: recipient });

    deleteProject(db, project.id, {}, context);

    const row = (id: number) => db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, id)).get();
    expect(row(deletedOffer.id)?.status).toBe("stale");
    expect(row(explicitOffer.id)).toMatchObject({ status: "pending", revisionAtRequest: explicit.revision + 1 });
    expect(row(changedOffer.id)?.status).toBe("stale");
    expect(row(changedDecline.id)?.attentionAcknowledgedAt).toEqual(expect.any(String));
    expect(row(retainedOffer.id)?.status).toBe("pending");
    expect(row(retainedDecline.id)?.attentionAcknowledgedAt).toBeNull();
    expect(row(nestedOffer.id)?.status).toBe("pending");
    expect(row(nestedDecline.id)?.attentionAcknowledgedAt).toBeNull();
    expect(listResponsibilityHandoffs(db, context).find((item) => item.id === retainedDecline.id)?.needsAttention).toBe(true);
    expect(listResponsibilityHandoffs(db, context).find((item) => item.id === nestedDecline.id)?.needsAttention).toBe(true);
    expect(row(staleOffer.id)?.status).toBe("stale");
    expect(resolveResponsibilityHandoff(db, retainedOffer.id, "accept", { actorMemberId: recipient }).status).toBe("accepted");
    expect(resolveResponsibilityHandoff(db, nestedOffer.id, "decline", { actorMemberId: recipient }).status).toBe("declined");
    expect(resolveResponsibilityHandoff(db, explicitOffer.id, "accept", { actorMemberId: recipient }).status).toBe("accepted");

    const destination = insertTestTask(db, { title: "Restore owner", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    moveTask(db, inherited.id, { parentTaskId: destination.id, expectedRevision: inherited.revision + 1 }, context);
    expect(row(changedOffer.id)?.status).toBe("stale");
    expect(row(changedDecline.id)?.attentionAcknowledgedAt).toEqual(expect.any(String));
  });

  it("retires all handoffs when deleting a project and its subtree", () => {
    const db = ctx.handle.db;
    const project = insertTestProject(db, { title: "Deleted project", status: "active", ownerMemberId: sender });
    const nested = insertTestProject(db, { title: "Deleted nested project", parentId: project.id, status: "active", ownerMemberId: sender });
    const task = insertTestTask(db, { title: "Deleted task", projectId: nested.id, ownerInheritanceMode: "inherit" });
    const offer = (type: "task" | "project", item: { id: number; revision: number }) =>
      offerResponsibility(db, type, item.id, recipient, item.revision, { actorMemberId: sender });
    const offers = [offer("project", project), offer("project", nested), offer("task", task)];
    deleteProject(db, project.id, { deleteTasks: true }, { actorMemberId: sender, viewerMemberId: sender });
    for (const item of offers) {
      expect(db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, item.id)).get()?.status).toBe("stale");
    }
  });

  it("acknowledges declined attention on the deleted project", () => {
    const db = ctx.handle.db;
    const project = insertTestProject(db, { title: "Deleted project", status: "active", ownerMemberId: sender });
    const offer = offerResponsibility(db, "project", project.id, recipient, project.revision, { actorMemberId: sender });
    resolveResponsibilityHandoff(db, offer.id, "decline", { actorMemberId: recipient });
    deleteProject(db, project.id, { deleteTasks: false }, { actorMemberId: sender });
    expect(db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get())
      .toMatchObject({ status: "declined", attentionAcknowledgedAt: expect.any(String) });
  });

  it("retires an inherited child's offer when its effective owner changes", () => {
    const parent = insertTestTask(ctx.handle.db, { title: "Parent", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const child = insertTestTask(ctx.handle.db, { title: "Inherited child", parentTaskId: parent.id, ownerInheritanceMode: "inherit" });
    const offer = offerResponsibility(ctx.handle.db, "task", child.id, recipient, child.revision, { actorMemberId: sender });
    updateTask(ctx.handle.db, parent.id, { ownerMemberId: recipient, ownerInheritanceMode: "explicit", expectedRevision: parent.revision }, { actorMemberId: sender, viewerMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get()?.status).toBe("stale");
  });

  it("retires inherited offers when a subtree moves away and does not revive them when it returns", () => {
    const alice = insertTestTask(ctx.handle.db, { title: "Alice", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const bob = insertTestTask(ctx.handle.db, { title: "Bob", ownerMemberId: recipient, ownerInheritanceMode: "explicit" });
    const root = insertTestTask(ctx.handle.db, { title: "Moving", parentTaskId: alice.id, ownerInheritanceMode: "inherit" });
    const child = insertTestTask(ctx.handle.db, { title: "Inherited", parentTaskId: root.id, ownerInheritanceMode: "inherit" });
    const explicit = insertTestTask(ctx.handle.db, { title: "Explicit", parentTaskId: root.id, ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const inheritedOffer = offerResponsibility(ctx.handle.db, "task", child.id, recipient, child.revision, { actorMemberId: sender });
    const explicitOffer = offerResponsibility(ctx.handle.db, "task", explicit.id, recipient, explicit.revision, { actorMemberId: sender });
    const moved = moveTask(ctx.handle.db, root.id, { parentTaskId: bob.id, expectedRevision: root.revision }, { actorMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, inheritedOffer.id)).get()?.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, explicitOffer.id)).get()?.status).toBe("pending");
    moveTask(ctx.handle.db, root.id, { parentTaskId: alice.id, expectedRevision: moved.revision }, { actorMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, inheritedOffer.id)).get()?.status).toBe("stale");
  });

  it("reconciles offers when an explicit descendant moves under a private ancestor", async () => {
    expect(recipient).not.toBe(sender);
    const createOffer = (title: string) => {
      const source = insertTestTask(ctx.handle.db, { title: `${title} source`, ownerMemberId: sender, ownerInheritanceMode: "explicit" });
      const destination = insertTestTask(ctx.handle.db, {
        title: `${title} private destination`,
        ownerMemberId: sender,
        ownerInheritanceMode: "explicit",
        privacyOwnerMemberId: sender,
      });
      const root = insertTestTask(ctx.handle.db, { title: `${title} root`, parentTaskId: source.id, ownerInheritanceMode: "inherit" });
      const explicitDescendant = insertTestTask(ctx.handle.db, {
        title: `${title} explicit descendant`,
        parentTaskId: root.id,
        ownerMemberId: sender,
        ownerInheritanceMode: "explicit",
      });
      const revisionBeforeMove = explicitDescendant.revision;
      const offer = offerResponsibility(ctx.handle.db, "task", explicitDescendant.id, recipient, revisionBeforeMove, { actorMemberId: sender });
      return { destination, root, explicitDescendant, revisionBeforeMove, offer };
    };
    const moveOfferIntoPrivateParent = (fixture: ReturnType<typeof createOffer>) => {
      // Reproduce the legacy transition directly; new moves cannot change privacy.
      const moved = ctx.handle.db.update(schema.workItems).set({ parentId: fixture.destination.id })
        .where(eq(schema.workItems.id, fixture.root.id)).returning().get();
      const afterMove = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, fixture.explicitDescendant.id)).get();
      expect(moved.parentId).toBe(fixture.destination.id);
      expect(afterMove).toMatchObject({
        revision: fixture.revisionBeforeMove,
        ownerMemberId: sender,
        privacyOwnerMemberId: sender,
      });
      expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, fixture.offer.id)).get()?.status).toBe("pending");
      return fixture.offer;
    };

    const listedOffer = moveOfferIntoPrivateParent(createOffer("Read"));
    const listed = listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: recipient }).find((row) => row.id === listedOffer.id);
    expect(listed).toMatchObject({ status: "stale", item: null });

    const queuedFixture = createOffer("Dispatch");
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ requestedAt: "2026-12-24T11:00:00.000Z" })
      .where(eq(schema.responsibilityHandoffs.id, queuedFixture.offer.id)).run();
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/privacy-mismatch", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, new Date("2026-12-27T12:00:00.000Z"))).toBe(1);
    const event = ctx.handle.db.select().from(schema.notificationEvents).all()[0]!;
    moveOfferIntoPrivateParent(queuedFixture);

    const payloads: string[] = [];
    await dispatchNotificationEvents(
      ctx.handle.db,
      { send: async (_subscription, payload) => { payloads.push(payload); } },
      { error: () => undefined },
      new Date("2026-12-27T12:00:00.000Z"),
    );
    expect(payloads).toHaveLength(0);
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, queuedFixture.offer.id)).get()?.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, event.id)).get()?.processedAt).not.toBeNull();

    const enqueueFixture = createOffer("Enqueue");
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ requestedAt: "2026-12-24T11:00:00.000Z" })
      .where(eq(schema.responsibilityHandoffs.id, enqueueFixture.offer.id)).run();
    moveOfferIntoPrivateParent(enqueueFixture);
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, new Date("2026-12-27T12:00:00.000Z"))).toBe(0);
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, enqueueFixture.offer.id)).get()?.status).toBe("stale");
  });

  it("counts inherited project-root tasks and their inherited descendants", () => {
    const project = insertTestProject(ctx.handle.db, { title: "Project with inherited work", status: "active", ownerMemberId: sender });
    const root = insertTestTask(ctx.handle.db, { title: "Root task", projectId: project.id, ownerInheritanceMode: "inherit" });
    insertTestTask(ctx.handle.db, { title: "Nested task", parentTaskId: root.id, ownerInheritanceMode: "inherit" });
    insertTestTask(ctx.handle.db, { title: "Explicit task", parentTaskId: root.id, ownerMemberId: recipient, ownerInheritanceMode: "explicit" });
    const offer = offerResponsibility(ctx.handle.db, "project", project.id, recipient, project.revision, { actorMemberId: sender });

    expect(listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: recipient }).find((row) => row.id === offer.id)?.item?.inheritedTaskCount).toBe(2);
  });

  it("retires only offers on descendants whose owners change during task-to-project conversion", () => {
    const parent = insertTestTask(ctx.handle.db, { title: "Container", status: "someday", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const inherited = insertTestTask(ctx.handle.db, { title: "Inherited child", parentTaskId: parent.id, ownerInheritanceMode: "inherit" });
    const explicit = insertTestTask(ctx.handle.db, { title: "Explicit child", parentTaskId: parent.id, ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const inheritedOffer = offerResponsibility(ctx.handle.db, "task", inherited.id, recipient, inherited.revision, { actorMemberId: sender });
    const explicitOffer = offerResponsibility(ctx.handle.db, "task", explicit.id, recipient, explicit.revision, { actorMemberId: sender });

    convertTaskToStory(ctx.handle.db, parent.id, { status: "backlog", expectedRevision: parent.revision }, { actorMemberId: sender, viewerMemberId: sender });

    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, inheritedOffer.id)).get()?.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, explicitOffer.id)).get()?.status).toBe("pending");
  });

  it("retires inherited offers on scope-driven driver clearing and never revives them", () => {
    const project = insertTestProject(ctx.handle.db, { title: "Work backlog", scope: "work", ownerMemberId: sender });
    const task = insertTestTask(ctx.handle.db, { title: "Inherited work", projectId: project.id, scope: "work", ownerInheritanceMode: "inherit" });
    // Legacy offers predate the prohibition on handing off nested work.
    const offer = ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      entityType: "task", workItemId: task.id, revisionAtRequest: task.revision,
      requesterMemberId: sender, recipientMemberId: recipient, requestedAt: new Date().toISOString(), status: "pending",
    }).returning().get();

    const converted = updateProject(ctx.handle.db, project.id, { scope: "household", expectedRevision: project.revision }, { actorMemberId: sender, viewerMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get()?.status).toBe("stale");

    updateProject(ctx.handle.db, project.id, { scope: "work", ownerMemberId: sender, expectedRevision: converted.revision }, { actorMemberId: sender, viewerMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get()?.status).toBe("stale");
  });

  it("retires inherited offers when activation, backlog return, or reopen changes the project driver", () => {
    const backlog = insertTestProject(ctx.handle.db, { title: "Backlog", scope: "household" });
    const backlogTask = insertTestTask(ctx.handle.db, { title: "Backlog task", projectId: backlog.id, ownerInheritanceMode: "inherit" });
    const activated = activateProject(ctx.handle.db, backlog.id, { ownerMemberId: sender, expectedRevision: backlog.revision, nextActionTitle: "Start work" }, { actorMemberId: sender, viewerMemberId: sender });
    const backlogOffer = offerResponsibility(ctx.handle.db, "task", backlogTask.id, recipient, backlogTask.revision, { actorMemberId: sender });
    returnProjectToBacklog(ctx.handle.db, backlog.id, { actorMemberId: sender, viewerMemberId: sender }, activated.revision);
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, backlogOffer.id)).get()?.status).toBe("stale");
    activateProject(ctx.handle.db, backlog.id, { ownerMemberId: sender, expectedRevision: activated.revision + 1, nextActionTitle: "Start again" }, { actorMemberId: sender, viewerMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, backlogOffer.id)).get()?.status).toBe("stale");

    const completed = insertTestProject(ctx.handle.db, { title: "Completed project", status: "completed", ownerMemberId: sender });
    const completedTask = insertTestTask(ctx.handle.db, { title: "Completed project's task", projectId: completed.id, ownerInheritanceMode: "inherit" });
    const reopenOffer = offerResponsibility(ctx.handle.db, "task", completedTask.id, recipient, completedTask.revision, { actorMemberId: sender });
    reopenProject(ctx.handle.db, completed.id, { actorMemberId: recipient, viewerMemberId: recipient }, completed.revision, recipient, "Resume work");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, reopenOffer.id)).get()?.status).toBe("stale");
  });

  it("retires inherited task offers when a project driver changes", () => {
    const project = insertTestProject(ctx.handle.db, { title: "Project", status: "active", ownerMemberId: sender });
    const task = insertTestTask(ctx.handle.db, { title: "Project task", projectId: project.id, ownerInheritanceMode: "inherit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    updateProject(ctx.handle.db, project.id, { ownerMemberId: recipient, expectedRevision: project.revision }, { actorMemberId: sender, viewerMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get()?.status).toBe("stale");
  });

  it("retires offers atomically when a work item changes role", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Task to project", status: "someday", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const taskOffer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    convertTaskToStory(ctx.handle.db, task.id, { status: "backlog", expectedRevision: task.revision }, { actorMemberId: sender, viewerMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, taskOffer.id)).get()?.status).toBe("stale");

    const project = insertTestProject(ctx.handle.db, { title: "Project to task", status: "backlog", ownerMemberId: sender });
    const projectOffer = offerResponsibility(ctx.handle.db, "project", project.id, recipient, 1, { actorMemberId: sender });
    convertStoryToTask(ctx.handle.db, project.id, { expectedRevision: 1 }, { actorMemberId: sender, viewerMemberId: sender });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, projectOffer.id)).get()?.status).toBe("stale");
  });

  it("keeps pending requests discoverable beyond the resolved-history window", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Old pending", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const pending = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    ctx.handle.db.insert(schema.responsibilityHandoffs).values(Array.from({ length: 101 }, (_, index) => ({
      workItemId: 20000 + index,
      entityType: "task" as const,
      requesterMemberId: sender,
      recipientMemberId: recipient,
      status: "declined" as const,
      requestedAt: `2099-12-${String((index % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
      resolvedAt: "2099-12-31T12:00:00.000Z",
      revisionAtRequest: 1,
    }))).run();
    expect(listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: recipient }).some((row) => row.id === pending.id)).toBe(true);
  });

  it("requires authenticated session identity for the handoff API", async () => {
    const response = await ctx.app.inject({ method: "GET", url: "/api/responsibility-handoffs", headers: { "x-machbar-actor-member-id": String(recipient) } });
    expect(response.statusCode).toBe(401);
  });

  it("queues one push batch after 24 hours and durably covers those requests once", () => {
    const now = new Date("2026-12-25T12:00:02.000Z");
    const oldTask = insertTestTask(ctx.handle.db, { title: "Overdue task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const oldProject = insertTestProject(ctx.handle.db, { title: "Overdue project", status: "active", ownerMemberId: sender });
    const freshTask = insertTestTask(ctx.handle.db, { title: "Fresh task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/subscription", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    ctx.handle.db.insert(schema.responsibilityHandoffs).values([
      { workItemId: oldTask.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T12:00:00.000Z", revisionAtRequest: oldTask.revision },
      { workItemId: oldProject.id, entityType: "project", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T12:00:01.000Z", revisionAtRequest: oldProject.revision },
      { workItemId: freshTask.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-25T11:00:00.000Z", revisionAtRequest: freshTask.revision },
    ]).run();

    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(0);
    const events = ctx.handle.db.select().from(schema.notificationEvents).all();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "responsibility_handoff_batch", recipientMemberId: recipient, entityTitle: "2" });
    expect(buildNotificationPayload(ctx.handle.db, events[0]!, "en")).toMatchObject({ entity: null, recipientMemberId: recipient, body: expect.stringContaining("2 responsibility handoffs") });
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).all().filter((row) => row.overduePushCoveredAt !== null)).toHaveLength(2);
  });

  it("covers a pending request only after the 24-hour boundary", () => {
    const task = insertTestTask(ctx.handle.db, { title: "Boundary task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/subscription", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    const offer = ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      workItemId: task.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient,
      status: "pending", requestedAt: "2026-12-24T12:00:00.000Z", revisionAtRequest: task.revision,
    }).returning().get();
    const coveredAt = () => ctx.handle.db.select().from(schema.responsibilityHandoffs)
      .where(eq(schema.responsibilityHandoffs.id, offer.id)).get()?.overduePushCoveredAt;

    for (const instant of ["2026-12-25T11:59:59.999Z", "2026-12-25T12:00:00.000Z"]) {
      expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, new Date(instant))).toBe(0);
      expect(coveredAt()).toBeNull();
      expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(0);
    }

    const after = new Date("2026-12-25T12:00:00.001Z");
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, after)).toBe(1);
    expect(coveredAt()).toBe(after.toISOString());
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(1);
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, after)).toBe(0);
    expect(coveredAt()).toBe(after.toISOString());
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(1);
  });

  it("recounts unresolved batch members at dispatch", async () => {
    const now = new Date("2026-12-25T12:00:02.000Z");
    const task = insertTestTask(ctx.handle.db, { title: "Overdue task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const project = insertTestProject(ctx.handle.db, { title: "Overdue project", status: "active", ownerMemberId: sender });
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/subscription", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    ctx.handle.db.insert(schema.responsibilityHandoffs).values([
      { workItemId: task.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T12:00:00.000Z", revisionAtRequest: task.revision },
      { workItemId: project.id, entityType: "project", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T12:00:01.000Z", revisionAtRequest: project.revision },
    ]).run();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    const batch = ctx.handle.db.select().from(schema.notificationEvents).get()!;
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ status: "declined" }).where(eq(schema.responsibilityHandoffs.workItemId, task.id)).run();
    const payloads: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, { send: async (_subscription, payload) => { payloads.push(payload); } }, { error: () => undefined }, now);
    expect(payloads).toHaveLength(1);
    expect(JSON.parse(payloads[0]!).body).toContain("A responsibility handoff has been waiting");
    expect(ctx.handle.db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, batch.id)).get()?.processedAt).not.toBeNull();
  });

  it.each([1, 2])("recounts a batch after %s resolutions during the first device send", async (resolvedCount) => {
    const now = new Date("2026-12-25T12:00:02.000Z");
    const tasks = [1, 2].map(n => insertTestTask(ctx.handle.db, { title: `Task ${n}`, ownerMemberId: sender, ownerInheritanceMode: "explicit" }));
    ctx.handle.db.insert(schema.pushSubscriptions).values([1, 2].map(n => ({
      endpoint: `https://push.example/device${n}`, memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" as const,
    }))).run();
    const offers = tasks.map(task => ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      workItemId: task.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient,
      status: "pending", requestedAt: "2026-12-24T11:00:00.000Z", revisionAtRequest: task.revision,
    }).returning().get());
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    const payloads: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, { send: async (_subscription, payload) => {
      payloads.push(payload);
      if (payloads.length === 1) for (const offer of offers.slice(0, resolvedCount)) {
        ctx.handle.db.update(schema.responsibilityHandoffs).set({ status: "declined" })
          .where(eq(schema.responsibilityHandoffs.id, offer.id)).run();
      }
    } }, { error: () => undefined }, now);
    expect(payloads).toHaveLength(resolvedCount === 2 ? 1 : 2);
    if (resolvedCount === 1) expect(JSON.parse(payloads[1]!).body).toContain("A responsibility handoff has been waiting");
  });

  it("recounts a transiently failed device on retry without resending successful deliveries", async () => {
    const now = new Date("2026-12-25T12:00:02.000Z");
    const tasks = [1, 2].map(n => insertTestTask(ctx.handle.db, { title: `Task ${n}`, ownerMemberId: sender, ownerInheritanceMode: "explicit" }));
    ctx.handle.db.insert(schema.pushSubscriptions).values([1, 2].map(n => ({
      endpoint: `https://push.example/retry${n}`, memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" as const,
    }))).run();
    const offers = tasks.map(task => ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      workItemId: task.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient,
      status: "pending", requestedAt: "2026-12-24T11:00:00.000Z", revisionAtRequest: task.revision,
    }).returning().get());
    enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now);
    const sends: Array<{ endpoint: string; body: string }> = [];
    let failed = false;
    const transport = { send: async (subscription: { endpoint: string }, payload: string) => {
      sends.push({ endpoint: subscription.endpoint, body: JSON.parse(payload).body });
      if (subscription.endpoint.endsWith("retry1") && !failed) {
        failed = true;
        ctx.handle.db.update(schema.responsibilityHandoffs).set({ status: "declined" })
          .where(eq(schema.responsibilityHandoffs.id, offers[0]!.id)).run();
        throw new Error("temporary");
      }
    } };
    await dispatchNotificationEvents(ctx.handle.db, transport, { error: () => undefined }, now);
    await dispatchNotificationEvents(ctx.handle.db, transport, { error: () => undefined }, now);
    expect(sends.map(row => row.endpoint)).toEqual([
      "https://push.example/retry1", "https://push.example/retry2", "https://push.example/retry1",
    ]);
    expect(sends[1]!.body).toContain("A responsibility handoff has been waiting");
    expect(sends[2]!.body).toContain("A responsibility handoff has been waiting");
  });

  it("counts only unresolved requests in the overdue batch when newer requests exist", async () => {
    const now = new Date("2026-12-25T12:00:02.000Z");
    const overdueTask = insertTestTask(ctx.handle.db, { title: "Overdue task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const secondOverdueTask = insertTestTask(ctx.handle.db, { title: "Second overdue task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const freshTask = insertTestTask(ctx.handle.db, { title: "Fresh task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/subscription", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    ctx.handle.db.insert(schema.responsibilityHandoffs).values([
      { workItemId: overdueTask.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T11:00:00.000Z", revisionAtRequest: overdueTask.revision },
      { workItemId: secondOverdueTask.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T11:00:01.000Z", revisionAtRequest: secondOverdueTask.revision },
      { workItemId: freshTask.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-25T11:00:00.000Z", revisionAtRequest: freshTask.revision },
    ]).run();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ status: "declined" }).where(eq(schema.responsibilityHandoffs.workItemId, overdueTask.id)).run();
    const payloads: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, { send: async (_subscription, payload) => { payloads.push(payload); } }, { error: () => undefined }, now);
    expect(payloads).toHaveLength(1);
    expect(JSON.parse(payloads[0]!).body).toContain("A responsibility handoff has been waiting");
  });

  it("does not dispatch an overdue batch after a covered item changes revision", async () => {
    const now = new Date("2026-12-25T12:00:02.000Z");
    const task = insertTestTask(ctx.handle.db, { title: "Before edit", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const offer = offerResponsibility(ctx.handle.db, "task", task.id, recipient, task.revision, { actorMemberId: sender });
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ requestedAt: "2026-12-24T11:00:00.000Z" })
      .where(eq(schema.responsibilityHandoffs.id, offer.id)).run();
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/changed", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();

    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    const event = ctx.handle.db.select().from(schema.notificationEvents).get()!;
    updateTask(ctx.handle.db, task.id, { title: "After edit", expectedRevision: task.revision }, { actorMemberId: sender, viewerMemberId: sender });
    const payloads: string[] = [];

    await dispatchNotificationEvents(ctx.handle.db, { send: async (_subscription, payload) => { payloads.push(payload); } }, { error: () => undefined }, now);

    expect(payloads).toHaveLength(0);
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, offer.id)).get()?.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, event.id)).get()?.processedAt).not.toBeNull();
  });

  it("does not dispatch a queued batch after every covered request is resolved", async () => {
    const now = new Date("2026-12-25T12:00:02.000Z");
    const task = insertTestTask(ctx.handle.db, { title: "Overdue task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    ctx.handle.db.insert(schema.pushSubscriptions).values({ endpoint: "https://push.example/subscription", memberId: recipient, p256dh: "p256dh", auth: "auth", locale: "en" }).run();
    ctx.handle.db.insert(schema.responsibilityHandoffs).values({ workItemId: task.id, entityType: "task", requesterMemberId: sender, recipientMemberId: recipient, status: "pending", requestedAt: "2026-12-24T12:00:00.000Z", revisionAtRequest: task.revision }).run();
    expect(enqueueOverdueResponsibilityHandoffs(ctx.handle.db, now)).toBe(1);
    const batch = ctx.handle.db.select().from(schema.notificationEvents).get()!;
    ctx.handle.db.update(schema.responsibilityHandoffs).set({ status: "withdrawn" }).where(eq(schema.responsibilityHandoffs.workItemId, task.id)).run();
    const payloads: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, { send: async (_subscription, payload) => { payloads.push(payload); } }, { error: () => undefined }, now);
    expect(payloads).toHaveLength(0);
    expect(ctx.handle.db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, batch.id)).get()?.processedAt).not.toBeNull();
  });
});
