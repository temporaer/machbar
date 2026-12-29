import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import * as schema from "../src/db/schema.js";
import { Graph } from "../src/domain/graph.js";
import { buildAgenda } from "../src/domain/agenda.js";
import { buildWeekAgenda } from "../src/domain/weekAgenda.js";
import { offerResponsibility, resolveResponsibilityHandoff } from "../src/domain/responsibilityHandoffs.js";
import { closeTestContext, createTestContext, insertTestProject, insertTestTask, type TestContext } from "./helpers.js";

const today = "2030-05-10";
const monday = "2030-05-06";

describe("project-driver deadline attention", () => {
  let ctx: TestContext;
  let driverId: number;
  let assigneeId: number;
  let otherMemberId: number;
  let projectId: number;

  beforeEach(() => {
    ctx = createTestContext();
    driverId = ctx.handle.db.insert(schema.members)
      .values({ name: "Driver", color: "#000000" }).returning({ id: schema.members.id }).get().id;
    assigneeId = ctx.handle.db.insert(schema.members)
      .values({ name: "Assignee", color: "#000000" }).returning({ id: schema.members.id }).get().id;
    otherMemberId = ctx.handle.db.insert(schema.members)
      .values({ name: "Other", color: "#000000" }).returning({ id: schema.members.id }).get().id;
    projectId = insertTestProject(ctx.handle.db, {
      title: "Shared project",
      status: "active",
      ownerMemberId: driverId,
    }).id;
  });

  afterEach(async () => {
    await closeTestContext(ctx);
  });

  function task(
    title: string,
    values: {
      ownerMemberId?: number | null;
      ownerInheritanceMode?: "inherit" | "explicit" | "none";
      dueDate?: string | null;
      scheduledDate?: string | null;
      revisitAt?: string | null;
      projectId?: number;
      parentTaskId?: number;
      scope?: "household" | "work";
      status?: "captured" | "actionable" | "someday" | "done" | "cancelled";
      privacyOwnerMemberId?: number | null;
    } = {},
  ) {
    return insertTestTask(ctx.handle.db, {
      title,
      projectId: values.projectId ?? projectId,
      ...(values.parentTaskId !== undefined ? { parentTaskId: values.parentTaskId } : {}),
      ownerMemberId: values.ownerMemberId !== undefined ? values.ownerMemberId : assigneeId,
      ownerInheritanceMode: values.ownerInheritanceMode ?? "explicit",
      dueDate: values.dueDate ?? null,
      scheduledDate: values.scheduledDate ?? null,
      revisitAt: values.revisitAt ?? null,
      scope: values.scope ?? "household",
      status: values.status ?? "actionable",
      taskKind: "action",
      ...(values.privacyOwnerMemberId !== undefined
        ? { privacyOwnerMemberId: values.privacyOwnerMemberId }
        : {}),
    });
  }

  async function todayAgenda(memberId: number, scope = "mine") {
    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/agenda/today?scope=${scope}&memberId=${memberId}&date=${today}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  }

  it("adds only delegated real deadlines to the driver's Today attention", async () => {
    const overdue = task("Overdue", { dueDate: "2030-05-09" });
    const dueToday = task("Due today", { dueDate: today });
    const dueSoon = task("Due soon", { dueDate: "2030-05-13" });
    const futurePlan = task("Future plan, real deadline", {
      dueDate: "2030-05-13",
      scheduledDate: "2030-05-16",
    });
    const future = task("Future deadline", { dueDate: "2030-05-14" });
    const planned = task("Planned only", { scheduledDate: today });
    const revisit = task("Revisit only", { revisitAt: "2030-05-09T12:00:00.000Z" });
    const parent = task("Parent deadline", { dueDate: today });
    const child = task("Child deadline", { parentTaskId: parent.id, dueDate: today });
    const own = task("Driver-owned", {
      ownerMemberId: driverId,
      dueDate: today,
    });
    const shared = task("Shared", {
      ownerMemberId: null,
      ownerInheritanceMode: "none",
      dueDate: today,
    });

    const driverAgenda = await todayAgenda(driverId);
    const sections = ["overdue", "dueToday", "dueSoon", "planned", "revisit", "shared", "unscheduled"] as const;
    const driverRows = sections.flatMap((section) => driverAgenda[section]);
    const rowIds = driverRows.map((row: { id: number }) => row.id);
    expect(rowIds).toEqual(expect.arrayContaining([
      overdue.id, dueToday.id, dueSoon.id, futurePlan.id, parent.id, child.id, own.id, shared.id,
    ]));
    for (const taskId of [future.id, planned.id, revisit.id]) {
      expect(rowIds).not.toContain(taskId);
    }
    expect(rowIds.filter((id: number) => id === dueToday.id)).toHaveLength(1);
    expect(rowIds.filter((id: number) => id === child.id)).toHaveLength(1);
    expect(driverRows.find((row: { id: number }) => row.id === parent.id)?.children)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: child.id })]));
    for (const taskId of [overdue.id, dueToday.id, dueSoon.id]) {
      expect(driverRows.find((row: { id: number }) => row.id === taskId))
        .toHaveProperty("delegatedDeadline", true);
    }
    expect(driverRows.find((row: { id: number }) => row.id === own.id))
      .not.toHaveProperty("delegatedDeadline", true);
    expect(driverRows.find((row: { id: number }) => row.id === shared.id))
      .not.toHaveProperty("delegatedDeadline", true);

    const assigneeAgenda = await todayAgenda(assigneeId);
    const assigneeRows = sections.flatMap((section) => assigneeAgenda[section]);
    expect(assigneeRows.map((row: { id: number }) => row.id)).toContain(dueToday.id);
    expect(assigneeRows.find((row: { id: number }) => row.id === dueToday.id))
      .not.toHaveProperty("delegatedDeadline", true);
  });

  it("keeps blocked and context-unavailable delegated deadlines in attention", async () => {
    const blocker = task("Unfinished prerequisite");
    const blocked = task("Blocked deadline", { dueDate: today });
    const unavailable = task("Unavailable deadline", { dueDate: today });
    ctx.handle.db.insert(schema.taskDependencies).values({
      taskId: blocked.id,
      dependsOnTaskId: blocker.id,
    }).run();

    const graph = Graph.load(ctx.handle.db, today, driverId, `${today}T12:00:00.000Z`);
    const agenda = buildAgenda(graph, {
      memberId: driverId,
      scope: "mine",
      today,
      now: `${today}T12:00:00.000Z`,
      includeProjectDriverDeadlines: true,
      contextAvailability: () => ({
        status: "unavailable",
        availableNow: false,
        missingContexts: [],
      }),
    });
    expect(agenda.dueToday.map((row) => row.id))
      .toEqual(expect.arrayContaining([blocked.id, unavailable.id]));
    expect(agenda.dueToday.find((row) => row.id === blocked.id)?.blocked).toBe(true);
  });

  it("keeps pending handoffs with the assignee and updates the label after acceptance", async () => {
    const assigned = task("Handoff deadline", { dueDate: today });
    const pending = offerResponsibility(
      ctx.handle.db,
      "task",
      assigned.id,
      driverId,
      assigned.revision,
      { actorMemberId: assigneeId },
    );

    const duringHandoff = await todayAgenda(driverId);
    expect(duringHandoff.dueToday).toContainEqual(
      expect.objectContaining({ id: assigned.id, delegatedDeadline: true }),
    );
    expect((await todayAgenda(assigneeId)).dueToday.map((row: { id: number }) => row.id))
      .toContain(assigned.id);

    resolveResponsibilityHandoff(ctx.handle.db, pending.id, "accept", {
      actorMemberId: driverId,
    });
    const afterAcceptance = await todayAgenda(driverId);
    expect(afterAcceptance.dueToday).toContainEqual(
      expect.objectContaining({ id: assigned.id }),
    );
    expect(afterAcceptance.dueToday.find((row: { id: number }) => row.id === assigned.id))
      .not.toHaveProperty("delegatedDeadline", true);
    expect((await todayAgenda(assigneeId)).dueToday.map((row: { id: number }) => row.id))
      .not.toContain(assigned.id);
  });

  it("recomputes responsibility after project moves, deadline removal, completion, and cancellation", async () => {
    const moved = task("Moved deadline", { dueDate: today });
    const cleared = task("Cleared deadline", { dueDate: today });
    const completed = task("Completed deadline", { dueDate: today });
    const cancelled = task("Cancelled deadline", { dueDate: today });
    const secondProject = insertTestProject(ctx.handle.db, {
      title: "Second project",
      status: "active",
      ownerMemberId: otherMemberId,
    });
    const visibleBefore = await todayAgenda(driverId);
    for (const item of [moved, cleared, completed, cancelled]) {
      expect(visibleBefore.dueToday.map((row: { id: number }) => row.id)).toContain(item.id);
    }

    const move = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${moved.id}/move`,
      payload: {
        parentTaskId: null,
        projectId: secondProject.id,
        position: 0,
        expectedRevision: moved.revision,
      },
    });
    expect(move.statusCode).toBe(200);
    expect((await todayAgenda(driverId)).dueToday.map((row: { id: number }) => row.id))
      .not.toContain(moved.id);
    expect((await todayAgenda(otherMemberId)).dueToday.map((row: { id: number }) => row.id))
      .toContain(moved.id);

    const clear = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${cleared.id}`,
      payload: { dueDate: null, expectedRevision: cleared.revision },
    });
    expect(clear.statusCode).toBe(200);
    expect((await todayAgenda(driverId)).dueToday.map((row: { id: number }) => row.id))
      .not.toContain(cleared.id);

    const completion = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${completed.id}/complete`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(assigneeId) },
    });
    expect(completion.statusCode, completion.body).toBe(200);
    expect((await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${cancelled.id}/cancel`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(assigneeId) },
    })).statusCode).toBe(200);
    const afterTerminalTransitions = await todayAgenda(driverId);
    const remaining = ["overdue", "dueToday", "dueSoon"]
      .flatMap((section) => afterTerminalTransitions[section].map((row: { id: number }) => row.id));
    expect(remaining).not.toContain(completed.id);
    expect(remaining).not.toContain(cancelled.id);
  });

  it("uses the nearest project driver and places delegated Week rows on due dates only", async () => {
    const outerDeadline = task("Outer deadline", {
      dueDate: "2030-05-12",
      scheduledDate: "2030-05-10",
      revisitAt: "2030-05-11T12:00:00.000Z",
    });
    const nestedProject = insertTestProject(ctx.handle.db, {
      title: "Nested project",
      status: "active",
      ownerMemberId: assigneeId,
      parentId: projectId,
    });
    const nestedDeadline = task("Nested deadline", {
      projectId: nestedProject.id,
      ownerMemberId: otherMemberId,
      dueDate: "2030-05-12",
    });

    const compileWeek = (memberId: number) =>
      buildWeekAgenda(Graph.load(ctx.handle.db, today, memberId), {
        start: monday,
        today,
        memberId,
        scope: "mine",
        includeProjectDriverDeadlines: true,
      });
    const driverWeek = compileWeek(driverId);
    const driverItems = driverWeek.days.flatMap((day) => day.items);
    expect(driverItems.map((item) => item.id)).toContain(outerDeadline.id);
    expect(driverItems.map((item) => item.id)).not.toContain(nestedDeadline.id);
    expect(driverItems.find((item) => item.id === outerDeadline.id)).toMatchObject({
      placement: "due",
      attentionDate: "2030-05-12",
      task: { delegatedDeadline: true },
    });
    expect(driverWeek.days.find((day) => day.date === "2030-05-10")?.items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: outerDeadline.id })]));
    expect(driverWeek.days.find((day) => day.date === "2030-05-11")?.items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: outerDeadline.id })]));
    expect(driverWeek.unplanned.map((item) => item.id)).not.toContain(outerDeadline.id);

    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/agenda/week?start=${monday}&today=${today}&scope=mine&memberId=${driverId}`,
    });
    expect(response.statusCode).toBe(200);
    const weekResponse = response.json();
    const item = weekResponse.days.flatMap((day: { items: Array<{ id: number }> }) => day.items)
      .find((row: { id: number }) => row.id === outerDeadline.id);
    expect(item).toMatchObject({
      placement: "due",
      attentionDate: "2030-05-12",
      task: { delegatedDeadline: true },
    });

    const nestedDriverWeek = compileWeek(assigneeId);
    const nestedItems = nestedDriverWeek.days.flatMap((day) => day.items);
    expect(nestedItems.map((item) => item.id)).toContain(nestedDeadline.id);
    expect(nestedItems.find((item) => item.id === nestedDeadline.id))
      .toMatchObject({ task: { delegatedDeadline: true }, placement: "due" });

    const allAgenda = buildAgenda(Graph.load(ctx.handle.db, today), {
      today,
      now: `${today}T12:00:00.000Z`,
      scope: "all",
    });
    const allRows = [
      ...allAgenda.overdue,
      ...allAgenda.dueToday,
      ...allAgenda.dueSoon,
      ...allAgenda.planned,
      ...allAgenda.revisit,
      ...allAgenda.shared,
      ...allAgenda.unscheduled,
    ];
    expect(allRows.filter((item) => item.id === outerDeadline.id)).toHaveLength(1);
    expect(allRows.find((item) => item.id === outerDeadline.id))
      .not.toHaveProperty("delegatedDeadline", true);
  });

  it("does not use a hidden work or private assignment to infer responsibility", async () => {
    const workTask = task("Hidden work task", {
      dueDate: today,
      scope: "work",
      ownerMemberId: assigneeId,
    });
    const privateTask = task("Private task", {
      dueDate: today,
      privacyOwnerMemberId: assigneeId,
    });

    const response = await todayAgenda(driverId);
    const visibleIds = ["overdue", "dueToday", "dueSoon"]
      .flatMap((section) => response[section].map((row: { id: number }) => row.id));
    expect(visibleIds).not.toContain(workTask.id);
    expect(visibleIds).not.toContain(privateTask.id);
    expect(JSON.stringify(response)).not.toContain("Hidden work task");
    expect(JSON.stringify(response)).not.toContain("Private task");
  });
});
