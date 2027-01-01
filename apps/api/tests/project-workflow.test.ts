import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import type { DbHandle } from "../src/db/client.js";
import { createTestDatabase, insertTestProject, insertTestTask } from "./database.js";
import * as schema from "../src/db/schema.js";
import { ChangeNotifier, type ChangeEvent } from "../src/changeNotifier.js";
import { createMember } from "../src/domain/members.js";
import { createProject as createProjectMutation, updateProject } from "../src/domain/storyCrud.js";
import {
  activateProject,
  archiveProject,
  completeProject,
  reopenProject,
  returnProjectToBacklog,
} from "../src/domain/storyWorkflow.js";
import { createTask, updateTask } from "../src/domain/taskCrud.js";
import { closeTestContext, createTestContext, type TestContext } from "./helpers.js";

function createProject(
  ...args: Parameters<typeof createProjectMutation>
): ReturnType<typeof createProjectMutation> {
  const [db, input, context] = args;
  const requestedActive = input.status === "active";
  const project = createProjectMutation(
    db,
    requestedActive ? { ...input, status: "backlog", ownerMemberId: null } : input,
    context,
  );
  if (!requestedActive) return project;
  db.update(schema.workItems)
    .set({ status: "active", ownerMemberId: input.ownerMemberId ?? null })
    .where(eq(schema.workItems.id, project.id))
    .run();
  return { ...project, status: "active" };
}

/**
 * Route-level (HTTP) coverage of the explicit project workflow: new
 * stories default to `backlog`, and every status change happens through
 * one of the five dedicated actions (activate / return-to-backlog /
 * complete / reopen / archive) rather than a generic `status` field on
 * `PATCH /api/projects/:id`.
 */
describe("project workflow (HTTP routes)", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
  });

  afterEach(async () => {
    if (vi.getMockedSystemTime()) vi.useRealTimers();
    await closeTestContext(ctx);
  });

  async function createMemberRoute(name: string) {
    const res = await ctx.app.inject({ method: "POST", url: "/api/members", payload: { name } });
    return res.json();
  }

  async function createProjectRoute(payload: Record<string, unknown> = {}) {
    const requestedActive = payload.status === "active";
    const requestedOwner = payload.ownerMemberId ?? null;
    const requestedArchived = payload.status === "archived";
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        title: "Testprojekt",
        ...payload,
        ...(requestedActive ? { status: "backlog", ownerMemberId: null } : {}),
        ...(!requestedActive && !requestedArchived && (payload.status === undefined || payload.status === "backlog") && payload.ownerMemberId != null
          ? { ownerMemberId: null }
          : {}),
      },
    });
    const project = res.json();
    if (requestedActive) {
      ctx.handle.sqlite
        .prepare("UPDATE work_items SET status = 'active', owner_member_id = ? WHERE id = ?")
        .run(requestedOwner, project.id);
      return (
        await ctx.app.inject({
          method: "GET",
          url: `/api/projects/${project.id}`,
        })
      ).json();
    }
    return project;
  }

  async function addProgressTask(projectId: number) {
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { projectId, title: "Next action", status: "actionable" },
    });
    expect(response.statusCode).toBe(201);
    return response.json();
  }

  it("defaults a newly created project to backlog with activate/archive as its only actions", async () => {
    const project = await createProjectRoute();
    expect(project.status).toBe("backlog");
    expect(project.availableActions.sort()).toEqual(["activate", "archive"]);
  });

  it("rejects owners on household backlog projects but retains work-project owners", async () => {
    const anna = await createMemberRoute("Anna");
    const household = await ctx.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { title: "Shared backlog", ownerMemberId: anna.id },
    });
    expect(household.statusCode).toBe(400);
    expect(household.json().error.code).toBe("project_backlog_owner_forbidden");

    const created = await createProjectRoute({ title: "Unassigned" });
    const assigned = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${created.id}`,
      payload: { ownerMemberId: anna.id },
    });
    expect(assigned.statusCode).toBe(409);
    expect(assigned.json().error.code).toBe("project_backlog_owner_forbidden");

    const privateBacklog = createProjectMutation(
      ctx.handle.db,
      { title: "Personal backlog", scope: "work", ownerMemberId: anna.id },
      { actorMemberId: anna.id, viewerMemberId: anna.id },
    );
    expect(privateBacklog).toMatchObject({ status: "backlog", scope: "work", ownerMemberId: anna.id });
  });

  it("cascades a project scope change atomically and clears only backlog project drivers", async () => {
    const anna = await createMemberRoute("Anna");
    const root = createProject(ctx.handle.db, {
      title: "Private root", scope: "work", status: "active", ownerMemberId: anna.id,
    }, { actorMemberId: anna.id, viewerMemberId: anna.id });
    const backlog = createProjectMutation(ctx.handle.db, {
      title: "Parked child", parentId: root.id, ownerMemberId: anna.id,
    }, { actorMemberId: anna.id, viewerMemberId: anna.id });
    const active = insertTestProject(ctx.handle.db, {
      title: "Active child", parentId: root.id, scope: "work", status: "active", ownerMemberId: anna.id,
    });
    const task = createTask(ctx.handle.db, {
      title: "Owned action", projectId: backlog.id, ownerMemberId: anna.id,
      ownerInheritanceMode: "explicit", status: "actionable",
    }, { actorMemberId: anna.id, viewerMemberId: anna.id });

    updateProject(ctx.handle.db, root.id, { scope: "household", expectedRevision: root.revision }, {
      actorMemberId: anna.id, viewerMemberId: anna.id,
    });

    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, backlog.id)).get())
      .toMatchObject({ scope: "household", ownerMemberId: null, revision: backlog.revision + 1 });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, active.id)).get())
      .toMatchObject({ scope: "household", ownerMemberId: anna.id, revision: active.revision + 1 });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get())
      .toMatchObject({ scope: "household", ownerMemberId: anna.id, revision: task.revision + 1 });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, root.id)).get())
      .toMatchObject({ scope: "household", ownerMemberId: anna.id });
  });

  it("clears an owned backlog root when its scope changes to household", async () => {
    const owner = await createMemberRoute("Owner");
    const root = createProjectMutation(ctx.handle.db, { title: "Private parked", scope: "work", ownerMemberId: owner.id });
    const updated = updateProject(ctx.handle.db, root.id, { scope: "household", expectedRevision: root.revision });
    expect(updated).toMatchObject({ scope: "household", status: "backlog", ownerMemberId: null });
  });

  it("preserves task owners when a root task scope cascades", async () => {
    const owner = await createMemberRoute("Owner");
    const root = createTask(ctx.handle.db, {
      title: "Private task", scope: "work", ownerMemberId: owner.id,
      ownerInheritanceMode: "explicit", status: "actionable",
    }, { actorMemberId: owner.id, viewerMemberId: owner.id });
    const child = createTask(ctx.handle.db, {
      title: "Private child", parentTaskId: root.id, ownerMemberId: owner.id,
      ownerInheritanceMode: "explicit", status: "actionable",
    }, { actorMemberId: owner.id, viewerMemberId: owner.id });

    updateTask(ctx.handle.db, root.id, { scope: "household", expectedRevision: root.revision }, {
      actorMemberId: owner.id, viewerMemberId: owner.id,
    });

    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, root.id)).get())
      .toMatchObject({ scope: "household", ownerMemberId: owner.id });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, child.id)).get())
      .toMatchObject({ scope: "household", ownerMemberId: owner.id });
  });

  it("creates dated work without activating its backlog project or ancestors", async () => {
    const member = await createMemberRoute("Mira");
    const parent = await createProjectRoute({ title: "Haus", ownerMemberId: member.id });
    const child = await createProjectRoute({
      title: "Küche",
      parentId: parent.id,
      ownerMemberId: member.id,
    });
    const taskResponse = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: {
        projectId: child.id,
        title: "Material ausmessen",
        status: "someday",
        scheduledDate: "2026-12-01",
      },
    });
    expect(taskResponse.statusCode).toBe(201);
    expect(taskResponse.json().status).toBe("someday");
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${child.id}` })).json().status).toBe("backlog");
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${parent.id}` })).json().status).toBe("backlog");
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${taskResponse.json().id}` })).json().scheduledDate)
      .toBe("2026-12-01");
    const today = (await ctx.app.inject({ method: "GET", url: "/api/agenda/today?scope=all&date=2026-10-11" })).json();
    expect(today.planned.map((task: { id: number }) => task.id)).not.toContain(taskResponse.json().id);
    expect(today.unscheduled.map((task: { id: number }) => task.id)).not.toContain(taskResponse.json().id);
  });

  it("persists a dated task without assigning a driver or activating the project", async () => {
    const project = await createProjectRoute({ title: "Steuer", ownerMemberId: null });
    const body = {
      projectId: project.id,
      title: "Unterlagen zusammenstellen",
      scheduledDate: "2026-12-01",
    };
    const retried = await ctx.app.inject({ method: "POST", url: "/api/tasks", payload: body });
    expect(retried.statusCode).toBe(201);
    expect(retried.json().status).toBe("actionable");
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json())
      .toMatchObject({ status: "backlog", ownerMemberId: null, revision: project.revision });
    expect(ctx.handle.sqlite.prepare("SELECT id FROM work_items WHERE role = 'task'").all()).toHaveLength(1);
  });

  it("enables recurrence without assigning a project driver or activating parked work", async () => {
    const project = await createProjectRoute({ title: "Heizung", ownerMemberId: null });
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { projectId: project.id, title: "Filter prüfen", status: "someday" },
    });
    expect(created.statusCode).toBe(201);
    const task = created.json();
    const commitment = {
      expectedRevision: task.revision,
      scheduledDate: "2026-12-01",
      repeatAfterDays: 14,
      allowedDeviationDays: 2,
    };

    const retried = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}`,
      payload: commitment,
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({
      status: "someday",
      scheduledDate: "2026-12-01",
      repeatAfterDays: 14,
      dueDate: "2026-12-03",
    });
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json()).toMatchObject({
      status: "backlog",
      ownerMemberId: null,
      revision: project.revision,
    });
  });

  it("persists a new project deadline and requires explicit activation with a progress path", async () => {
    const member = await createMemberRoute("Mira");
    const payload = {
      title: "Keller renovieren",
      dueDate: "2026-12-15",
    };
    const before = ctx.handle.sqlite
      .prepare("SELECT COUNT(*) AS count FROM work_items WHERE role = 'story'")
      .get() as { count: number };

    const created = await ctx.app.inject({ method: "POST", url: "/api/projects", payload });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ title: "Keller renovieren", status: "backlog", dueDate: "2026-12-15" });
    const activated = await ctx.app.inject({
      method: "POST", url: `/api/projects/${created.json().id}/activate`,
      payload: { expectedRevision: created.json().revision, ownerMemberId: member.id, nextActionTitle: "Maße aufnehmen" },
    });
    expect(activated.statusCode, activated.body).toBe(200);
    expect(activated.json().status).toBe("active");
    const project = (await ctx.app.inject({ method: "GET", url: `/api/projects/${created.json().id}` })).json();
    expect(project.tasks.map((task: { title: string }) => task.title)).toContain("Maße aufnehmen");
    expect(ctx.handle.sqlite
      .prepare("SELECT COUNT(*) AS count FROM work_items WHERE role = 'story'")
      .get()).toEqual({ count: before.count + 1 });
  });

  it("creates dated work after the containing project changes without activating it", async () => {
    const project = await createProjectRoute({ title: "Haus", ownerMemberId: null });
    const request = {
      projectId: project.id,
      title: "Fenster ausmessen",
      dueDate: "2026-12-01",
    };
    const changed = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: { expectedRevision: project.revision, notes: "Kontext geändert" },
    });
    expect(changed.statusCode).toBe(200);

    const accepted = await ctx.app.inject({ method: "POST", url: "/api/tasks", payload: request });
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json()).toMatchObject({ title: request.title, dueDate: request.dueDate });
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json())
      .toMatchObject({ status: "backlog", ownerMemberId: null, notes: "Kontext geändert", revision: changed.json().revision });
    expect(ctx.handle.sqlite.prepare("SELECT id FROM work_items WHERE role = 'task'").all()).toHaveLength(1);
  });

  it("does not activate a child project when its ancestor is explicitly activated", async () => {
    const member = await createMemberRoute("Mira");
    const parent = await createProjectRoute({ title: "Haus", ownerMemberId: member.id });
    const child = await createProjectRoute({ title: "Küche", parentId: parent.id, ownerMemberId: null });
    const request = {
      projectId: child.id,
      title: "Arbeitsfläche ausmessen",
      dueDate: "2026-12-01",
    };
    const activated = await ctx.app.inject({
      method: "POST", url: `/api/projects/${parent.id}/activate`,
      payload: { expectedRevision: parent.revision, ownerMemberId: member.id, nextActionTitle: "Haus planen" },
    });
    expect(activated.statusCode, activated.body).toBe(200);
    const accepted = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: request,
    });
    expect(accepted.statusCode).toBe(201);
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${parent.id}` })).json().status).toBe("active");
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${child.id}` })).json())
      .toMatchObject({ status: "backlog", revision: child.revision });
  });

  it("creates a user-authored progress path only on explicit project activation", async () => {
    const member = await createMemberRoute("Lena");
    const project = await createProjectRoute({ title: "Keller", ownerMemberId: member.id });
    const response = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: {
        expectedRevision: project.revision,
        dueDate: "2026-12-20",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "backlog", dueDate: "2026-12-20" });
    expect(ctx.handle.sqlite.prepare("SELECT title FROM work_items WHERE role = 'task'").all()).toEqual([]);
    const activation = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/activate`,
      payload: { expectedRevision: response.json().revision, ownerMemberId: member.id, nextActionTitle: "Kellerregal ausmessen" },
    });
    expect(activation.statusCode, activation.body).toBe(200);
    expect(activation.json()).toMatchObject({ status: "active", dueDate: "2026-12-20" });
    const tasks = ctx.handle.sqlite.prepare("SELECT title, status FROM work_items WHERE role = 'task'").all();
    expect(tasks).toEqual([{ title: "Kellerregal ausmessen", status: "active" }]);
  });

  it("rejects a stale project deadline edit and accepts the refreshed revision", async () => {
    const project = await createProjectRoute({ title: "Keller" });
    const edit = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: { expectedRevision: project.revision, notes: "Neue Information" },
    });
    expect(edit.statusCode).toBe(200);
    const staleRetry = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: {
        expectedRevision: project.revision,
        dueDate: "2026-12-20",
      },
    });
    expect(staleRetry.statusCode).toBe(409);
    expect(staleRetry.json().error.code).toBe("stale_write_conflict");
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json())
      .toMatchObject({ dueDate: null, notes: "Neue Information", status: "backlog", revision: edit.json().revision });

    const refreshed = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: {
        expectedRevision: edit.json().revision,
        dueDate: "2026-12-20",
      },
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json()).toMatchObject({ status: "backlog", dueDate: "2026-12-20" });
    const tasks = ctx.handle.sqlite.prepare("SELECT title FROM work_items WHERE role = 'task'").all();
    expect(tasks).toEqual([]);
  });

  it("allows explicit child activation after an ancestor edit without activating that ancestor", async () => {
    const member = await createMemberRoute("Lena");
    const parent = await createProjectRoute({ title: "Haus", ownerMemberId: member.id });
    const child = await createProjectRoute({ title: "Keller", parentId: parent.id, ownerMemberId: member.id });
    const parentEdit = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${parent.id}`,
      payload: { expectedRevision: parent.revision, notes: "Neue Information" },
    });
    expect(parentEdit.statusCode).toBe(200);
    const nextActionTitle = "Materialbedarf prüfen";
    const dated = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${child.id}`,
      payload: {
        expectedRevision: child.revision,
        dueDate: "2026-12-20",
      },
    });
    expect(dated.statusCode).toBe(200);
    expect(dated.json()).toMatchObject({ status: "backlog", dueDate: "2026-12-20" });
    expect(ctx.handle.sqlite.prepare("SELECT id FROM work_items WHERE role = 'task'").all()).toHaveLength(0);

    const accepted = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${child.id}/activate`,
      payload: {
        expectedRevision: dated.json().revision,
        ownerMemberId: member.id,
        nextActionTitle,
      },
    });
    expect(accepted.statusCode).toBe(200);
    expect(ctx.handle.sqlite.prepare("SELECT title FROM work_items WHERE role = 'task'").all())
      .toEqual([{ title: nextActionTitle }]);
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${parent.id}` })).json())
      .toMatchObject({ status: "backlog", revision: parentEdit.json().revision, notes: "Neue Information" });
    expect(accepted.json()).toMatchObject({ status: "active", dueDate: "2026-12-20" });
  });

  it("keeps a blocked task and project ancestors unchanged when dating it after an ancestor edit", async () => {
    const member = await createMemberRoute("Lena");
    const parent = await createProjectRoute({ title: "Haus", ownerMemberId: member.id });
    const child = await createProjectRoute({ title: "Keller", parentId: parent.id, ownerMemberId: member.id });
    const prerequisite = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { projectId: child.id, title: "Freigabe erhalten", status: "someday" },
    });
    expect(prerequisite.statusCode).toBe(201);
    const blocked = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { projectId: child.id, title: "Material bestellen", status: "actionable" },
    });
    expect(blocked.statusCode).toBe(201);
    const dependency = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${blocked.json().id}/dependencies`,
      payload: { dependsOnTaskId: prerequisite.json().id },
    });
    expect(dependency.statusCode).toBe(201);

    const request = {
      expectedRevision: dependency.json().revision,
      dueDate: "2026-12-20",
    };
    const parentEdit = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${parent.id}`,
      payload: { expectedRevision: parent.revision, notes: "Antwort steht noch aus" },
    });
    expect(parentEdit.statusCode).toBe(200);
    const accepted = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${blocked.json().id}`,
      payload: request,
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ dueDate: "2026-12-20" });
    expect(ctx.handle.sqlite.prepare("SELECT title FROM work_items WHERE role = 'task' ORDER BY id").all())
      .toEqual([
        { title: "Freigabe erhalten" },
        { title: "Material bestellen" },
      ]);
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${child.id}` })).json())
      .toMatchObject({ status: "backlog", revision: child.revision });
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${parent.id}` })).json())
      .toMatchObject({ status: "backlog", revision: parentEdit.json().revision });
  });

  it("keeps an already-dated backlog project parked when its deadline is changed", async () => {
    const project = await createProjectRoute({
      title: "Steuer",
    });
    // Simulate a dated backlog project left behind by the previous behavior.
    ctx.handle.sqlite.prepare("UPDATE work_items SET due_date = ? WHERE id = ?")
      .run("2026-12-01", project.id);
    await addProgressTask(project.id);

    const response = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: {
        expectedRevision: project.revision,
        dueDate: "2026-12-20",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "backlog", dueDate: "2026-12-20" });
  });

  it("stores a project deadline without treating it as an activation progress path", async () => {
    const member = await createMemberRoute("Jo");
    const project = await createProjectRoute({ title: "Keller", ownerMemberId: member.id });
    const response = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: { expectedRevision: project.revision, dueDate: "2026-12-20" },
    });
    expect(response.statusCode).toBe(200);
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json())
      .toMatchObject({ status: "backlog", dueDate: "2026-12-20" });
    const activation = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/activate`,
      payload: { expectedRevision: response.json().revision, ownerMemberId: member.id },
    });
    expect(activation.statusCode).toBe(409);
    expect(activation.json().error.code).toBe("project_activation_not_ready");
  });

  it("explicitly activates a dated project without resolving its healthy external wait", async () => {
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
    const member = await createMemberRoute("Kim");
    const project = await createProjectRoute({ title: "Versicherung", ownerMemberId: member.id });
    const task = (await ctx.app.inject({
      method: "POST", url: "/api/tasks", payload: { projectId: project.id, title: "Rückmeldung abwarten", status: "actionable" },
    })).json();
    const waiting = await ctx.app.inject({
      method: "PATCH", url: `/api/tasks/${task.id}`,
      payload: { expectedRevision: task.revision, externalWait: { waitingFor: "Versicherung" }, revisitAt: "2099-12-10T09:00:00.000Z" },
    });
    expect(waiting.statusCode).toBe(200);
    const currentProject = (await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json();
    const response = await ctx.app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`,
      payload: { expectedRevision: currentProject.revision, dueDate: "2099-12-20" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe("backlog");
    const activation = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/activate`,
      payload: { expectedRevision: response.json().revision, ownerMemberId: member.id },
    });
    expect(activation.statusCode, activation.body).toBe(200);
    expect(activation.json().status).toBe("active");
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json())
      .toMatchObject({ status: "actionable", externalWait: expect.objectContaining({ waitingFor: "Versicherung" }) });
  });

  it("rejects activation when the only external wait has expired", async () => {
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));
    const member = await createMemberRoute("Kim");
    const project = await createProjectRoute({ title: "Versicherung", ownerMemberId: member.id });
    const task = (await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: {
        projectId: project.id,
        title: "Rückmeldung abwarten",
        status: "actionable",
      },
    })).json();
    const waiting = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}`,
      payload: {
        expectedRevision: task.revision,
        externalWait: { waitingFor: "Versicherung" },
        revisitAt: "2026-12-10T09:00:00.000Z",
      },
    });
    expect(waiting.statusCode).toBe(200);
    const currentProject = (await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${project.id}`,
    })).json();
    const dated = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: {
        expectedRevision: currentProject.revision,
        dueDate: "2026-12-20",
      },
    });
    expect(dated.statusCode).toBe(200);

    const activation = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/activate`,
      payload: {
        expectedRevision: dated.json().revision,
        ownerMemberId: member.id,
      },
    });
    expect(activation.statusCode).toBe(409);
    expect(activation.json().error).toMatchObject({
      code: "project_activation_not_ready",
      details: {
        hasViableProgressPath: false,
        hasHealthyFutureWaiting: false,
      },
    });
    expect((await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${project.id}`,
    })).json()).toMatchObject({ status: "backlog" });
    expect((await ctx.app.inject({
      method: "GET",
      url: `/api/tasks/${task.id}`,
    })).json()).toMatchObject({
      status: "actionable",
      externalWait: expect.objectContaining({ waitingFor: "Versicherung" }),
    });
  });

  it("restores the real clock after activation date scenarios", () => {
    expect(vi.getMockedSystemTime()).toBeNull();
  });

  it("creates nested stories and exposes child stories plus breadcrumbs", async () => {
    const parent = await createProjectRoute({ title: "Haus verbessern" });
    const child = await createProjectRoute({
      title: "Gästezimmer renovieren",
      parentId: parent.id,
    });
    const grandchild = await createProjectRoute({
      title: "Wände vorbereiten",
      parentId: child.id,
    });

    const parentDetail = await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${parent.id}`,
    });
    expect(parentDetail.statusCode).toBe(200);
    expect(parentDetail.json().childStories).toEqual([
      expect.objectContaining({
        id: child.id,
        parentId: parent.id,
        title: "Gästezimmer renovieren",
      }),
    ]);

    const grandchildDetail = await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${grandchild.id}`,
    });
    expect(grandchildDetail.statusCode).toBe(200);
    expect(grandchildDetail.json()).toMatchObject({
      parentId: child.id,
      ancestors: [
        { id: parent.id, title: "Haus verbessern" },
        { id: child.id, title: "Gästezimmer renovieren" },
      ],
    });
  });

  it("rejects activation without a driver with a structured 400", async () => {
    const project = await createProjectRoute();
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/activate`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: "project_driver_required",
      details: { projectId: project.id },
    });
  });

  it("treats an explicitly cleared driver as missing and leaves the project unchanged", async () => {
    const anna = await createMemberRoute("Anna");
    const project = await createProjectRoute({ ownerMemberId: anna.id });
    const beforeRevision = project.revision;

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/activate`,
      payload: { ownerMemberId: null },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: "project_driver_required",
      details: { projectId: project.id },
    });

    const after = await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${project.id}`,
    });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toMatchObject({
      status: "backlog",
      ownerMemberId: null,
      revision: beforeRevision,
    });
  });

  it("activates a project by supplying a driver in the same call", async () => {
    const anna = await createMemberRoute("Anna");
    const project = await createProjectRoute();
    await addProgressTask(project.id);

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/activate`,
      payload: { ownerMemberId: anna.id },
    });
    expect(res.statusCode).toBe(200);
    const activated = res.json();
    expect(activated.status).toBe("active");
    expect(activated.ownerMemberId).toBe(anna.id);
    expect(activated.availableActions.sort()).toEqual(
      ["archive", "complete", "return_to_backlog"].sort(),
    );
  });

  it("drops inherited household task responsibility while parked and uses the newly selected driver on activation", async () => {
    const anna = await createMemberRoute("Anna");
    const ben = await createMemberRoute("Ben");
    const project = await createProjectRoute();
    const task = await addProgressTask(project.id);

    const activatedForAnna = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/activate`,
      payload: { ownerMemberId: anna.id },
    });
    expect(activatedForAnna.statusCode).toBe(200);
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json().effectiveOwnerId).toBe(anna.id);

    const returned = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/return-to-backlog`,
      payload: { expectedRevision: activatedForAnna.json().revision },
    });
    expect(returned.statusCode).toBe(200);
    expect(returned.json().ownerMemberId).toBeNull();
    const parkedTask = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(parkedTask.ownerInheritanceMode).toBe("inherit");
    expect(parkedTask.effectiveOwnerId).toBeNull();

    const activatedForBen = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/activate`,
      payload: { ownerMemberId: ben.id },
    });
    expect(activatedForBen.statusCode).toBe(200);
    const reassignedTask = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(reassignedTask.ownerInheritanceMode).toBe("inherit");
    expect(reassignedTask.effectiveOwnerId).toBe(ben.id);
  });

  it("requires a fresh driver when activating a household backlog project", async () => {
    const anna = await createMemberRoute("Anna");
    const project = await createProjectRoute({ ownerMemberId: anna.id });
    await addProgressTask(project.id);

    const missingDriver = await ctx.app.inject({ method: "POST", url: `/api/projects/${project.id}/activate` });
    expect(missingDriver.statusCode).toBe(400);
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/activate`,
      payload: { ownerMemberId: anna.id },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("active");
  });

  it("rejects activating a project that is already active", async () => {
    const anna = await createMemberRoute("Anna");
    const project = await createProjectRoute({ ownerMemberId: anna.id, status: "active" });

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/activate`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "project_transition_invalid",
      details: {
        projectId: project.id,
        currentStatus: "active",
        action: "activate",
      },
    });
  });

  it("rejects direct active creation and activation without a viable progress or waiting path", async () => {
      const anna = await createMemberRoute("Readiness owner");
      const direct = await ctx.app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          title: "Bypass",
          status: "active",
          ownerMemberId: anna.id,
        },
      });
      expect(direct.statusCode).toBe(409);
      expect(direct.json().error.code).toBe("project_activation_not_ready");

      const project = await createProjectRoute({ ownerMemberId: anna.id });
      const activation = await ctx.app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/activate`,
        payload: { ownerMemberId: anna.id },
      });
      expect(activation.statusCode).toBe(409);
      expect(activation.json().error).toMatchObject({
        code: "project_activation_not_ready",
        details: {
          projectId: project.id,
          hasViableProgressPath: false,
          hasHealthyFutureWaiting: false,
        },
      });
  });

  it("allows activation when the only credible path is a healthy future wait", async () => {
      const anna = await createMemberRoute("Waiting owner");
      const project = await createProjectRoute({ ownerMemberId: anna.id });
      const task = (
        await ctx.app.inject({
          method: "POST",
          url: "/api/tasks",
          payload: {
            projectId: project.id,
            title: "Wait for reply",
          },
        })
      ).json();
      await ctx.app.inject({
        method: "PUT",
        url: `/api/tasks/${task.id}/external-wait`,
        payload: {
          waitingFor: "Reply",
          revisitDate: "2099-01-01",
        },
      });

      const activation = await ctx.app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/activate`,
        payload: { ownerMemberId: anna.id },
      });
      expect(activation.statusCode).toBe(200);
      expect(activation.json().status).toBe("active");
  });

  it("clears a household project's driver when returning to backlog", async () => {
    const anna = await createMemberRoute("Anna");
    const project = await createProjectRoute({ ownerMemberId: anna.id, status: "active" });

    const backToBacklog = (
      await ctx.app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/return-to-backlog`,
      })
    ).json();
    expect(backToBacklog.status).toBe("backlog");
    expect(backToBacklog.ownerMemberId).toBeNull();

    const rejected = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: { ownerMemberId: anna.id },
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error.code).toBe("project_backlog_owner_forbidden");
  });

  it("retains a work project's owner when returning it to backlog", async () => {
    const anna = await createMemberRoute("Anna");
    const project = insertTestProject(ctx.handle.db, {
      title: "Private project",
      status: "active",
      scope: "work",
      ownerMemberId: anna.id,
    });
    const returned = returnProjectToBacklog(ctx.handle.db, project.id);
    expect(returned).toMatchObject({ status: "backlog", scope: "work", ownerMemberId: anna.id });
  });

  it("rejects clearing the driver of an active project", async () => {
    const anna = await createMemberRoute("Anna");
    const project = await createProjectRoute({ ownerMemberId: anna.id, status: "active" });

    const res = await ctx.app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}`,
      payload: { ownerMemberId: null },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "project_driver_locked",
      details: {
        projectId: project.id,
        currentStatus: "active",
        requiredStatus: "backlog",
      },
    });

    const unchanged = (
      await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })
    ).json();
    expect(unchanged.ownerMemberId).toBe(anna.id);
  });

  it("completes an active project manually, and reopens a completed one back to active", async () => {
    const anna = await createMemberRoute("Anna");
    const project = await createProjectRoute({ ownerMemberId: anna.id, status: "active" });
    const task = await addProgressTask(project.id);
    const current = (await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json();

    const completed = (
      await ctx.app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/complete`,
        payload: {
          expectedRevision: current.revision,
          expectedTaskRevisions: [{ taskId: task.id, revision: task.revision }],
          descendantResolutions: [{ taskId: task.id, action: "move_to_inbox", expectedRevision: task.revision }],
        },
      })
    ).json();
    expect(completed.status).toBe("completed");
    expect(completed.ownerMemberId).toBe(anna.id);
    expect(completed.availableActions.sort()).toEqual(["archive", "reopen"].sort());

    const reopened = (
      await ctx.app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/reopen`,
        payload: {
          expectedRevision: completed.revision,
          nextActionTitle: "Weiterführen",
        },
      })
    );
    expect(reopened.statusCode, JSON.stringify(reopened.json())).toBe(200);
    const reopenedProject = reopened.json();
    expect(reopenedProject.status).toBe("active");
    expect(reopenedProject.ownerMemberId).toBe(anna.id);
  });

  it("authorizes the project before disclosing stale revisions or legal lifecycle actions", async () => {
    const { db } = ctx.handle;
    const owner = await createMemberRoute("Owner");
    const project = insertTestProject(db, { title: "Work", ownerMemberId: owner.id, scope: "work" });
    const before = ctx.handle.sqlite.serialize();
    for (const context of [{ viewerMemberId: null }, { viewerMemberId: owner.id, viewerScope: "household" }] as const) {
      expect(() => completeProject(db, project.id, context, project.revision + 1)).toThrowError(
        expect.objectContaining({ code: "project_not_found" }),
      );
    }
    expect(ctx.handle.sqlite.serialize()).toEqual(before);
  });

  it("limits completion prompts, stale details and cancellation to connected visible tasks", async () => {
    const { db } = ctx.handle;
    const viewer = await createMemberRoute("Viewer");
    const other = await createMemberRoute("Other");
    const project = insertTestProject(db, { title: "Project", status: "active", ownerMemberId: viewer.id });
    const branch = insertTestTask(db, { title: "Visible", projectId: project.id });
    const hidden = insertTestTask(db, { title: "Private", projectId: project.id, privacyOwnerMemberId: other.id });
    const gap = insertTestTask(db, { title: "Other work", parentTaskId: branch.id, scope: "work", ownerMemberId: other.id, ownerInheritanceMode: "explicit" });
    const detached = insertTestTask(db, { title: "Disconnected", parentTaskId: gap.id });
    const complete = (input: Record<string, unknown>) => ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/complete`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(viewer.id) },
      payload: { expectedRevision: project.revision, ...input },
    });
    const snapshot = () => ({
      rows: db.select().from(schema.workItems).all(),
      events: db.select().from(schema.activityEvents).all(),
      notifications: db.select().from(schema.notificationEvents).all(),
    });
    const before = snapshot();
    const detail = await ctx.app.inject({
      method: "GET", url: `/api/projects/${project.id}`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(viewer.id) },
    });

    expect(detail.json().tasks.map((task: { id: number }) => task.id)).toEqual([branch.id]);
    const prompt = await complete({});
    expect(prompt.json().error.details.openTaskBranches).toEqual([{ taskId: branch.id, title: branch.title, revision: branch.revision }]);
    const descendantResolutions = [{ taskId: branch.id, action: "cancel", expectedRevision: branch.revision }];
    const stale = await complete({ descendantResolutions, expectedTaskRevisions: [] });
    expect(stale.json().error.code).toBe("stale_write_conflict");
    expect(stale.json().error.details.staleItems).toEqual([{ taskId: branch.id, currentRevision: branch.revision }]);
    const move = await complete({
      descendantResolutions: [{ taskId: branch.id, action: "move_to_inbox", expectedRevision: branch.revision }],
      expectedTaskRevisions: [{ taskId: branch.id, revision: branch.revision }],
    });
    expect(move.json().error.code).toBe("scope_mismatch");
    expect(move.body).not.toContain(gap.title);
    expect(snapshot()).toEqual(before);
    const result = await complete({ descendantResolutions, expectedTaskRevisions: [{ taskId: branch.id, revision: branch.revision }] });
    expect(result.statusCode, result.body).toBe(200);
    const after = snapshot();
    expect(after.rows.find((row) => row.id === branch.id)?.status).toBe("cancelled");
    for (const { id } of [hidden, gap, detached]) {
      expect(after.rows.find((row) => row.id === id)).toEqual(before.rows.find((row) => row.id === id));
    }
  });

  it("requires all project completion choices first, then applies criteria and child resolution atomically", async () => {
    const project = await createProjectRoute({ title: "Abschluss", status: "active" });
    const childResponse = await ctx.app.inject({ method: "POST", url: "/api/tasks", payload: { projectId: project.id, title: "Offene Aufgabe", status: "actionable" } });
    const child = childResponse.json();
    const criterionResponse = await ctx.app.inject({ method: "POST", url: `/api/projects/${project.id}/criteria`, payload: { text: "Ergebnis übergeben" } });
    const criterion = criterionResponse.json().acceptanceCriteria[0];
    const current = (await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json();

    const rejected = await ctx.app.inject({ method: "POST", url: `/api/projects/${project.id}/complete`, payload: { expectedRevision: current.revision } });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error.code).toBe("project_completion_resolution_required");
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json().status).toBe("active");
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}` })).json().status).toBe("actionable");
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json().acceptanceCriteria[0].checked).toBe(false);

    const rollback = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/complete`, payload: {
        expectedRevision: current.revision,
        expectedTaskRevisions: [{ taskId: child.id, revision: child.revision }],
        descendantResolutions: [{ taskId: child.id, action: "cancel", expectedRevision: child.revision }],
      },
    });
    expect(rollback.statusCode).toBe(409);
    expect(rollback.json().error.code).toBe("project_completion_criteria_incomplete");
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}` })).json().status).toBe("actionable");

    const completed = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/complete`,
      payload: {
        expectedRevision: current.revision,
        criteriaToCheck: [criterion.id],
        expectedTaskRevisions: [{ taskId: child.id, revision: child.revision }],
        descendantResolutions: [{ taskId: child.id, action: "cancel", expectedRevision: child.revision }],
      },
    });
    expect(completed.statusCode).toBe(200);
    expect(completed.json()).toMatchObject({ status: "completed", acceptanceCriteria: [{ checked: true }] });
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}` })).json().status).toBe("cancelled");
  });

  it("preserves execution commitments when returning an active project to backlog", async () => {
    const owner = await createMemberRoute("Planungstreiber");
    const project = await createProjectRoute({ title: "Geplantes Projekt", ownerMemberId: owner.id, status: "active" });
    const created = await ctx.app.inject({
      method: "POST", url: "/api/tasks", payload: {
        projectId: project.id, title: "Termin vorbereiten", status: "actionable", scheduledDate: "2026-11-01",
        repeatAfterDays: 30, allowedDeviationDays: 2,
        reminders: [{ kind: "absolute", at: "2026-10-20T09:00:00.000Z" }],
      },
    });
    expect(created.statusCode).toBe(201);
    const task = created.json();
    const activeProject = (await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json();
    expect(activeProject.status).toBe("active");
    const withDeadline = await ctx.app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`,
      payload: { dueDate: "2026-12-20", expectedRevision: activeProject.revision },
    });
    expect(withDeadline.statusCode).toBe(200);
    const projectRevision = withDeadline.json().revision;
    const parked = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/return-to-backlog`, payload: {
        expectedRevision: projectRevision, revisitAt: "2026-11-15T09:00:00.000Z",
      },
    });
    expect(parked.statusCode).toBe(200);
    expect(parked.json()).toMatchObject({ status: "backlog", dueDate: "2026-12-20", revisitAt: "2026-11-15T09:00:00.000Z" });
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json()).toMatchObject({
      revision: task.revision, status: "actionable", dueDate: task.dueDate, scheduledDate: "2026-11-01",
      repeatAfterDays: 30, reminders: task.reminders,
    });
  });

  it("preserves terminal task history when parking with or without a project deadline", async () => {
    for (const [title, datedProject, terminalAction] of [
      ["Ohne Frist", false, "complete"],
      ["Mit Frist", true, "cancel"],
    ] as const) {
      const project = await createProjectRoute({ title, status: "active" });
      const created = await ctx.app.inject({
        method: "POST", url: "/api/tasks", payload: {
          projectId: project.id,
          title: "Abgeschlossener Termin",
          status: "actionable",
          scheduledDate: "2026-11-04",
          ...(terminalAction === "cancel" ? { repeatAfterDays: 30, allowedDeviationDays: 2 } : { dueDate: "2026-12-12" }),
          reminders: [{ kind: "absolute", at: "2026-10-28T09:00:00.000Z" }],
        },
      });
      expect(created.statusCode).toBe(201);
      const task = created.json();
      const terminal = await ctx.app.inject({
        method: "POST", url: `/api/tasks/${task.id}/${terminalAction}`,
        payload: { expectedRevision: task.revision },
      });
      expect(terminal.statusCode).toBe(200);
      const completedTask = terminal.json();
      expect(completedTask.status).toBe(terminalAction === "complete" ? "done" : "cancelled");

      let activeProject = (await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json();
      if (datedProject) {
        const dated = await ctx.app.inject({
          method: "PATCH", url: `/api/projects/${project.id}`,
          payload: { dueDate: "2026-12-15", expectedRevision: activeProject.revision },
        });
        activeProject = dated.json();
      }
      const parked = await ctx.app.inject({
        method: "POST", url: `/api/projects/${project.id}/return-to-backlog`,
        payload: { expectedRevision: activeProject.revision },
      });
      expect(parked.statusCode).toBe(200);
      const after = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
      expect(after).toMatchObject({
        id: task.id,
        status: terminalAction === "complete" ? "done" : "cancelled",
        scheduledDate: task.scheduledDate,
        repeatAfterDays: task.repeatAfterDays,
        dueDate: task.dueDate,
        allowedDeviationDays: task.allowedDeviationDays,
        reminders: completedTask.reminders,
        revision: completedTask.revision,
      });
    }
  });

  it("does not treat a revisit reminder as an execution commitment when parking", async () => {
    const project = await createProjectRoute({ title: "Später entscheiden", status: "active" });
    const created = await ctx.app.inject({
      method: "POST", url: "/api/tasks", payload: {
        projectId: project.id,
        title: "Auf Entscheidung zurückkommen",
        status: "actionable",
        revisitAt: "2026-12-01T09:00:00.000Z",
        reminders: [{ kind: "absolute", at: "2026-11-30T09:00:00.000Z" }],
      },
    });
    expect(created.statusCode).toBe(201);
    const task = created.json();

    const parked = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/return-to-backlog`,
      payload: { expectedRevision: project.revision },
    });
    expect(parked.statusCode).toBe(200);
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json()).toMatchObject({
      id: task.id,
      revisitAt: "2026-12-01T09:00:00.000Z",
      reminders: task.reminders,
    });
  });

  it("moves a selected open task branch to Inbox atomically with project completion", async () => {
    const project = await createProjectRoute({ title: "Abschluss mit Restarbeit", status: "active" });
    const task = (await ctx.app.inject({ method: "POST", url: "/api/tasks", payload: { projectId: project.id, title: "Rückfrage", status: "actionable" } })).json();
    const current = (await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json();
    const response = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/complete`, payload: {
        expectedRevision: current.revision,
        expectedTaskRevisions: [{ taskId: task.id, revision: task.revision }],
        descendantResolutions: [{ taskId: task.id, action: "move_to_inbox", expectedRevision: task.revision }],
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe("completed");
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json()).toMatchObject({ id: task.id, status: "actionable", projectId: null, parentTaskId: null });
  });

  it("rejects a stale child snapshot without partial completion and accepts a refreshed retry", async () => {
    const project = await createProjectRoute({ title: "Stale completion", status: "active" });
    const task = (await ctx.app.inject({ method: "POST", url: "/api/tasks", payload: { projectId: project.id, title: "Angebot prüfen", status: "actionable" } })).json();
    const snapshot = (await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json();
    await ctx.app.inject({ method: "PATCH", url: `/api/tasks/${task.id}`, payload: { expectedRevision: task.revision, notes: "Neue Information" } });
    const stale = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/complete`, payload: {
        expectedRevision: snapshot.revision,
        expectedTaskRevisions: [{ taskId: task.id, revision: task.revision }],
        descendantResolutions: [{ taskId: task.id, action: "cancel", expectedRevision: task.revision }],
      },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("stale_write_conflict");
    expect((await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json().status).toBe("active");
    const currentTask = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(currentTask).toMatchObject({ status: "actionable", notes: "Neue Information" });

    const currentProject = (await ctx.app.inject({ method: "GET", url: `/api/projects/${project.id}` })).json();
    const retried = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/complete`, payload: {
        expectedRevision: currentProject.revision,
        expectedTaskRevisions: [{ taskId: currentTask.id, revision: currentTask.revision }],
        descendantResolutions: [{ taskId: currentTask.id, action: "cancel", expectedRevision: currentTask.revision }],
      },
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json().status).toBe("completed");
    expect((await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json().status).toBe("cancelled");
  });

  it("rejects reopening a completed project without a viable progress or waiting path", async () => {
    const anna = await createMemberRoute("Reopen owner");
    const project = await createProjectRoute({
      ownerMemberId: anna.id,
      status: "completed",
    });

    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/reopen`,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({
      code: "project_activation_not_ready",
      details: {
        projectId: project.id,
        hasViableProgressPath: false,
        hasHealthyFutureWaiting: false,
      },
    });
  });

  it("assigns a missing driver atomically while reopening a ready project", async () => {
    const anna = await createMemberRoute("Replacement driver");
    const project = await createProjectRoute({ status: "completed" });
    await addProgressTask(project.id);

    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/reopen`,
      payload: { ownerMemberId: anna.id },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "active",
      ownerMemberId: anna.id,
    });
  });

  it("rejects completing a backlog project", async () => {
    const project = await createProjectRoute();
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/complete`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "project_transition_invalid",
      details: { currentStatus: "backlog", action: "complete" },
    });
  });

  it("rejects reopening a project that isn't completed", async () => {
    const project = await createProjectRoute();
    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/reopen`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "project_transition_invalid",
      details: { currentStatus: "backlog", action: "reopen" },
    });
  });

  it("archives a backlog, active or completed project, and rejects archiving twice", async () => {
    const project = await createProjectRoute();
    const archived = (
      await ctx.app.inject({ method: "POST", url: `/api/projects/${project.id}/archive` })
    ).json();
    expect(archived.status).toBe("archived");
    expect(archived.availableActions.sort()).toEqual(["return_to_backlog"]);

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/archive`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "project_transition_invalid",
      details: { currentStatus: "archived", action: "archive" },
    });
  });

  it("returns a structured 404 for workflow actions on an unknown project", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/projects/999999/activate",
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({
      code: "project_not_found",
      details: { projectId: 999999 },
    });
  });

  it.each([
    ["activate", "backlog"],
    ["return-to-backlog", "active"],
    ["complete", "active"],
    ["reopen", "completed"],
    ["archive", "backlog"],
  ] as const)(
    "rejects a stale revision for project %s without applying the transition",
    async (action, initialStatus) => {
      const anna = await createMemberRoute(`Anna ${action}`);
      const project = await createProjectRoute({
        status: initialStatus,
        ownerMemberId: anna.id,
      });
      const updated = await ctx.app.inject({
        method: "PATCH",
        url: `/api/projects/${project.id}`,
        payload: {
          notes: "Concurrent edit",
          expectedRevision: project.revision,
        },
      });
      expect(updated.statusCode).toBe(200);

      const response = await ctx.app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/${action}`,
        payload: { expectedRevision: project.revision },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("stale_write_conflict");
      const current = await ctx.app.inject({
        method: "GET",
        url: `/api/projects/${project.id}`,
      });
      expect(current.json()).toMatchObject({
        status: initialStatus,
        notes: "Concurrent edit",
        revision: updated.json().revision,
      });
    },
  );

  it("accepts the current revision for every project lifecycle action and returns confirmed entities", async () => {
    const anna = await createMemberRoute("Revision driver");
    let project = await createProjectRoute({ ownerMemberId: anna.id });
    const progressTask = await addProgressTask(project.id);
    for (const action of [
      "activate",
      "complete",
      "reopen",
      "return-to-backlog",
      "archive",
    ]) {
      let payload: Record<string, unknown> = { expectedRevision: project.revision };
      if (action === "complete") {
        payload = {
            expectedRevision: project.revision,
            expectedTaskRevisions: [{ taskId: progressTask.id, revision: progressTask.revision }],
            descendantResolutions: [{ taskId: progressTask.id, action: "move_to_inbox" as const, expectedRevision: progressTask.revision }],
        };
      } else if (action === "reopen") {
        payload = {
          expectedRevision: project.revision,
          nextActionTitle: "Next action after reopening",
        };
      } else if (action === "activate") {
        payload = { expectedRevision: project.revision, ownerMemberId: anna.id };
      }
      const response = await ctx.app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/${action}`,
        payload,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().id).toBe(project.id);
      expect(response.json().revision).toBe(project.revision + 1);
      project = response.json();
    }
  });
});

describe("project progress projections on GET", () => {
  let ctx: TestContext;
  let events: ChangeEvent[];

  beforeEach(() => {
    const notifier = new ChangeNotifier();
    events = [];
    notifier.subscribe((event) => events.push(event));
    ctx = createTestContext({ changeNotifier: notifier });
  });

  afterEach(async () => closeTestContext(ctx));

  function createActiveProject(title: string) {
    const owner = createMember(ctx.handle.db, `${title} owner`);
    return insertTestProject(ctx.handle.db, {
      title,
      status: "active",
      ownerMemberId: owner.id,
    });
  }

  function createTask(input: Parameters<typeof insertTestTask>[1]) {
    return insertTestTask(ctx.handle.db, input);
  }

  async function expectProjectRead(
    projectId: number,
    expected: Record<string, unknown>,
  ) {
    const before = ctx.handle.sqlite.serialize();
    events = [];
    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/projects/${projectId}`,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject(expected);
    expect(ctx.handle.sqlite.serialize()).toEqual(before);
    expect(events).toEqual([]);
  }

  it.each([
    {
      label: "reached",
      revisitAt: "2026-11-08T22:38:00.000Z",
      expected: {
        stuckReason: null,
        nextAction: { id: expect.any(Number) },
        activationReadiness: {
          ready: true,
          hasViableProgressPath: true,
          hasHealthyFutureRevisit: false,
        },
      },
    },
    {
      label: "equal",
      revisitAt: "2026-11-08T22:39:00.000Z",
      expected: {
        stuckReason: null,
        nextAction: { id: expect.any(Number) },
        activationReadiness: {
          ready: true,
          hasViableProgressPath: true,
          hasHealthyFutureRevisit: false,
        },
      },
    },
    {
      label: "future",
      revisitAt: "2026-11-08T22:40:00.000Z",
      expected: {
        stuckReason: null,
        nextAction: null,
        deferredNextAction: { id: expect.any(Number) },
        activationReadiness: {
          ready: true,
          hasViableProgressPath: false,
          hasHealthyFutureRevisit: true,
        },
      },
    },
  ])("$label ordinary leaf revisit has consistent project progress", async ({ revisitAt, expected }) => {
    vi.setSystemTime(new Date("2026-11-08T22:39:00.000Z"));
    try {
      const project = createActiveProject(`Revisit ${revisitAt}`);
      const task = createTask({
        projectId: project.id,
        title: "Ordinary next action",
        status: "actionable",
        revisitAt,
      });
      await expectProjectRead(project.id, {
        ...expected,
        ...(expected.nextAction ? { nextAction: { id: task.id } } : {}),
        ...(expected.deferredNextAction ? { deferredNextAction: { id: task.id } } : {}),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the real clock after ordinary leaf revisit scenarios", () => {
    expect(vi.getMockedSystemTime()).toBeNull();
  });

  it.each(["captured", "someday", "nested-someday", "embedded-captured"] as const)(
    "does not count an actionable container with %s work as progress",
    async (childKind) => {
      const project = createActiveProject(`Container ${childKind}`);
      const parent = createTask({
        projectId: project.id,
        title: "Reached parent",
        status: "actionable",
      });
      if (childKind === "captured" || childKind === "someday") {
        createTask({
          parentTaskId: parent.id,
          title: "Open child",
          status: childKind,
        });
      } else if (childKind === "nested-someday") {
        const intermediate = createTask({
          parentTaskId: parent.id,
          title: "Intermediate",
          status: "actionable",
        });
        createTask({
          parentTaskId: intermediate.id,
          title: "Someday descendant",
          status: "someday",
        });
      } else {
        const embedded = insertTestProject(ctx.handle.db, {
          title: "Embedded project",
          parentId: parent.id,
          ownerMemberId: project.ownerMemberId,
          status: "active",
        });
        insertTestTask(ctx.handle.db, {
          title: "Captured project task",
          projectId: embedded.id,
          status: "captured",
        });
      }

      await expectProjectRead(project.id, {
        stuckReason: "no_next_action",
        nextAction: null,
        activationReadiness: {
          ready: false,
          hasViableProgressPath: false,
          hasHealthyFutureRevisit: false,
        },
      });
    },
  );

  it("does not turn a reached container revisit into project progress", async () => {
    const project = createActiveProject("Reached container revisit");
    const parent = createTask({
      projectId: project.id,
      title: "Reached parent",
      status: "actionable",
      revisitAt: new Date(Date.now() - 60_000).toISOString(),
    });
    createTask({
      parentTaskId: parent.id,
      title: "Captured child",
      status: "captured",
    });

    await expectProjectRead(project.id, {
      stuckReason: "no_next_action",
      nextAction: null,
      activationReadiness: {
        ready: false,
        hasViableProgressPath: false,
        hasHealthyFutureRevisit: false,
      },
    });
  });

  it("preserves a future container revisit as an intentional waiting point", async () => {
    const project = createActiveProject("Future container revisit");
    const parent = createTask({
      projectId: project.id,
      title: "Future parent",
      status: "actionable",
      revisitAt: new Date(Date.now() + 60_000).toISOString(),
    });
    createTask({
      parentTaskId: parent.id,
      title: "Captured child",
      status: "captured",
    });

    await expectProjectRead(project.id, {
      stuckReason: null,
      nextAction: null,
      activationReadiness: {
        ready: true,
        hasViableProgressPath: false,
        hasHealthyFutureRevisit: true,
      },
    });
  });

  it("uses an eligible descendant instead of its reached container for project progress", async () => {
    const project = createActiveProject("Descendant progress");
    const parent = createTask({
      projectId: project.id,
      title: "Reached parent",
      status: "actionable",
      revisitAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const child = createTask({
      parentTaskId: parent.id,
      title: "Eligible child",
      status: "actionable",
    });

    await expectProjectRead(project.id, {
      stuckReason: null,
      nextAction: { id: child.id },
      activationReadiness: { ready: true, hasViableProgressPath: true },
    });
  });

  it("keeps a reached parent eligible after its embedded project becomes terminal", async () => {
    const project = createActiveProject("Terminal project boundary");
    const parent = createTask({
      projectId: project.id,
      title: "Reached parent",
      status: "actionable",
      revisitAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const embedded = insertTestProject(ctx.handle.db, {
      title: "Completed embedded project",
      parentId: parent.id,
      ownerMemberId: project.ownerMemberId,
      status: "completed",
    });
    insertTestTask(ctx.handle.db, {
      title: "Historical captured task",
      projectId: embedded.id,
      status: "captured",
    });

    await expectProjectRead(project.id, {
      stuckReason: null,
      nextAction: { id: parent.id },
      activationReadiness: { ready: true, hasViableProgressPath: true },
    });
  });
});

/**
 * Service-level (direct mutation function) coverage, complementing the
 * HTTP tests above with transaction/rollback and edge-case checks that are
 * awkward to express purely through routes.
 */
describe("project workflow (service layer)", () => {
  let handle: DbHandle;

  beforeEach(() => {
    handle = createTestDatabase();
  });

  afterEach(() => {
    handle.close();
  });

  it("rejects direct active creation without an atomic progress path", () => {
    const anna = createMember(handle.db, "Direct owner");
    expect(() =>
      createProjectMutation(handle.db, {
        title: "Invalid direct active",
        status: "active",
        ownerMemberId: anna.id,
      }),
    ).toThrow(/executable progress path/);
    expect(
      handle.db
        .select()
        .from(schema.workItems)
        .where(eq(schema.workItems.role, "story"))
        .all(),
    ).toEqual([]);
  });

  it("re-activates a project restored from archive to backlog without requiring the driver again", () => {
    const anna = createMember(handle.db, "Anna");
    const project = createProject(handle.db, { title: "Aktiviert" });
    createTask(handle.db, { title: "Next action", projectId: project.id });
    activateProject(handle.db, project.id, { ownerMemberId: anna.id });
    archiveProject(handle.db, project.id);
    returnProjectToBacklog(handle.db, project.id);

    expect(() => activateProject(handle.db, project.id)).toThrow(/driver/i);
    const reactivated = activateProject(handle.db, project.id, { ownerMemberId: anna.id });
    expect(reactivated.status).toBe("active");
    expect(reactivated.ownerMemberId).toBe(anna.id);
  });

  it("rejects activating an archived project directly, requiring return-to-backlog first", () => {
    const anna = createMember(handle.db, "Anna");
    const project = createProject(handle.db, { title: "Archiviert" });
    archiveProject(handle.db, project.id);

    expect(() => activateProject(handle.db, project.id)).toThrow(/not allowed/);
  });

  it("lets return-to-backlog pull an archived project back too", () => {
    const project = createProject(handle.db, { title: "Ohne Driver" });
    archiveProject(handle.db, project.id);

    const backToBacklog = returnProjectToBacklog(handle.db, project.id);
    expect(backToBacklog.status).toBe("backlog");
  });

  it("returns an active project to backlog with its revisit date atomically", () => {
    const anna = createMember(handle.db, "Anna");
    const project = createProject(handle.db, { title: "Später" });
    createTask(handle.db, { title: "Next action", projectId: project.id });
    activateProject(handle.db, project.id, { ownerMemberId: anna.id });

    const deferred = returnProjectToBacklog(
      handle.db,
      project.id,
      undefined,
      project.revision + 1,
      "2030-01-15T00:00:00.000Z",
    );

    expect(deferred.status).toBe("backlog");
    expect(deferred.revisitAt).toBe("2030-01-15T00:00:00.000Z");
  });

  it("throws a not-found AppError for a nonexistent project on every transition", () => {
    expect(() => activateProject(handle.db, 999999)).toThrow(/not found/);
    expect(() => returnProjectToBacklog(handle.db, 999999)).toThrow(/not found/);
    expect(() => completeProject(handle.db, 999999)).toThrow(/not found/);
    expect(() => reopenProject(handle.db, 999999)).toThrow(/not found/);
    expect(() => archiveProject(handle.db, 999999)).toThrow(/not found/);
  });

  it("keeps a project's driver update transactional: an invalid tagId rolls back the whole update", () => {
    const anna = createMember(handle.db, "Anna");
    const bob = createMember(handle.db, "Bob");
    const project = createProject(handle.db, { title: "Mit Driver", ownerMemberId: anna.id, status: "active" });

    expect(() =>
      updateProject(handle.db, project.id, {
        ownerMemberId: bob.id,
        tagIds: [999999],
      }),
    ).toThrow();

    // The bogus tag insert's foreign-key failure must have rolled back the
    // whole transaction, including the earlier ownerMemberId update in the
    // same statement batch.
    const reloaded = handle.db
      .select()
      .from(schema.workItems)
      .all()
      .find((p) => p.id === project.id)!;
    expect(reloaded.ownerMemberId).toBe(anna.id);
  });
});
