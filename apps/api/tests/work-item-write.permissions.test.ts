import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import { eq } from "drizzle-orm";
import { ChangeNotifier } from "../src/changeNotifier.js";
import { createSession } from "../src/auth/repository.js";
import { SESSION_COOKIE } from "../src/auth/routes.js";
import { createProject, updateProject } from "../src/domain/storyCrud.js";
import { createTask, updateTask } from "../src/domain/taskCrud.js";
import { activateProject, reopenProject } from "../src/domain/storyWorkflow.js";
import * as schema from "../src/db/schema.js";
import { closeTestContext, createTestContext, insertTestProject, insertTestTask, type TestContext } from "./helpers.js";

const operations = ["task-update", "task-delete", "task-move", "project-update", "project-delete", "project-move", "move-to-hidden-project", "depend-on-hidden-task"] as const;
const cases = ["work", "private"].flatMap(scope => ["other", "unknown"].flatMap(viewer => operations.map(operation => ({ scope, viewer, operation }))));

describe("private owner changes preserve the initiating viewer", () => {
  let ctx: TestContext;
  afterEach(async () => closeTestContext(ctx));

  it.each(["task", "project", "activate", "reopen"] as const)(
    "rejects %s transfers before changing persisted state",
    async operation => {
      ctx = createTestContext();
      const db = ctx.handle.db;
      const owner = db.insert(schema.members).values({ name: "Owner", color: "#111111" }).returning().get();
      const other = db.insert(schema.members).values({ name: "Other", color: "#222222" }).returning().get();
      const item = operation === "task"
        ? insertTestTask(db, { title: "Work task", scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit" })
        : insertTestProject(db, { title: "Work project", scope: "work", ownerMemberId: owner.id, status: operation === "reopen" ? "completed" : "backlog" });
      insertTestTask(db, {
        title: "Descendant", scope: "work",
        ...(operation === "task" ? { parentTaskId: item.id } : { projectId: item.id }),
      });
      const context = { viewerMemberId: owner.id, actorMemberId: owner.id };
      const before = createHash("sha256").update(ctx.handle.sqlite.serialize()).digest("hex");
      const input = { ownerMemberId: other.id, expectedRevision: item.revision };
      const invoke = () => {
        if (operation === "task") return updateTask(db, item.id, input, context);
        if (operation === "project") return updateProject(db, item.id, input, context);
        if (operation === "activate") return activateProject(db, item.id, { ...input, nextActionTitle: "Next" }, context);
        return reopenProject(db, item.id, context, item.revision, other.id, "Next");
      };
      expect(invoke).toThrow(expect.objectContaining({ statusCode: 409, code: "scope_mismatch" }));
      const base = operation === "task" ? "tasks" : "projects";
      const response = await ctx.app.inject({
        method: operation === "task" || operation === "project" ? "PATCH" : "POST",
        url: `/api/${base}/${item.id}${operation === "activate" || operation === "reopen" ? `/${operation}` : ""}`,
        headers: { [ACTIVITY_ACTOR_HEADER]: String(owner.id) },
        payload: { ...input, ...(operation === "activate" || operation === "reopen" ? { nextActionTitle: "Next" } : {}) },
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error.code).toBe("scope_mismatch");
      expect(createHash("sha256").update(ctx.handle.sqlite.serialize()).digest("hex")).toBe(before);
      const read = await ctx.app.inject({ method: "GET", url: `/api/${base}/${item.id}`, headers: { [ACTIVITY_ACTOR_HEADER]: String(owner.id) } });
      expect(read.statusCode).toBe(200);
      const stale = await ctx.app.inject({
        method: operation === "task" || operation === "project" ? "PATCH" : "POST",
        url: `/api/${base}/${item.id}${operation === "activate" || operation === "reopen" ? `/${operation}` : ""}`,
        headers: { [ACTIVITY_ACTOR_HEADER]: String(owner.id) },
        payload: { ...input, expectedRevision: item.revision + 1 },
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe("stale_write_conflict");
      const inaccessible = await ctx.app.inject({
        method: operation === "task" || operation === "project" ? "PATCH" : "POST",
        url: `/api/${base}/${item.id}${operation === "activate" || operation === "reopen" ? `/${operation}` : ""}`,
        headers: { [ACTIVITY_ACTOR_HEADER]: String(other.id) },
        payload: input,
      });
      expect(inaccessible.statusCode).toBe(404);
      expect(createHash("sha256").update(ctx.handle.sqlite.serialize()).digest("hex")).toBe(before);
    },
  );

  it.each(["task", "project"] as const)("preserves household delegation and same-owner work edits for %s", async kind => {
    ctx = createTestContext();
    const db = ctx.handle.db;
    const owner = db.insert(schema.members).values({ name: "Owner", color: "#111111" }).returning().get();
    const other = db.insert(schema.members).values({ name: "Other", color: "#222222" }).returning().get();
    const make = (scope: "household" | "work") => kind === "task"
      ? insertTestTask(db, { title: "Task", scope, ownerMemberId: owner.id, ownerInheritanceMode: "explicit" })
      : insertTestProject(db, { title: "Project", scope, ownerMemberId: owner.id, status: "active" });
    for (const scope of ["household", "work"] as const) {
      const item = make(scope);
      const response = await ctx.app.inject({
        method: "PATCH", url: `/api/${kind === "task" ? "tasks" : "projects"}/${item.id}`,
        headers: { [ACTIVITY_ACTOR_HEADER]: String(owner.id) },
        payload: { ownerMemberId: scope === "work" ? owner.id : other.id, title: "Updated", expectedRevision: item.revision },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ title: "Updated", ownerMemberId: scope === "work" ? owner.id : other.id });
    }
  });

  it.each(["activate", "reopen"] as const)("allows %s with the existing work owner", async operation => {
    ctx = createTestContext();
    const db = ctx.handle.db;
    const owner = db.insert(schema.members).values({ name: "Owner", color: "#111111" }).returning().get();
    const project = insertTestProject(db, {
      title: "Work project", scope: "work", ownerMemberId: owner.id,
      status: operation === "reopen" ? "completed" : "backlog",
    });
    const response = await ctx.app.inject({
      method: "POST", url: `/api/projects/${project.id}/${operation}`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(owner.id) },
      payload: { expectedRevision: project.revision, ownerMemberId: owner.id, nextActionTitle: "Next" },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ status: "active", ownerMemberId: owner.id });
  });
});

describe("hidden work-item writes are rejected before mutation", () => {
  let ctx: TestContext;
  const notified = vi.fn();
  beforeEach(() => { const notifier = new ChangeNotifier(); notifier.subscribe(notified); ctx = createTestContext({ changeNotifier: notifier }); });
  afterEach(async () => closeTestContext(ctx));
  it.each(cases)("$scope / $viewer / $operation", async ({ scope, viewer, operation }) => {
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#111111" }).returning().get();
    const owner = member("Owner"), other = member("Other");
    const project = createProject(ctx.handle.db, { title: "Hidden", scope: scope === "work" ? "work" : "household", ownerMemberId: scope === "work" ? owner.id : null });
    if (scope === "private") ctx.handle.sqlite.prepare("UPDATE work_items SET privacy_owner_member_id = ? WHERE id = ?").run(owner.id, project.id);
    const task = createTask(ctx.handle.db, { title: "Hidden child", projectId: project.id });
    const publicTask = createTask(ctx.handle.db, { title: "Public source" });
    const headers = viewer === "other" ? { [ACTIVITY_ACTOR_HEADER]: String(other.id) } : {};
    const requests = {
      "task-update": { method: "PATCH", url: `/api/tasks/${task.id}`, payload: { title: "Unauthorized", expectedRevision: task.revision } },
      "task-delete": { method: "DELETE", url: `/api/tasks/${task.id}` },
      "task-move": { method: "POST", url: `/api/tasks/${task.id}/move`, payload: { projectId: null, parentTaskId: null, expectedRevision: task.revision } },
      "project-update": { method: "PATCH", url: `/api/projects/${project.id}`, payload: { title: "Unauthorized", expectedRevision: project.revision } },
      "project-delete": { method: "DELETE", url: `/api/projects/${project.id}?deleteTasks=true` },
      "project-move": { method: "POST", url: `/api/projects/${project.id}/move`, payload: { parentId: null, expectedRevision: project.revision, expectedHierarchyRevisions: [{ id: project.id, revision: project.revision }] } },
      "move-to-hidden-project": { method: "POST", url: `/api/tasks/${publicTask.id}/move`, payload: { projectId: project.id, expectedRevision: publicTask.revision } },
      "depend-on-hidden-task": { method: "POST", url: `/api/tasks/${publicTask.id}/dependencies`, payload: { dependsOnTaskId: task.id, expectedRevision: publicTask.revision } },
    } as const;
    const before = createHash("sha256").update(ctx.handle.sqlite.serialize()).digest("hex"); notified.mockClear();
    const response = await ctx.app.inject({ ...requests[operation], headers });
    expect(response.statusCode, response.body).toBe(404);
    expect(createHash("sha256").update(ctx.handle.sqlite.serialize()).digest("hex")).toBe(before);
    expect(notified).not.toHaveBeenCalled();
  });
});

describe("authenticated viewer wins over a spoofed actor", () => {
  let ctx: TestContext;
  afterEach(async () => closeTestContext(ctx));
  it("uses the session for both Today and compact inventory despite a foreign selection", async () => {
    ctx = createTestContext({ oidc: { issuerUrl: "https://id.example", clientId: "test", clientSecret: "test", publicUrl: "https://app.example", sessionTtlDays: 30 } });
    const db = ctx.handle.db;
    const owner = db.insert(schema.members).values({ name: "Owner", color: "#111111" }).returning().get();
    const other = db.insert(schema.members).values({ name: "Other", color: "#222222" }).returning().get();
    const own = insertTestTask(db, { title: "Own work", scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit", status: "actionable", dueDate: "2000-01-01" });
    const foreign = insertTestTask(db, { title: "Foreign work", scope: "work", ownerMemberId: other.id, ownerInheritanceMode: "explicit", status: "actionable", dueDate: "2000-01-01" });
    const session = createSession(db, owner.id, 30);
    const headers = { cookie: `${SESSION_COOKIE}=${session.token}`, origin: "https://app.example", [ACTIVITY_ACTOR_HEADER]: String(other.id) };
    const agenda = await ctx.app.inject({ method: "GET", url: `/api/agenda/today?scope=work&memberId=${other.id}`, headers });
    const inventory = await ctx.app.inject({ method: "GET", url: "/api/search?includeTerminal=true&compact=true", headers });
    expect(agenda.statusCode).toBe(200);
    expect(inventory.statusCode).toBe(200);
    expect(agenda.json().overdue.map((item: { id: number }) => item.id)).toContain(own.id);
    expect(agenda.body).not.toContain("Foreign work");
    expect(inventory.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: own.id, revision: own.revision })]));
    expect(inventory.body).not.toContain("Foreign work");
    const denied = await ctx.app.inject({ method: "POST", url: `/api/tasks/${foreign.id}/complete`, headers, payload: { expectedRevision: foreign.revision } });
    expect(denied.statusCode).toBe(404);
    const stale = await ctx.app.inject({ method: "POST", url: `/api/tasks/${own.id}/complete`, headers, payload: { expectedRevision: own.revision + 1 } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("stale_write_conflict");
    expect(db.select().from(schema.workItems).where(eq(schema.workItems.id, own.id)).get()).toMatchObject({ status: "active", revision: own.revision });
  });

  it.each(["work", "private"])("protects %s writes using the session identity", async scope => {
    ctx = createTestContext({ oidc: { issuerUrl: "https://id.example", clientId: "test", clientSecret: "test", publicUrl: "https://app.example", sessionTtlDays: 30 } });
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#111111" }).returning().get();
    const owner = member("Owner"), other = member("Other");
    const task = createTask(ctx.handle.db, { title: "Original", scope: scope === "work" ? "work" : "household", ownerMemberId: owner.id, ownerInheritanceMode: "explicit", ...(scope === "private" ? { privacyOwnerMemberId: owner.id } : {}) });
    const session = createSession(ctx.handle.db, other.id, 30);
    const response = await ctx.app.inject({ method: "PATCH", url: `/api/tasks/${task.id}`, headers: { cookie: `${SESSION_COOKIE}=${session.token}`, origin: "https://app.example", [ACTIVITY_ACTOR_HEADER]: String(owner.id) }, payload: { title: "Spoofed", expectedRevision: task.revision } });
    expect(response.statusCode, response.body).toBe(404);
    expect(ctx.handle.sqlite.prepare("SELECT title, revision FROM work_items WHERE id = ?").get(task.id)).toEqual({ title: "Original", revision: task.revision });
    const ownerSession = createSession(ctx.handle.db, owner.id, 30);
    const allowed = await ctx.app.inject({ method: "PATCH", url: `/api/tasks/${task.id}`, headers: { cookie: `${SESSION_COOKIE}=${ownerSession.token}`, origin: "https://app.example", [ACTIVITY_ACTOR_HEADER]: String(other.id) }, payload: { title: "Owner edit", expectedRevision: task.revision } });
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json().title).toBe("Owner edit");
  });

});

describe("task planning does not mutate or disclose inaccessible projects", () => {
  let ctx: TestContext;
  afterEach(async () => closeTestContext(ctx));
  it.each([
    { projectOwner: "viewer", ancestorOwner: "viewer" },
    { projectOwner: "other", ancestorOwner: "viewer" },
    { projectOwner: "viewer", ancestorOwner: "other" },
  ])("checks project owner $projectOwner and ancestor owner $ancestorOwner", async ({ projectOwner, ancestorOwner }) => {
    ctx = createTestContext();
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#111111" }).returning().get();
    const viewer = member("Viewer"), other = member("Other");
    const ownerId = (owner: string) => owner === "viewer" ? viewer.id : other.id;
    const ancestor = createProject(ctx.handle.db, { title: "Ancestor", scope: "work", ownerMemberId: ownerId(ancestorOwner) });
    const project = insertTestProject(ctx.handle.db, { title: "Project", scope: "work", parentId: ancestor.id, ownerMemberId: ownerId(projectOwner) });
    const task = insertTestTask(ctx.handle.db, {
      scope: "work",
      title: "Task owned by viewer",
      projectId: project.id,
      ownerMemberId: viewer.id,
      ownerInheritanceMode: "explicit",
    });
    const beforeProjects = ctx.handle.db.select().from(schema.workItems)
      .all().filter(row => row.id === project.id || row.id === ancestor.id);
    const response = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(viewer.id) },
      payload: { scheduledDate: "2026-10-27", expectedRevision: task.revision },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().scheduledDate).toBe("2026-10-27");
    expect(ctx.handle.db.select().from(schema.workItems)
      .all().filter(row => row.id === project.id || row.id === ancestor.id)).toEqual(beforeProjects);
    if (ancestorOwner === "other") expect(response.body).not.toContain(ancestor.title);
    if (projectOwner === "other") expect(response.body).not.toContain(project.title);
  });
});

describe("obsolete previews and hidden projects", () => {
  let ctx: TestContext;
  afterEach(async () => closeTestContext(ctx));
  it.each([false, true])("keeps hidden projects private, preview %s", async preview => {
    ctx = createTestContext();
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#111111" }).returning().get();
    const viewer = member("Viewer"), other = member("Other");
    const hidden = createProject(ctx.handle.db, { title: "Hidden project title", scope: "work", ownerMemberId: other.id });
    const task = insertTestTask(ctx.handle.db, { title: "Visible task", scope: "work", projectId: hidden.id, ownerMemberId: viewer.id, ownerInheritanceMode: "explicit" });
    const before = createHash("sha256").update(ctx.handle.sqlite.serialize()).digest("hex");
    const response = await ctx.app.inject({ method: "PATCH", url: `/api/tasks/${task.id}`, headers: { [ACTIVITY_ACTOR_HEADER]: String(viewer.id), ...(preview ? { "x-machbar-preview": "activation" } : {}) }, payload: { scheduledDate: "2027-01-15", expectedRevision: task.revision } });
    expect(response.statusCode, response.body).toBe(preview ? 400 : 200);
    expect(response.body).not.toContain(hidden.title);
    if (preview) {
      expect(response.json().error.code).toBe("malformed_request");
      expect(createHash("sha256").update(ctx.handle.sqlite.serialize()).digest("hex")).toBe(before);
    } else {
      expect(response.json().scheduledDate).toBe("2027-01-15");
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, hidden.id)).get())
        .toMatchObject({ status: "backlog", revision: hidden.revision });
    }
  });

});
