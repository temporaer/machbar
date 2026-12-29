import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../src/db/schema.js";
import { Graph } from "../src/domain/graph.js";
import { moveProject, moveTask } from "../src/domain/structuralMoves.js";
import { updateProject } from "../src/domain/storyCrud.js";
import { updateTask } from "../src/domain/taskCrud.js";
import { enqueueCriticalAttention } from "../src/notifications/criticalAttention.js";
import { dispatchNotificationEvents } from "../src/notifications/delivery.js";
import {
  closeTestContext,
  createTestContext,
  insertTestProject,
  insertTestTask,
  type TestContext,
} from "./helpers.js";

const now = new Date("2026-04-02T12:00:00.000Z");
const variants = [
  { privacy: "work", role: "task" },
  { privacy: "work", role: "project" },
  { privacy: "durable", role: "task" },
  { privacy: "durable", role: "project" },
] as const;

describe("critical attention authorization", () => {
  let ctx: TestContext;
  let owner: number;
  let other: number;

  beforeEach(() => {
    ctx = createTestContext();
    ctx.handle.db.insert(schema.householdSettings)
      .values({ key: "timezone", value: "UTC" })
      .onConflictDoUpdate({ target: schema.householdSettings.key, set: { value: "UTC" } }).run();
    owner = ctx.handle.db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get().id;
    other = ctx.handle.db.insert(schema.members).values({ name: "Other", color: "#654321" }).returning().get().id;
    for (const memberId of [owner, other]) {
      ctx.handle.db.insert(schema.pushSubscriptions).values({
        memberId, endpoint: `https://push.example/${memberId}`, p256dh: "key", auth: "auth", locale: "en", timezone: "UTC",
      }).run();
      ctx.handle.db.insert(schema.memberForegroundPresence)
        .values({ memberId, lastForegroundAt: "2026-04-01T11:00:00.000Z" }).run();
    }
  });

  afterEach(async () => closeTestContext(ctx));

  it.each(variants)("only includes the owner’s $privacy $role at enqueue and delivery", async ({ privacy, role }) => {
    const values = {
      title: "Hidden sentinel",
      dueDate: "2026-04-01",
      ownerMemberId: owner,
      scope: privacy === "work" ? "work" as const : "household" as const,
      ...(privacy === "durable" ? { privacyOwnerMemberId: owner } : {}),
    };
    const item = role === "task"
      ? insertTestTask(ctx.handle.db, { ...values, ownerInheritanceMode: "explicit" })
      : insertTestProject(ctx.handle.db, { ...values, status: "active" });
    const shared = insertTestTask(ctx.handle.db, { title: "Shared", dueDate: "2026-04-02" });
    const visible = (memberId: number) => {
      const graph = Graph.load(ctx.handle.db, "2026-04-02", memberId, now.toISOString());
      return role === "task" ? graph.tasksById.has(item.id) : graph.projectsById.has(item.id);
    };
    expect(visible(owner)).toBe(true);
    expect(visible(other)).toBe(false);

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(2);
    const coverage = ctx.handle.db.select().from(schema.criticalAttentionCoverage).all();
    const itemKey = `${role}:${item.id}:2026-04-01:overdue`;
    const sharedKey = `task:${shared.id}:2026-04-02:today`;
    expect(coverage.filter((row) => row.memberId === owner).map((row) => row.coverageKey).sort())
      .toEqual([itemKey, sharedKey].sort());
    expect(coverage.filter((row) => row.memberId === other).map((row) => row.coverageKey)).toEqual([sharedKey]);

    const events = ctx.handle.db.select().from(schema.notificationEvents).all();
    const ownerCounts = JSON.parse(events.find((event) => event.recipientMemberId === owner)!.entityTitle);
    const otherCounts = JSON.parse(events.find((event) => event.recipientMemberId === other)!.entityTitle);
    expect(ownerCounts[role === "task" ? "overdue" : "overdueProject"]).toBe(1);
    expect(otherCounts[role === "task" ? "overdue" : "overdueProject"]).toBe(0);

    const sent = new Map<number, string>();
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (device, payload) => { sent.set(Number(device.endpoint.split("/").at(-1)), payload); },
    }, { error: vi.fn() }, now);
    expect(sent.size).toBe(2);
    expect(JSON.parse(sent.get(owner)!).body).toContain("2 items need");
    expect(JSON.parse(sent.get(other)!).body).toContain("1 item needs");
    expect(JSON.parse(sent.get(owner)!).body).toContain(role === "task" ? "1 overdue task" : "1 overdue project deadline");
    expect(JSON.parse(sent.get(other)!).body).not.toContain("overdue");
    expect([...sent.values()].join(" ")).not.toContain("Hidden sentinel");
  });

  it("does not add the project driver as a recipient for another member's task deadline", () => {
    const project = insertTestProject(ctx.handle.db, {
      title: "Assigned project",
      status: "active",
      ownerMemberId: owner,
    });
    const task = insertTestTask(ctx.handle.db, {
      title: "Assigned deadline",
      projectId: project.id,
      dueDate: "2026-04-01",
      ownerMemberId: other,
      ownerInheritanceMode: "explicit",
    });

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(1);
    const coverage = ctx.handle.db.select().from(schema.criticalAttentionCoverage).all();
    expect(coverage.filter((row) => row.memberId === owner)).toEqual([]);
    expect(coverage.filter((row) => row.memberId === other).map((row) => row.coverageKey))
      .toEqual([`task:${task.id}:2026-04-01:overdue`]);
  });

  it.each(variants.flatMap((variant) => [
    { ...variant, stage: "before delivery" as const },
    { ...variant, stage: "before retry" as const },
  ]))("rechecks $privacy $role access $stage", async ({ privacy, role, stage }) => {
    const shared = insertTestTask(ctx.handle.db, { title: "Shared", dueDate: "2026-04-02" });
    const item = role === "task"
      ? insertTestTask(ctx.handle.db, {
        title: "Changing access", dueDate: "2026-04-01",
        ...(privacy === "work" ? { scope: "work", ownerMemberId: owner, ownerInheritanceMode: "explicit" } : {}),
      })
      : insertTestProject(ctx.handle.db, {
        title: "Changing access", dueDate: "2026-04-01",
        ...(privacy === "work" ? { scope: "work", ownerMemberId: owner, status: "active" } : {}),
      });
    const visible = (memberId: number) => {
      const graph = Graph.load(ctx.handle.db, "2026-04-02", memberId, now.toISOString());
      return role === "task" ? graph.tasksById.has(item.id) : graph.projectsById.has(item.id);
    };
    expect(visible(owner)).toBe(true);
    expect(visible(other)).toBe(privacy === "durable");

    expect(enqueueCriticalAttention(ctx.handle.db, now)).toBe(2);
    const original = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.recipientMemberId, owner)).get()!;
    const initialCounts = JSON.parse(original.entityTitle);
    expect(initialCounts[role === "task" ? "overdue" : "overdueProject"]).toBe(1);
    if (stage === "before retry") {
      await dispatchNotificationEvents(ctx.handle.db, { send: async () => { throw new Error("offline"); } }, { error: vi.fn() }, now);
      expect(ctx.handle.db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, original.id)).get()?.processedAt).toBeNull();
    }

    if (privacy === "work") {
      if (role === "task") {
        updateTask(ctx.handle.db, item.id, { ownerMemberId: other, ownerInheritanceMode: "explicit", expectedRevision: item.revision }, { actorMemberId: owner });
      } else {
        updateProject(ctx.handle.db, item.id, { ownerMemberId: other, expectedRevision: item.revision }, { actorMemberId: owner });
      }
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get()?.ownerMemberId).toBe(other);
    } else {
      const parent = role === "task"
        ? insertTestTask(ctx.handle.db, { title: "Private parent", privacyOwnerMemberId: other })
        : insertTestProject(ctx.handle.db, { title: "Private parent", privacyOwnerMemberId: other });
      if (role === "task") {
        moveTask(ctx.handle.db, item.id, { parentTaskId: parent.id, expectedRevision: item.revision }, { actorMemberId: other });
      } else {
        moveProject(ctx.handle.db, item.id, {
          parentId: parent.id, expectedRevision: item.revision,
          expectedHierarchyRevisions: [{ id: item.id, revision: item.revision }, { id: parent.id, revision: parent.revision }],
        }, { actorMemberId: other });
      }
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get()?.privacyOwnerMemberId).toBe(other);
    }
    expect(visible(owner)).toBe(false);
    expect(visible(other)).toBe(true);

    const sent = new Map<number, string>();
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (device, payload) => { sent.set(Number(device.endpoint.split("/").at(-1)), payload); },
    }, { error: vi.fn() }, now);
    const payload = JSON.parse(sent.get(owner)!);
    expect(payload.body).toContain("1 task due today");
    expect(payload.body).not.toContain("overdue");
    expect(sent.get(owner)).not.toContain("Changing access");
    expect(ctx.handle.db.select().from(schema.criticalAttentionCoverage).all()
      .some((row) => row.memberId === owner && row.coverageKey === `task:${shared.id}:2026-04-02:today`)).toBe(true);
  });
});
