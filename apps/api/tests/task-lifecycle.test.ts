import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import * as schema from "../src/db/schema.js";
import { cancelTask, completeTask } from "../src/domain/taskWorkflow.js";
import { closeTestContext, createTestContext, insertTestProject, insertTestTask, type TestContext } from "./helpers.js";

describe("task CRUD and lifecycle (complete/reopen/cancel)", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
  });

  afterEach(async () => {
    await closeTestContext(ctx);
  });

  async function createTask(payload: Record<string, unknown>) {
    const res = await ctx.app.inject({ method: "POST", url: "/api/tasks", payload });
    return res.json();
  }

  it.each([
    ["complete", "leave_open", "active"],
    ["complete", "complete_children", "done"],
    ["complete", "cancel_children", "cancelled"],
    ["cancel", "leave_open", "active"],
    ["cancel", "complete_children", "done"],
    ["cancel", "cancel_children", "cancelled"],
  ] as const)(
    "does not expose or cascade to hidden legacy descendants on %s with %s",
    async (command, descendantsPolicy, visibleStatus) => {
      const owner = ctx.handle.db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get();
      const other = ctx.handle.db.insert(schema.members).values({ name: "Other", color: "#654321" }).returning().get();
      const parent = insertTestTask(ctx.handle.db, { title: "Work parent", taskKind: "action", scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit" });
      const visible = insertTestTask(ctx.handle.db, { title: "Visible child", taskKind: "action", parentTaskId: parent.id, scope: "work", ownerInheritanceMode: "inherit" });
      const hidden = insertTestTask(ctx.handle.db, { title: "Hidden child", taskKind: "action", parentTaskId: parent.id, scope: "work", ownerMemberId: other.id, ownerInheritanceMode: "explicit" });
      const hiddenGrandchild = insertTestTask(ctx.handle.db, { title: "Hidden grandchild", taskKind: "action", parentTaskId: hidden.id, scope: "work", ownerInheritanceMode: "inherit" });
      const detached = insertTestTask(ctx.handle.db, { title: "Visible outside outline", parentTaskId: hidden.id, scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit" });
      const headers = { [ACTIVITY_ACTOR_HEADER]: String(owner.id) };
      const rows = () => ctx.handle.db.select().from(schema.workItems).all();
      const before = rows();
      const noPolicy = await ctx.app.inject({ method: "POST", url: `/api/tasks/${parent.id}/${command}`, headers, payload: { expectedRevision: parent.revision } });
      expect(noPolicy.statusCode).toBe(409);
      expect(noPolicy.json().error).toMatchObject({ code: "descendants_policy_required", details: { openChildrenCount: 1 } });
      expect(JSON.stringify(noPolicy.json())).not.toContain("Hidden");
      expect(rows()).toEqual(before);
      const response = await ctx.app.inject({
        method: "POST", url: `/api/tasks/${parent.id}/${command}`, headers,
        payload: { expectedRevision: parent.revision, descendantsPolicy },
      });
      expect(response.statusCode, response.body).toBe(200);
      const after = rows();
      expect(after.find((item) => item.id === visible.id)?.status).toBe(visibleStatus);
      for (const id of [hidden.id, hiddenGrandchild.id, detached.id]) {
        expect(after.find((item) => item.id === id)).toEqual(before.find((item) => item.id === id));
      }
    },
  );

  it("rolls back selected criteria before a visible descendant decision without disclosing private descendants", async () => {
    const owner = ctx.handle.db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get();
    const other = ctx.handle.db.insert(schema.members).values({ name: "Other", color: "#654321" }).returning().get();
    const parent = insertTestTask(ctx.handle.db, { title: "Shared", taskKind: "action" });
    const visible = insertTestTask(ctx.handle.db, { title: "Shared child", taskKind: "action", parentTaskId: parent.id });
    const hidden = insertTestTask(ctx.handle.db, { title: "Private child", taskKind: "action", parentTaskId: parent.id, privacyOwnerMemberId: other.id, repeatAfterDays: 2 });
    const criterion = ctx.handle.db.insert(schema.workItemAcceptanceCriteria).values({ workItemId: parent.id, text: "Check" }).returning().get();
    const headers = { [ACTIVITY_ACTOR_HEADER]: String(owner.id) };
    const before = {
      items: ctx.handle.db.select().from(schema.workItems).all(),
      criteria: ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all(),
      activity: ctx.handle.db.select().from(schema.activityEvents).all(),
      notifications: ctx.handle.db.select().from(schema.notificationEvents).all(),
    };
    const prompt = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${parent.id}/complete`, headers,
      payload: { expectedRevision: parent.revision, criteriaToCheck: [criterion.id] },
    });
    expect(prompt.statusCode).toBe(409);
    expect(prompt.json().error).toMatchObject({ code: "descendants_policy_required", details: { openChildrenCount: 1 } });
    expect(ctx.handle.db.select().from(schema.workItems).all()).toEqual(before.items);
    expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()).toEqual(before.criteria);
    expect(ctx.handle.db.select().from(schema.activityEvents).all()).toEqual(before.activity);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual(before.notifications);
    const result = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${parent.id}/complete`, headers,
      payload: { expectedRevision: parent.revision, criteriaToCheck: [criterion.id], descendantsPolicy: "complete_children" },
    });
    expect(result.statusCode, result.body).toBe(200);
    const after = ctx.handle.db.select().from(schema.workItems).all();
    expect(after.find((item) => item.id === visible.id)?.status).toBe("done");
    expect(after.find((item) => item.id === hidden.id)).toEqual(before.items.find((item) => item.id === hidden.id));
    expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()[0]?.checked).toBe(true);
  });

  it.each(["complete", "cancel"] as const)(
    "keeps hidden descendants unchanged for an unknown viewer and direct scoped %s",
    async (command) => {
      const owner = ctx.handle.db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get();
      const parent = insertTestTask(ctx.handle.db, { title: "Shared", taskKind: "action" });
      const hidden = insertTestTask(ctx.handle.db, { title: "Private", taskKind: "action", parentTaskId: parent.id, privacyOwnerMemberId: owner.id });
      const before = ctx.handle.db.select().from(schema.workItems).all().find((item) => item.id === hidden.id);
      expect(() => command === "complete"
        ? completeTask(ctx.handle.db, hidden.id, undefined, { viewerMemberId: null }, undefined, hidden.revision + 1)
        : cancelTask(ctx.handle.db, hidden.id, undefined, { viewerMemberId: null }, hidden.revision + 1),
      ).toThrowError(expect.objectContaining({ code: "task_not_found" }));
      if (command === "complete") {
        completeTask(ctx.handle.db, parent.id, "cancel_children", { viewerMemberId: null }, undefined, parent.revision);
      } else {
        cancelTask(ctx.handle.db, parent.id, "cancel_children", { viewerMemberId: null }, parent.revision);
      }
      expect(ctx.handle.db.select().from(schema.workItems).all().find((item) => item.id === hidden.id)).toEqual(before);
    },
  );

  it.each(["work", "private"] as const)("only exposes newly executable %s descendant IDs to viewers who can see them", async (visibility) => {
    const owner = ctx.handle.db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get();
    const other = ctx.handle.db.insert(schema.members).values({ name: "Other", color: "#654321" }).returning().get();
    const parent = insertTestTask(ctx.handle.db, { title: "Shared", taskKind: "action" });
    const hidden = insertTestTask(ctx.handle.db, {
      title: "Private work", taskKind: "action", parentTaskId: parent.id,
      ...(visibility === "work"
        ? { scope: "work" as const, ownerMemberId: other.id, ownerInheritanceMode: "explicit" as const }
        : { privacyOwnerMemberId: other.id }),
    });
    ctx.handle.db.insert(schema.taskDependencies).values({ taskId: hidden.id, dependsOnTaskId: parent.id }).run();
    const completed = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${parent.id}/complete`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(owner.id) },
      payload: { expectedRevision: parent.revision },
    });
    expect(completed.statusCode, completed.body).toBe(200);
    for (const [memberId, expected] of [[owner.id, []], [other.id, [hidden.id]], [null, []]] as const) {
      const activity = await ctx.app.inject({ method: "GET", url: memberId === null ? "/api/activity" : `/api/activity?memberId=${memberId}` });
      expect(activity.statusCode).toBe(200);
      const event = activity.json().items.find((item: { entity: { taskId: number } }) => item.entity.taskId === parent.id);
      expect(event.metadata.newlyExecutableTaskIds ?? []).toEqual(expected);
    }
  });

  it.each(["complete", "cancel"] as const)(
    "keeps the visible project guard without exposing a hidden legacy project on %s",
    async (command) => {
      const owner = ctx.handle.db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get();
      const other = ctx.handle.db.insert(schema.members).values({ name: "Other", color: "#654321" }).returning().get();
      const parent = insertTestTask(ctx.handle.db, { title: "Work parent", taskKind: "action", scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit" });
      const hidden = insertTestProject(ctx.handle.db, { title: "Hidden project", parentId: parent.id, scope: "work", ownerMemberId: other.id });
      const headers = { [ACTIVITY_ACTOR_HEADER]: String(owner.id) };
      const response = await ctx.app.inject({ method: "POST", url: `/api/tasks/${parent.id}/${command}`, headers, payload: { expectedRevision: parent.revision } });
      expect(response.statusCode, response.body).toBe(200);
      expect(ctx.handle.db.select().from(schema.workItems).all().find((item) => item.id === hidden.id)).toEqual(hidden);

      const second = insertTestTask(ctx.handle.db, { title: "Another parent", taskKind: "action", scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit" });
      insertTestProject(ctx.handle.db, { title: "Visible project", parentId: second.id, scope: "work", ownerMemberId: owner.id });
      const guarded = await ctx.app.inject({ method: "POST", url: `/api/tasks/${second.id}/${command}`, headers, payload: { expectedRevision: second.revision } });
      expect(guarded.statusCode).toBe(409);
      expect(guarded.json().error.details.reason).toBe("project_descendants");
    },
  );

  it("checks a material parent project precondition atomically without changing ordinary child creation", async () => {
    const project = (await ctx.app.inject({ method: "POST", url: "/api/projects", payload: { title: "Original" } })).json();
    const other = (await ctx.app.inject({ method: "POST", url: "/api/projects", payload: { title: "Other" } })).json();
    for (const projectId of [null, other.id]) {
      const parent = await createTask({ title: "Moved", kind: "reference", projectId: project.id });
      const moved = await ctx.app.inject({
        method: "POST", url: `/api/tasks/${parent.id}/move`,
        payload: { projectId, parentTaskId: null, expectedRevision: parent.revision },
      });
      expect(moved.statusCode).toBe(200);
      expect(moved.json().projectId).toBe(projectId);
      const before = ctx.handle.sqlite.prepare("SELECT COUNT(*) AS count FROM work_items").get();
      const beforeActivity = ctx.handle.sqlite.prepare("SELECT COUNT(*) AS count FROM activity_events").get();
      const beforeNotifications = ctx.handle.sqlite.prepare("SELECT COUNT(*) AS count FROM notification_events").get();
      const response = await ctx.app.inject({
        method: "POST", url: "/api/tasks",
        payload: { title: "Must not file", kind: "reference", projectId: project.id, parentTaskId: parent.id, expectedParentProjectId: project.id },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("stale_write_conflict");
      expect(ctx.handle.sqlite.prepare("SELECT COUNT(*) AS count FROM work_items").get()).toEqual(before);
      expect(ctx.handle.sqlite.prepare("SELECT COUNT(*) AS count FROM activity_events").get()).toEqual(beforeActivity);
      expect(ctx.handle.sqlite.prepare("SELECT COUNT(*) AS count FROM notification_events").get()).toEqual(beforeNotifications);
    }
    const parent = await createTask({ title: "Matching", kind: "reference", projectId: project.id });
    const matching = await ctx.app.inject({
      method: "POST", url: "/api/tasks",
      payload: { title: "Filed", kind: "reference", projectId: project.id, parentTaskId: parent.id, expectedParentProjectId: project.id },
    });
    expect(matching.statusCode).toBe(201);
    expect(matching.json()).toMatchObject({ projectId: project.id, parentTaskId: parent.id });
    const action = await createTask({ title: "Not material", projectId: project.id });
    const converted = await ctx.app.inject({
      method: "POST", url: "/api/tasks",
      payload: { title: "Must not file", kind: "reference", projectId: project.id, parentTaskId: action.id, expectedParentProjectId: project.id },
    });
    expect(converted.statusCode).toBe(409);
    expect(converted.json().error.code).toBe("stale_write_conflict");
    const standalone = await createTask({ title: "Standalone", kind: "reference" });
    const ordinary = await ctx.app.inject({
      method: "POST", url: "/api/tasks",
      payload: { title: "Ordinary child", kind: "reference", parentTaskId: standalone.id },
    });
    expect(ordinary.statusCode).toBe(201);
    expect(ordinary.json()).toMatchObject({ projectId: null, parentTaskId: standalone.id });
  });

  it("clears an ordinary scheduled date when only a revisit is supplied", async () => {
    const created = await createTask({
      title: "Geplante Aufgabe",
      status: "actionable",
      scheduledDate: "2026-10-01",
    });

    const response = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${created.id}`,
      payload: {
        expectedRevision: created.revision,
        revisitAt: "2026-10-02T09:00:00.000Z",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      scheduledDate: null,
      revisitAt: "2026-10-02T09:00:00.000Z",
    });
  });

  it("creates global captures with the explicit captured status", async () => {
    const created = await createTask({ title: "Neue Aufgabe", notes: "Notiz" });
    expect(created.status).toBe("captured");
    expect(created.needsClarification).toBe(true);

    const updateRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${created.id}`,
      payload: { title: "Geänderte Aufgabe", status: "actionable" },
    });
    expect(updateRes.json().title).toBe("Geänderte Aufgabe");
    expect(updateRes.json().status).toBe("actionable");
    expect(updateRes.json().needsClarification).toBe(false);

    const deleteRes = await ctx.app.inject({
      method: "DELETE",
      url: `/api/tasks/${created.id}`,
    });
    expect(deleteRes.statusCode).toBe(204);

    const getRes = await ctx.app.inject({ method: "GET", url: `/api/tasks/${created.id}` });
    expect(getRes.statusCode).toBe(404);
  });

  it("preserves lifecycle when planning new and existing work", async () => {
    const dated = await createTask({ title: "Dated capture", scheduledDate: "2026-12-01" });
    expect(dated.status).toBe("captured");
    expect(dated.scheduledDate).toBe("2026-12-01");

    const someday = await createTask({ title: "Someday work", status: "someday" });
    const planned = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${someday.id}`,
      payload: { expectedRevision: someday.revision, dueDate: "2026-11-15" },
    });
    expect(planned.statusCode).toBe(200);
    expect(planned.json()).toMatchObject({ status: "someday", dueDate: "2026-11-15" });

    const revisit = await createTask({ title: "Reconsider later" });
    const deferred = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${revisit.id}`,
      payload: { expectedRevision: revisit.revision, revisitAt: "2026-11-15T09:00:00.000Z" },
    });
    expect(deferred.statusCode).toBe(200);
    expect(deferred.json()).toMatchObject({ status: "captured", scheduledDate: null });
  });

  it("honors explicit lifecycle changes while preserving planning", async () => {
    const combined = await createTask({ title: "Combined patch" });
    const combinedResponse = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${combined.id}`,
      payload: {
        expectedRevision: combined.revision,
        status: "someday",
        dueDate: "2026-12-01",
      },
    });
    expect(combinedResponse.statusCode).toBe(200);
    expect(combinedResponse.json()).toMatchObject({ status: "someday", dueDate: "2026-12-01" });

    const scheduled = await createTask({
      title: "Already planned",
      status: "actionable",
      scheduledDate: "2026-12-02",
    });
    const statusOnly = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${scheduled.id}`,
      payload: { expectedRevision: scheduled.revision, status: "captured" },
    });
    expect(statusOnly.statusCode).toBe(200);
    expect(statusOnly.json()).toMatchObject({ status: "captured", scheduledDate: "2026-12-02" });
  });

  it("requires an explicit reopen before adding an execution commitment to terminal work", async () => {
    const task = await createTask({ title: "Already done", status: "done" });
    const response = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}`,
      payload: { expectedRevision: task.revision, scheduledDate: "2026-11-15" },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({
      code: "task_reopen_required",
      details: { taskId: task.id, currentStatus: "done", requiredStatus: "actionable" },
    });
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json())
      .toMatchObject({ status: "done", scheduledDate: null });
  });

  it("preserves capture status while editing reminders", async () => {
    const reminder = { kind: "absolute", at: "2026-10-01T08:00:00.000Z" } as const;
    const created = await createTask({
      title: "Noch klären",
      status: "captured",
      needsClarification: true,
    });
    expect(created.status).toBe("captured");

    const edited = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${created.id}`,
      payload: {
        expectedRevision: created.revision,
        reminders: [reminder, { kind: "absolute", at: "2026-10-02T08:00:00.000Z" }],
      },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().status).toBe("captured");
    expect(edited.json().reminders).toHaveLength(2);

    const actionable = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${created.id}`,
      payload: { expectedRevision: edited.json().revision, status: "captured", reminders: [] },
    });
    expect(actionable.statusCode).toBe(200);
    expect(actionable.json().status).toBe("captured");
    expect(actionable.json().reminders).toHaveLength(0);
    const recaptured = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${created.id}`,
      payload: { expectedRevision: actionable.json().revision, status: "captured" },
    });
    expect(recaptured.statusCode).toBe(200);
    expect(recaptured.json().status).toBe("captured");
    expect(recaptured.json().reminders).toHaveLength(0);
  });

  it("keeps a revisit notification from turning reconsideration into an execution commitment", async () => {
    const created = await createTask({
      title: "Später erneut ansehen",
      status: "captured",
      revisitAt: "2026-12-01T09:00:00.000Z",
    });
    const updated = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${created.id}`,
      payload: {
        expectedRevision: created.revision,
        reminders: [{ kind: "absolute", at: "2026-12-01T09:00:00.000Z" }],
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      status: "captured",
      revisitAt: "2026-12-01T09:00:00.000Z",
      reminders: [{ kind: "absolute", at: "2026-12-01T09:00:00.000Z" }],
    });
  });

  it("defaults project and child tasks to clarified actionable tasks", async () => {
    const projectRes = await ctx.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { title: "Projekt" },
    });
    const projectTask = await createTask({
      projectId: projectRes.json().id,
      title: "Projektaufgabe",
    });
    expect(projectTask.status).toBe("actionable");
    expect(projectTask.needsClarification).toBe(false);

    const childRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${projectTask.id}/children`,
      payload: { title: "Kindaufgabe" },
    });
    expect(childRes.json().status).toBe("actionable");
    expect(childRes.json().needsClarification).toBe(false);
  });

  it("creates a successor at the same outline level with an atomic dependency", async () => {
    const projectRes = await ctx.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { title: "Steuerunterlagen" },
    });
    const root = await createTask({
      projectId: projectRes.json().id,
      title: "Rechnungen sammeln",
    });
    const childRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${root.id}/children`,
      payload: { title: "Handwerkerrechnung suchen" },
    });
    const child = childRes.json();
    await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${root.id}/children`,
      payload: { title: "Späterer bestehender Schritt" },
    });

    const successorRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${child.id}/successors`,
      payload: { title: "Rechnung archivieren" },
    });

    expect(successorRes.statusCode).toBe(201);
    expect(successorRes.json()).toMatchObject({
      title: "Rechnung archivieren",
      projectId: projectRes.json().id,
      parentTaskId: root.id,
      position: 1,
      status: "actionable",
      needsClarification: false,
      dependencies: [
        expect.objectContaining({ dependsOnTaskId: child.id }),
      ],
    });

    const projectDetail = await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${projectRes.json().id}`,
    });
    expect(projectDetail.json().tasks[0].children.map((task: {
      title: string;
      parentTaskId: number;
      position: number;
    }) => ({ title: task.title, parentTaskId: task.parentTaskId, position: task.position }))).toEqual([
      { title: "Handwerkerrechnung suchen", parentTaskId: root.id, position: 0 },
      { title: "Rechnung archivieren", parentTaskId: root.id, position: 1 },
      { title: "Späterer bestehender Schritt", parentTaskId: root.id, position: 2 },
    ]);

    await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${child.id}/complete`,
      payload: {},
    });
    const unlockedRes = await ctx.app.inject({
      method: "GET",
      url: `/api/tasks/${successorRes.json().id}`,
    });
    expect(unlockedRes.json().blocked).toBe(false);
  });

  it("revision-checks prerequisite edits and rejects a stale second edit", async () => {
    const target = await createTask({ title: "Prepare documents", status: "actionable" });
    const first = await createTask({ title: "Request the records", status: "actionable" });
    const second = await createTask({ title: "Confirm the date", status: "actionable" });
    const added = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${target.id}/dependencies`,
      payload: { dependsOnTaskId: first.id, expectedRevision: target.revision },
    });
    expect(added.statusCode).toBe(201);
    expect(added.json().dependencies.map((dependency: { dependsOnTaskId: number }) => dependency.dependsOnTaskId)).toEqual([first.id]);

    const stale = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${target.id}/dependencies`,
      payload: { dependsOnTaskId: second.id, expectedRevision: target.revision },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("stale_write_conflict");
    const current = await ctx.app.inject({ method: "GET", url: `/api/tasks/${target.id}` });
    expect(current.json().dependencies.map((dependency: { dependsOnTaskId: number }) => dependency.dependsOnTaskId)).toEqual([first.id]);

    const removed = await ctx.app.inject({
      method: "DELETE",
      url: `/api/tasks/${target.id}/dependencies/${first.id}`,
      payload: { expectedRevision: added.json().revision },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().dependencies).toEqual([]);
  });

  it("defaults projectless successors to actionable", async () => {
    const predecessor = await createTask({
      title: "Globaler Vorgänger",
      status: "actionable",
    });
    const successorRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${predecessor.id}/successors`,
      payload: { title: "Globaler Nachfolger" },
    });

    expect(successorRes.statusCode).toBe(201);
    expect(successorRes.json()).toMatchObject({
      status: "actionable",
      needsClarification: false,
    });
  });

  it("honors explicit clarification input over creation defaults", async () => {
    const clarifiedCapture = await createTask({
      title: "Schon geklärt",
      needsClarification: false,
    });
    expect(clarifiedCapture.needsClarification).toBe(false);

    const projectRes = await ctx.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { title: "Sammelprojekt" },
    });
    const projectCapture = await createTask({
      projectId: projectRes.json().id,
      title: "Noch zu klären",
      needsClarification: true,
    });
    expect(projectCapture.needsClarification).toBe(true);
  });

  it("keeps clarification requests independent from an actionable task's lifecycle", async () => {
    const actionable = await createTask({ title: "Machbar", status: "actionable" });
    const actionableRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${actionable.id}`,
      payload: { needsClarification: false },
    });
    expect(actionableRes.json().status).toBe("actionable");

    const captured = await createTask({ title: "Erfasst" });
    const clarifiedRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${captured.id}`,
      payload: { needsClarification: false },
    });
    expect(clarifiedRes.json()).toMatchObject({
      status: "actionable",
      needsClarification: false,
    });

    const recapturedRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${actionable.id}`,
      payload: { needsClarification: true },
    });
    expect(recapturedRes.json()).toMatchObject({
      status: "actionable",
      needsClarification: true,
    });
  });

  it.each(["actionable", "someday", "done", "cancelled"])(
    "clears capture when deliberately transitioning to %s",
    async (status) => {
      const task = await createTask({ title: `Status ${status}` });
      const res = await ctx.app.inject({
        method: "PATCH",
        url: `/api/tasks/${task.id}`,
        payload: { status },
      });
      expect(res.json().status).toBe(status);
      expect(res.json().needsClarification).toBe(false);
    },
  );

  it("keeps terminal timestamps coherent for atomic status patches", async () => {
    const task = await createTask({ title: "Statuswechsel", status: "actionable" });

    const doneRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}`,
      payload: { status: "done" },
    });

    expect(doneRes.json().completedAt).not.toBeNull();
    expect(doneRes.json().cancelledAt).toBeNull();

    const cancelledRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}`,
      payload: { status: "cancelled" },
    });
    expect(cancelledRes.json().completedAt).toBeNull();
    expect(cancelledRes.json().cancelledAt).not.toBeNull();

    const waitingRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}`,
      payload: { status: "actionable" },
    });
    expect(waitingRes.json().completedAt).toBeNull();
    expect(waitingRes.json().cancelledAt).toBeNull();
  });

  it.each([
    { via: "patch", status: "done" },
    { via: "command", status: "done" },
    { via: "patch", status: "cancelled" },
    { via: "command", status: "cancelled" },
  ] as const)(
    "preserves an existing clarification deferral consistently for $via $status transitions",
    async ({ via, status }) => {
      const task = await createTask({
        title: `Deferred ${status} via ${via}`,
        status: "actionable",
        needsClarification: true,
      });
      const deferred = await ctx.app.inject({
        method: "POST",
        url: `/api/tasks/${task.id}/clarification-revisit`,
        payload: {
          clarificationRevisitDate: "2999-01-01",
          expectedRevision: task.revision,
        },
      });
      expect(deferred.statusCode).toBe(200);

      const result = via === "patch"
        ? await ctx.app.inject({
            method: "PATCH",
            url: `/api/tasks/${task.id}`,
            payload: { status, expectedRevision: deferred.json().revision },
          })
        : await ctx.app.inject({
            method: "POST",
            url: `/api/tasks/${task.id}/${status === "done" ? "complete" : "cancel"}`,
            payload: { expectedRevision: deferred.json().revision },
          });

      expect(result.statusCode, JSON.stringify(result.json())).toBe(200);
      expect(result.json()).toMatchObject({
        status,
        needsClarification: true,
        clarificationRevisitDate: "2999-01-01",
      });
    },
  );

  it("provides an explicit atomic endpoint for direct status transitions", async () => {
    const task = await createTask({ title: "Direkter Status", status: "done" });
    const transitionRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/status`,
      payload: { status: "actionable" },
    });

    expect(transitionRes.statusCode).toBe(200);
    expect(transitionRes.json()).toMatchObject({
      status: "actionable",
      completedAt: null,
      cancelledAt: null,
      needsClarification: false,
    });
  });

  it("refiles a captured inbox item into a project atomically, clearing capture", async () => {
    const task = await createTask({ title: "Ungeklärte Aufgabe" });
    const metadataRes = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}`,
      payload: { notes: "Zusätzliche Notiz" },
    });
    expect(metadataRes.json().needsClarification).toBe(true);

    const projectRes = await ctx.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { title: "Neues Projekt" },
    });
    const moveRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/move`,
      payload: {
        projectId: projectRes.json().id,
        expectedRevision: metadataRes.json().revision,
      },
    });
    expect(moveRes.statusCode).toBe(200);
    expect(moveRes.json()).toMatchObject({
      status: "actionable",
      needsClarification: false,
      projectId: projectRes.json().id,
    });
  });

  it("rejects an empty title", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { title: "" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("requires an explicit descendants policy before completing a task with open children", async () => {
    const parent = await createTask({ title: "Elternaufgabe", status: "actionable" });
    await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/children`,
      payload: { title: "Offenes Kind", status: "actionable" },
    });

    const withoutPolicy = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/complete`,
    });
    expect(withoutPolicy.statusCode).toBe(409);
    expect(withoutPolicy.json().error.details.options).toEqual([
      "leave_open",
      "complete_children",
      "cancel_children",
    ]);

    // Still not completed after the rejected attempt.
    const stillOpen = await ctx.app.inject({ method: "GET", url: `/api/tasks/${parent.id}` });
    expect(stillOpen.json().status).toBe("actionable");
  });

  it("checks retained task criteria atomically with completion", async () => {
    const task = await createTask({ title: "Criteria completion", status: "actionable" });
    const criterion = await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/criteria`, payload: { text: "Result geprüft" } });
    const incomplete = await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/complete`, payload: { expectedRevision: criterion.json().revision } });
    expect(incomplete.statusCode).toBe(409);
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json()).toMatchObject({ status: "actionable", acceptanceCriteria: [{ checked: false }] });

    const completed = await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/complete`, payload: { expectedRevision: criterion.json().revision, criteriaToCheck: [criterion.json().acceptanceCriteria[0].id] } });
    expect(completed.statusCode).toBe(200);
    expect(completed.json()).toMatchObject({ status: "done", acceptanceCriteria: [{ checked: true }] });
  });

  it("commits task criteria and the selected open-descendant policy together", async () => {
    const parent = await createTask({ title: "Konvertierte Aufgabe", status: "actionable" });
    const childResponse = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${parent.id}/children`, payload: { title: "Offene Teilaufgabe", status: "actionable" },
    });
    const child = childResponse.json();
    const criterionResponse = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${parent.id}/criteria`, payload: { text: "Ergebnis ist abgenommen" },
    });
    const criterion = criterionResponse.json().acceptanceCriteria[0];
    const current = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${parent.id}` })).json();

    const missingPolicy = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${parent.id}/complete`,
      payload: { expectedRevision: current.revision, criteriaToCheck: [criterion.id] },
    });
    expect(missingPolicy.statusCode).toBe(409);
    expect(missingPolicy.json().error.code).toBe("descendants_policy_required");
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${parent.id}` })).json()).toMatchObject({
      status: "actionable",
      acceptanceCriteria: [{ checked: false }],
    });
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}` })).json().status).toBe("actionable");

    const completed = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${parent.id}/complete`,
      payload: {
        expectedRevision: current.revision,
        criteriaToCheck: [criterion.id],
        descendantsPolicy: "complete_children",
      },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json()).toMatchObject({ status: "done", acceptanceCriteria: [{ checked: true }] });
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}` })).json().status).toBe("done");
  });

  it("leaves children untouched when completing with leave_open", async () => {
    const parent = await createTask({ title: "Elternaufgabe 2", status: "actionable" });
    const childRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/children`,
      payload: { title: "Kind bleibt offen", status: "actionable" },
    });
    const child = childRes.json();

    const completeRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/complete`,
      payload: { descendantsPolicy: "leave_open" },
    });
    expect(completeRes.json().status).toBe("done");
    expect(completeRes.json().needsClarification).toBe(false);

    const childReloaded = await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}` });
    expect(childReloaded.json().status).toBe("actionable");
  });

  it("cascades completion to children with complete_children", async () => {
    const parent = await createTask({ title: "Elternaufgabe 3", status: "actionable" });
    const childRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/children`,
      payload: { title: "Kind wird erledigt", status: "actionable" },
    });
    const child = childRes.json();

    await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/complete`,
      payload: { descendantsPolicy: "complete_children" },
    });

    const childReloaded = await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}` });
    expect(childReloaded.json().status).toBe("done");
    expect(childReloaded.json().completedAt).not.toBeNull();
  });

  it("cascades cancellation to children with cancel_children, otherwise requires a policy", async () => {
    const parent = await createTask({ title: "Elternaufgabe 4", status: "actionable" });
    const childRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/children`,
      payload: { title: "Kind", status: "actionable" },
    });
    const child = childRes.json();

    const rejected = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/cancel`,
    });
    expect(rejected.statusCode).toBe(409);

    await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/cancel`,
      payload: { descendantsPolicy: "cancel_children" },
    });

    const childReloaded = await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}` });
    expect(childReloaded.json().status).toBe("cancelled");
  });

  it.each([
    ["complete", "leave_open", "done", "actionable"],
    ["complete", "complete_children", "done", "done"],
    ["complete", "cancel_children", "done", "cancelled"],
    ["cancel", "leave_open", "cancelled", "actionable"],
    ["cancel", "complete_children", "cancelled", "done"],
    ["cancel", "cancel_children", "cancelled", "cancelled"],
  ] as const)(
    "%s applies the %s descendants policy atomically",
    async (action, descendantsPolicy, parentStatus, childStatus) => {
      const parent = await createTask({
        title: `${action}-${descendantsPolicy}`,
        status: "actionable",
      });
      const child = (
        await ctx.app.inject({
          method: "POST",
          url: `/api/tasks/${parent.id}/children`,
          payload: { title: "Kind", status: "actionable" },
        })
      ).json();
      const grandchild = (
        await ctx.app.inject({
          method: "POST",
          url: `/api/tasks/${child.id}/children`,
          payload: { title: "Enkel", status: "actionable" },
        })
      ).json();

      const response = await ctx.app.inject({
        method: "POST",
        url: `/api/tasks/${parent.id}/${action}`,
        payload: { descendantsPolicy, expectedRevision: parent.revision },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().status).toBe(parentStatus);
      for (const descendantId of [child.id, grandchild.id]) {
        const descendant = await ctx.app.inject({
          method: "GET",
          url: `/api/tasks/${descendantId}`,
        });
        expect(descendant.json().status).toBe(childStatus);
      }
    },
  );

  it("rolls back cancel-with-completion when a recurring descendant cannot be bulk-completed", async () => {
    const parent = await createTask({
      title: "Rollback parent",
      status: "actionable",
    });
    const ordinary = (
      await ctx.app.inject({
        method: "POST",
        url: `/api/tasks/${parent.id}/children`,
        payload: { title: "Ordinary child" },
      })
    ).json();
    const recurring = (
      await ctx.app.inject({
        method: "POST",
        url: `/api/tasks/${parent.id}/children`,
        payload: {
          title: "Recurring child",
          scheduledDate: "2026-09-01",
          repeatAfterDays: 7,
          allowedDeviationDays: 0,
        },
      })
    ).json();

    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/cancel`,
      payload: {
        descendantsPolicy: "complete_children",
        expectedRevision: parent.revision,
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe(
      "recurring_descendant_completion_required",
    );
    for (const task of [parent, ordinary, recurring]) {
      const current = await ctx.app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}`,
      });
      expect(current.json()).toMatchObject({
        status: "actionable",
        revision: task.revision,
      });
    }
  });

  it.each([
    ["complete", "actionable"],
    ["cancel", "actionable"],
    ["reopen", "done"],
    ["clarify", "captured"],
  ] as const)(
    "rejects a stale revision for task %s without changing status",
    async (action, initialStatus) => {
      const task = await createTask({
        title: `Stale ${action}`,
        status: initialStatus,
      });
      const updated = await ctx.app.inject({
        method: "PATCH",
        url: `/api/tasks/${task.id}`,
        payload: { notes: "Concurrent edit", expectedRevision: task.revision },
      });
      expect(updated.statusCode).toBe(200);

      const response = await ctx.app.inject({
        method: "POST",
        url: `/api/tasks/${task.id}/${action}`,
        payload: { expectedRevision: task.revision },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("stale_write_conflict");
      const current = await ctx.app.inject({
        method: "GET",
        url: `/api/tasks/${task.id}`,
      });
      expect(current.json()).toMatchObject({
        status: initialStatus,
        notes: "Concurrent edit",
        revision: updated.json().revision,
      });
    },
  );

  it("clarifies through the dedicated revision-safe command and returns the confirmed task", async () => {
    const task = await createTask({ title: "Clarify me" });
    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/clarify`,
      payload: { expectedRevision: task.revision },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: task.id,
      status: "actionable",
      needsClarification: false,
      revision: task.revision + 1,
    });
  });

  it("reopens a completed task back to actionable when it was already clarified", async () => {
    const task = await createTask({
      title: "Wird wiedereröffnet",
      status: "actionable",
    });
    await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/complete` });
    const reopenRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/reopen`,
    });
    expect(reopenRes.json().status).toBe("actionable");
    expect(reopenRes.json().needsClarification).toBe(false);
    expect(reopenRes.json().completedAt).toBeNull();
  });

  it("reopens a captured task while retaining its unresolved clarification request", async () => {
    const task = await createTask({ title: "Ganz neu" });
    await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/cancel` });
    const reopenRes = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/reopen`,
    });
    expect(reopenRes.json().status).toBe("actionable");
    expect(reopenRes.json().needsClarification).toBe(true);
    expect(reopenRes.json().cancelledAt).toBeNull();
  });

  it("creates a child task via the dedicated children endpoint", async () => {
    const parent = await createTask({
      title: "Elternaufgabe 5",
      status: "actionable",
    });
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${parent.id}/children`,
      payload: { title: "Kindaufgabe" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().parentTaskId).toBe(parent.id);
  });
});
