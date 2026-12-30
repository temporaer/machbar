import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACTIVITY_ACTOR_HEADER, type Project, type Task, type WeekAgenda } from "@machbar/shared";
import { eq } from "drizzle-orm";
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
      kind?: "action" | "reference";
      additionalNextAction?: boolean;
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
      taskKind: values.kind ?? "action",
      additionalNextAction: values.additionalNextAction ?? false,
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

  async function weekAgenda(memberId: number, scope = "mine") {
    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/agenda/week?start=${monday}&today=${today}&scope=${scope}&memberId=${memberId}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json() as WeekAgenda;
  }

  it("does not grant a project driver another member's missed plan without a deadline", async () => {
    const missed = task("Other member's missed plan", { scheduledDate: "2030-05-09" });
    const shared = task("Shared missed plan", { scheduledDate: "2030-05-09", ownerMemberId: null, ownerInheritanceMode: "none" });
    const driverAgenda = await todayAgenda(driverId);
    expect(driverAgenda.missedPlans.map((item: Task) => item.id)).toContain(shared.id);
    expect(driverAgenda.missedPlans.map((item: Task) => item.id)).not.toContain(missed.id);
    expect((await todayAgenda(assigneeId)).missedPlans.map((item: Task) => item.id)).toContain(missed.id);
    expect((await todayAgenda(driverId, "all")).missedPlans.map((item: Task) => item.id)).toContain(missed.id);
  });

  function taskIds(task: Task | null | undefined): number[] {
    return task ? [task.id, ...task.children.flatMap(taskIds)] : [];
  }

  function projectTaskIds(project: Project & { childStories?: Project[] }): number[] {
    return [
      ...taskIds(project.nextAction),
      ...taskIds(project.deferredNextAction),
      ...(project.additionalNextActions ?? []).flatMap(taskIds),
      ...(project.childStories ?? []).flatMap(projectTaskIds),
    ];
  }

  it("places a deep chain of delegated deadlines once without losing its unplanned leaf", async () => {
    const datedIds: number[] = [];
    let parentTaskId: number | undefined;
    for (let index = 0; index < 64; index++) {
      const node = task(`Deadline ${index}`, { parentTaskId, dueDate: today });
      datedIds.push(node.id);
      parentTaskId = node.id;
    }
    const leaf = task("Own leaf", { parentTaskId, ownerMemberId: driverId });
    const week = await weekAgenda(driverId);
    const dated = week.days.flatMap((day) => day.items).filter((item) => item.role === "task");
    expect(dated.map((item) => item.id).sort((a, b) => a - b)).toEqual(datedIds);
    expect(dated.flatMap((item) => taskIds(item.task)).sort((a, b) => a - b)).toEqual(datedIds);
    expect(week.unplanned.flatMap((item) => taskIds(item.task))).toContain(leaf.id);
  });

  it.each([
    ["owned", false, false],
    ["shared", true, false],
    ["owned through foreign and reference containers", false, true],
    ["shared through foreign and reference containers", true, true],
  ])("keeps an %s unplanned leaf only in its own Week root", async (_label, shared, mixed) => {
    ctx.handle.db.update(schema.workItems)
      .set({ dueDate: today }).where(eq(schema.workItems.id, projectId)).run();
    const parent = task("Delegated deadline", { dueDate: today });
    const foreign = mixed ? task("Foreign container", { parentTaskId: parent.id }) : null;
    const reference = foreign
      ? task("Reference container", { parentTaskId: foreign.id, kind: "reference" }) : null;
    const child = task("Unplanned leaf", {
      parentTaskId: reference?.id ?? parent.id,
      ownerMemberId: shared ? null : driverId,
      ownerInheritanceMode: shared ? "none" : "explicit",
    });
    const week = await weekAgenda(driverId);
    const items = week.days.flatMap((day) => day.items);
    const parentRow = items.find((item) => item.role === "task" && item.id === parent.id);
    const projectRow = items.find((item) => item.role === "story" && item.id === projectId);
    expect(parentRow?.task?.delegatedDeadline).toBe(true);
    expect(projectRow?.project).toBeTruthy();
    expect(week.unplanned.filter((item) => item.role === "task" && item.id === child.id)).toHaveLength(1);
    const occurrences = [
      ...items.filter((item) => item.role === "task").flatMap((item) => taskIds(item.task)),
      ...week.unplanned.flatMap((item) => taskIds(item.task)),
      ...projectTaskIds(projectRow!.project!),
    ];
    expect(occurrences.filter((id) => id === child.id)).toHaveLength(1);
    const detail = await ctx.app.inject({ method: "GET", url: `/api/tasks/${parent.id}` });
    expect(detail.statusCode).toBe(200);
    expect(taskIds(detail.json())).toContain(child.id);

    const ordinary = buildWeekAgenda(Graph.load(ctx.handle.db, today, driverId), {
      start: monday, today, memberId: driverId, scope: "mine",
    });
    const ordinaryItems = ordinary.days.flatMap((day) => day.items);
    expect(ordinaryItems.filter((item) => item.role === "task" && item.id === parent.id)).toHaveLength(0);
    expect(ordinary.unplanned.filter((item) => item.id === child.id)).toHaveLength(1);
    const ordinaryProject = ordinaryItems.find((item) => item.role === "story" && item.id === projectId);
    expect(projectTaskIds(ordinaryProject!.project!)).toContain(child.id);
  });

  it("does not embed a separately placed deadline as a dated project's next action", async () => {
    ctx.handle.db.update(schema.workItems)
      .set({ dueDate: "2030-05-12" })
      .where(eq(schema.workItems.id, projectId)).run();
    const deadline = task("Delegated next action", { dueDate: "2030-05-12" });
    const week = await weekAgenda(driverId);
    const items = week.days.flatMap((day) => day.items);
    const project = items.find((item) => item.role === "story" && item.id === projectId);
    expect(project?.project).toBeTruthy();
    expect(projectTaskIds(project!.project!)).not.toContain(deadline.id);
    expect(items.filter((item) => item.role === "task" && item.id === deadline.id)).toHaveLength(1);
  });

  it("does not import another member's undated work through a delegated deadline parent", async () => {
    const parent = task("Delegated deadline parent", { dueDate: today });
    const undated = task("Other undated", { parentTaskId: parent.id });
    const planned = task("Other planned", { parentTaskId: parent.id, scheduledDate: today });
    const revisit = task("Other revisit", { parentTaskId: parent.id, revisitAt: "2030-05-09T12:00:00.000Z" });
    const own = task("Own child", { parentTaskId: parent.id, ownerMemberId: driverId });
    const deadline = task("Other due child", { parentTaskId: parent.id, dueDate: today });
    const week = await weekAgenda(driverId);
    const items = week.days.flatMap((day) => day.items);
    const parentRow = items.find((item) => item.role === "task" && item.id === parent.id);
    const childIds = parentRow!.task!.children.map((child) => child.id);
    expect(childIds).not.toContain(undated.id);
    expect(childIds).not.toContain(planned.id);
    expect(childIds).not.toContain(revisit.id);
    expect(childIds).not.toContain(own.id);
    expect(week.unplanned.filter((item) => item.id === own.id)).toHaveLength(1);
    expect(childIds).not.toContain(deadline.id);
    expect(items.filter((item) => item.role === "task" && item.id === deadline.id)).toHaveLength(1);

    const ownerWeek = await weekAgenda(assigneeId);
    const ownerParent = ownerWeek.days.flatMap((day) => day.items)
      .find((item) => item.role === "task" && item.id === parent.id);
    expect(ownerParent!.task!.children.map((child) => child.id)).toContain(undated.id);
  });

  it("promotes own and shared descendants through foreign and reference containers without importing foreign work", async () => {
    const parent = task("Delegated parent", { dueDate: today });
    const foreign = task("Foreign intermediate", { parentTaskId: parent.id });
    const reference = task("Reference", { parentTaskId: foreign.id, kind: "reference" });
    const own = task("Own descendant", { parentTaskId: reference.id, ownerMemberId: driverId });
    const shared = task("Shared descendant", {
      parentTaskId: reference.id, ownerMemberId: null, ownerInheritanceMode: "none",
    });
    const due = task("Due descendant", { parentTaskId: reference.id, dueDate: today });
    const week = await weekAgenda(driverId);
    const items = week.days.flatMap((day) => day.items);
    const parentRow = items.find((item) => item.role === "task" && item.id === parent.id);
    expect(taskIds(parentRow?.task)).toEqual(expect.arrayContaining([parent.id, shared.id]));
    expect(taskIds(parentRow?.task)).not.toContain(own.id);
    expect(week.unplanned.filter((item) => item.id === own.id)).toHaveLength(1);
    expect(week.unplanned.filter((item) => item.id === shared.id)).toHaveLength(0);
    for (const id of [foreign.id, reference.id, due.id]) {
      expect(taskIds(parentRow?.task)).not.toContain(id);
    }
    expect(items.filter((item) => item.role === "task" && item.id === due.id)).toHaveLength(1);

    const allWeek = await weekAgenda(driverId, "all");
    const allParent = allWeek.days.flatMap((day) => day.items).find((item) => item.id === parent.id && item.role === "task");
    expect(taskIds(allParent?.task)).toContain(foreign.id);
  });

  it("excludes dated additional and nested-project actions from Today project outlines", async () => {
    ctx.handle.db.update(schema.workItems)
      .set({ dueDate: today }).where(eq(schema.workItems.id, projectId)).run();
    task("Own baseline", { ownerMemberId: driverId });
    task("Shared baseline", { ownerMemberId: null, ownerInheritanceMode: "none" });
    const own = task("Own additional", {
      ownerMemberId: driverId, dueDate: today, additionalNextAction: true,
    });
    const shared = task("Shared additional", {
      ownerMemberId: null, ownerInheritanceMode: "none", dueDate: today, additionalNextAction: true,
    });
    const nested = insertTestProject(ctx.handle.db, {
      title: "Nested", status: "active", ownerMemberId: driverId, parentId: projectId,
    });
    const nestedTask = task("Nested due", {
      projectId: nested.id, ownerMemberId: driverId, dueDate: today,
    });
    const computed = Graph.load(ctx.handle.db, today, driverId).projectWithComputed(projectId)!;
    expect((computed.additionalNextActions ?? []).map((item) => item.id))
      .toEqual(expect.arrayContaining([own.id, shared.id]));
    expect(computed.childStories.find((child) => child.id === nested.id)?.nextAction?.id)
      .toBe(nestedTask.id);
    const agenda = await todayAgenda(driverId);
    const entry = agenda.projects.find((item: { project: Project }) => item.project.id === projectId);
    expect(entry).toBeTruthy();
    const embedded = projectTaskIds(entry.project);
    for (const id of [own.id, shared.id, nestedTask.id]) {
      expect(embedded).not.toContain(id);
      expect(agenda.dueToday.filter((item: Task) => item.id === id)).toHaveLength(1);
    }
    expect(entry.nextAction).toBeTruthy();
    expect(entry.nextActionContextAvailability).toBeTruthy();
    expect(entry.additionalNextActions.map((item: Task) => item.id))
      .toEqual(expect.arrayContaining([own.id, shared.id]));
  });

  it("does not embed a separately placed child inside an unplanned task", async () => {
    const parent = insertTestTask(ctx.handle.db, {
      title: "Unplanned parent", ownerMemberId: driverId, ownerInheritanceMode: "explicit",
    });
    const child = insertTestTask(ctx.handle.db, {
      title: "Dated child", parentTaskId: parent.id, dueDate: today,
      ownerMemberId: driverId, ownerInheritanceMode: "explicit",
    });
    const week = await weekAgenda(driverId);
    const parentRow = week.unplanned.find((item) => item.id === parent.id);
    expect(parentRow).toBeTruthy();
    expect(taskIds(parentRow?.task)).not.toContain(child.id);
    expect(week.days.flatMap((day) => day.items).filter((item) => item.role === "task" && item.id === child.id))
      .toHaveLength(1);
  });

  it("excludes a separately placed deferred next action without altering the project detail", async () => {
    ctx.handle.db.update(schema.workItems)
      .set({ dueDate: today }).where(eq(schema.workItems.id, projectId)).run();
    const deferred = task("Deferred deadline", {
      ownerMemberId: driverId, dueDate: today, revisitAt: "2999-01-01T18:00:00.000Z",
    });
    const detail = await ctx.app.inject({ method: "GET", url: `/api/projects/${projectId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().deferredNextAction.id).toBe(deferred.id);
    const week = await weekAgenda(driverId);
    const items = week.days.flatMap((day) => day.items);
    const project = items.find((item) => item.role === "story" && item.id === projectId);
    expect(project?.project).toBeTruthy();
    expect(projectTaskIds(project!.project!)).not.toContain(deferred.id);
    expect(items.filter((item) => item.role === "task" && item.id === deferred.id)).toHaveLength(1);
  });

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
