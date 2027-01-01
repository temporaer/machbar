import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import * as schema from "../src/db/schema.js";
import { createProject, updateProject } from "../src/domain/storyCrud.js";
import {
  createChildTask,
  createTask,
  updateTask,
} from "../src/domain/taskCrud.js";
import { moveProject, moveTask } from "../src/domain/structuralMoves.js";
import { createTaskStepBatchForProject, createTaskStepBatchForTask } from "../src/domain/taskStepBatch.js";
import { convertStoryToTask, convertTaskToStory } from "../src/domain/roleConversion.js";
import { completeTask } from "../src/domain/taskWorkflow.js";
import { listResponsibilityHandoffs, offerResponsibility } from "../src/domain/responsibilityHandoffs.js";
import { effectiveOwnerId } from "../src/domain/workItemShared.js";
import { hasMixedPrivacy } from "../src/domain/treePrivacy.js";
import * as effectiveRepo from "../src/repo/effectiveRepo.js";
import { activateProject } from "../src/domain/storyWorkflow.js";
import { getContributionSummary } from "../src/repo/contributionRepo.js";
import { closeTestContext, createTestContext, insertTestProject, insertTestTask, type TestContext } from "./helpers.js";

describe("work-task scope", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeTestContext(ctx);
  });

  function member(name: string) {
    return ctx.handle.db
      .insert(schema.members)
      .values({ name, color: "#123456" })
      .returning()
      .get();
  }

  it.each(["work", "durable", "household"] as const)(
    "bounds privacy owner computation during a 30-step %s batch",
    kind => {
      const db = ctx.handle.db;
      const owner = member("Owner");
      for (let i = 0; i < 60; i++) insertTestTask(db, { title: `Unrelated ${i}` });
      const parent = kind === "work"
        ? createTask(db, { title: "Work", scope: "work", createdByMemberId: owner.id })
        : kind === "durable"
          ? insertTestTask(db, { title: "Private", privacyOwnerMemberId: owner.id })
          : createTask(db, { title: "Shared" });
      const owners = vi.spyOn(effectiveRepo, "getEffectiveOwners");
      const result = createTaskStepBatchForTask(db, parent.id, {
        expectedRevision: parent.revision,
        steps: Array.from({ length: 30 }, (_, i) => ({ title: `Step ${i}` })),
      }, { viewerMemberId: owner.id });
      expect(result.tasks).toHaveLength(30);
      const scopedResults = owners.mock.calls.flatMap((args, index) =>
        args[2] === parent.id ? [owners.mock.results[index]!.value as Map<number, unknown>] : []);
      if (kind === "household") {
        expect(scopedResults).toHaveLength(0);
      } else {
        expect(scopedResults.map(result => result.size)).toEqual(
          Array.from({ length: 30 }, (_, i) => i + 2),
        );
        expect(effectiveRepo.getEffectiveOwners(db).size).toBe(91);
      }
      const rows = db.select().from(schema.workItems).where(eq(schema.workItems.parentId, parent.id)).all();
      expect(rows).toHaveLength(30);
      expect(rows.every(row => row.privacyOwnerMemberId === (kind === "durable" ? owner.id : null))).toBe(true);
    },
  );

  it("rolls back a batch against a legacy mixed private tree", () => {
    const db = ctx.handle.db;
    const a = member("A"), b = member("B");
    const root = createTask(db, { title: "Root", scope: "work", createdByMemberId: a.id });
    insertTestProject(db, { title: "Hidden", parentId: root.id, scope: "work", ownerMemberId: b.id });
    const before = ctx.handle.sqlite.serialize();
    expect(() => createTaskStepBatchForTask(db, root.id, {
      expectedRevision: root.revision,
      steps: Array.from({ length: 30 }, (_, i) => ({ title: `Step ${i}` })),
    }, { viewerMemberId: a.id })).toThrow(expect.objectContaining({ code: "scope_mismatch" }));
    expect(ctx.handle.sqlite.serialize().equals(before)).toBe(true);
  });

  it("preserves effective-owner inheritance across task and nested-project roots", () => {
    const db = ctx.handle.db;
    const a = member("A"), b = member("B");
    const project = insertTestProject(db, { title: "Project", ownerMemberId: a.id });
    const inherited = insertTestTask(db, { title: "Inherited", projectId: project.id });
    const explicit = insertTestTask(db, {
      title: "Explicit", parentTaskId: inherited.id, ownerInheritanceMode: "explicit", ownerMemberId: b.id,
    });
    const nested = insertTestProject(db, { title: "Nested", parentId: explicit.id, ownerMemberId: b.id });
    const leaf = insertTestTask(db, { title: "Leaf", projectId: nested.id });
    const none = insertTestTask(db, { title: "None", parentTaskId: leaf.id, ownerInheritanceMode: "none" });
    insertTestTask(db, { title: "Unrelated" });
    const ids = [inherited.id, explicit.id, leaf.id, none.id];
    for (const hidden of [[], [explicit.id]]) {
      const all = effectiveRepo.getEffectiveOwners(db, hidden);
      const scoped = effectiveRepo.getEffectiveOwners(db, hidden, project.id);
      expect([...scoped]).toEqual([...all].filter(([id]) => ids.includes(id)));
      expect([...effectiveRepo.getEffectiveOwners(db, hidden, explicit.id)]).toEqual([...scoped]);
    }
    const taskRoot = insertTestTask(db, {
      title: "Task root", ownerInheritanceMode: "explicit", ownerMemberId: a.id,
    });
    const taskLeaf = insertTestTask(db, { title: "Task leaf", parentTaskId: taskRoot.id });
    const taskTree = effectiveRepo.getEffectiveOwners(db, [], taskRoot.id);
    expect(taskTree.get(taskLeaf.id)).toEqual({ ownerId: a.id, ownerSource: "parent" });
    expect(taskTree.size).toBe(2);
  });

  // Offers persisted before work transfers were restricted to inheriting trees.
  function legacyOffer(entityType: "task" | "project", item: { id: number; revision: number },
    requesterMemberId: number, recipientMemberId: number) {
    return ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      entityType, workItemId: item.id, revisionAtRequest: item.revision, requesterMemberId,
      recipientMemberId, status: "pending", requestedAt: new Date().toISOString(),
    }).returning().get();
  }

  it.each(["other", "unknown", "wrong-scope"] as const)("authorizes direct creation and conversion before revision checks: %s", viewer => {
    const db = ctx.handle.db;
    const owner = member("Owner"), other = member("Other");
    const context = viewer === "wrong-scope" ? { viewerMemberId: owner.id, viewerScope: "household" as const }
      : { viewerMemberId: viewer === "other" ? other.id : null };
    const task = createTask(db, { title: "Private inbox", scope: "work", createdByMemberId: owner.id });
    const project = createProject(db, { title: "Private project", scope: "work", ownerMemberId: owner.id });
    const input = { title: "Step" };
    const before = ctx.handle.sqlite.serialize();
    const denied = (code: string, run: () => unknown) => {
      expect(run).toThrow(expect.objectContaining({ code }));
      expect(ctx.handle.sqlite.serialize().equals(before)).toBe(true);
    };
    denied("task_not_found", () => createChildTask(db, task.id, input, context));
    denied("task_not_found", () => createTask(db, { ...input, parentTaskId: task.id }, context));
    denied("project_not_found", () => createTask(db, { ...input, projectId: project.id }, context));
    for (const offset of [1, 0]) {
      const taskInput = { expectedRevision: task.revision + offset, steps: [input] };
      const projectInput = { expectedRevision: project.revision + offset, steps: [input] };
      denied("task_not_found", () => createTaskStepBatchForTask(db, task.id, taskInput, context));
      denied("project_not_found", () => createTaskStepBatchForProject(db, project.id, projectInput, context));
      denied("task_not_found", () => convertTaskToStory(db, task.id, { status: "backlog", expectedRevision: taskInput.expectedRevision }, context));
      denied("project_not_found", () => convertStoryToTask(db, project.id, projectInput, context));
    }
  });

  it.each(["task", "project"] as const)("rejects moving a shared %s under a durable-private parent before trigger propagation", role => {
    const db = ctx.handle.db;
    const owner = member("Owner");
    const parent = role === "task"
      ? insertTestTask(db, { title: "Private", privacyOwnerMemberId: owner.id })
      : insertTestProject(db, { title: "Private", privacyOwnerMemberId: owner.id });
    const root = role === "task" ? createTask(db, { title: "Shared", status: "actionable" }) : createProject(db, { title: "Shared" });
    const child = createTask(db, { title: "Shared child", ...(role === "task" ? { parentTaskId: root.id } : { projectId: root.id }) });
    const before = ctx.handle.sqlite.serialize();
    const context = { viewerMemberId: owner.id };
    expect(() => role === "task"
      ? moveTask(db, root.id, { parentTaskId: parent.id, expectedRevision: root.revision }, context)
      : moveProject(db, root.id, { parentId: parent.id, expectedRevision: root.revision,
        expectedHierarchyRevisions: [parent, root, child].map(({ id, revision }) => ({ id, revision })) }, context))
      .toThrow(expect.objectContaining({ code: "scope_mismatch" }));
    expect(ctx.handle.sqlite.serialize().equals(before)).toBe(true);
  });

  it.each(["task", "project"] as const)("rejects ownerless work %s roots and detects stored ones", role => {
    const db = ctx.handle.db;
    const owner = member("Owner");
    const input = { title: "Ownerless", scope: "work" as const };
    const before = ctx.handle.sqlite.serialize();
    expect(() => role === "task"
      ? createTask(db, { ...input, createdByMemberId: owner.id, ownerInheritanceMode: "none" })
      : createProject(db, input)).toThrow(expect.objectContaining({ code: "scope_mismatch" }));
    expect(ctx.handle.sqlite.serialize().equals(before)).toBe(true);
    if (role === "task") insertTestTask(db, input);
    else insertTestProject(db, input);
    expect(hasMixedPrivacy(db)).toBe(true);
  });

  it("rejects mixed creation, inheritance overrides and scope changes atomically through HTTP", async () => {
    const a = member("A");
    const b = member("B");
    const headers = { [ACTIVITY_ACTOR_HEADER]: String(a.id) };
    const post = (url: string, payload: object) => ctx.app.inject({ method: "POST", url, payload, headers });
    const snapshot = () => ({
      items: ctx.handle.db.select().from(schema.workItems).all(),
      activity: ctx.handle.db.select().from(schema.activityEvents).all(),
      notifications: ctx.handle.db.select().from(schema.notificationEvents).all(),
    });
    const project = (await post("/api/projects", { title: "Work", scope: "work" })).json();
    const child = (await post("/api/tasks", { title: "Inherited", projectId: project.id })).json();
    const step = (await post(`/api/tasks/${child.id}/children`, { title: "Step" })).json();
    expect(step.effectiveOwnerId).toBe(a.id);
    const delegated = { ownerInheritanceMode: "explicit", ownerMemberId: b.id };
    const shared = (await post("/api/tasks", { title: "Shared", status: "actionable" })).json();
    const other = await post(`/api/tasks/${shared.id}/children`, { title: "Delegated", ...delegated });
    expect(other.json().effectiveOwnerId).toBe(b.id);
    const before = snapshot();
    for (const [method, url, payload] of [
      ["POST", "/api/projects", { title: "Nested", parentId: project.id, ownerMemberId: b.id }],
      ["POST", `/api/tasks/${child.id}/children`, { title: "Mixed", ...delegated }],
      ["PATCH", `/api/tasks/${step.id}`, { expectedRevision: step.revision, ownerInheritanceMode: "none" }],
      ["PATCH", `/api/tasks/${shared.id}`, { expectedRevision: shared.revision, scope: "work" }],
    ] as const) {
      const response = await ctx.app.inject({ method, url, payload, headers });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error.code).toBe("scope_mismatch");
      expect(snapshot()).toEqual(before);
    }
  });

  it.each(["task", "project", "activate"])("rolls back a %s command that would remove the viewer's private access", async command => {
    const a = member("A"), b = member("B");
    const db = ctx.handle.db;
    const root = command === "task"
      ? createTask(db, { title: "Root", status: "actionable", scope: "work", createdByMemberId: a.id })
      : createProject(db, { title: "Root", scope: "work", ownerMemberId: a.id });
    createTask(db, { title: "Inherited", ...(command === "task" ? { parentTaskId: root.id } : { projectId: root.id }) });
    const before = db.select().from(schema.workItems).all();
    const response = await ctx.app.inject({
      method: command === "activate" ? "POST" : "PATCH",
      url: `/api/${command === "task" ? "tasks" : "projects"}/${root.id}${command === "activate" ? "/activate" : ""}`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(a.id) },
      payload: { expectedRevision: root.revision, ownerMemberId: b.id },
    });
    expect(db.select().from(schema.workItems).all()).toEqual(before);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe("scope_mismatch");
  });

  it("rejects conflicting private successors without changing sibling positions", async () => {
    const a = member("A"), b = member("B");
    const db = ctx.handle.db;
    const predecessor = createTask(db, { title: "Start", scope: "work", createdByMemberId: a.id });
    createTask(db, { title: "Later", scope: "work", createdByMemberId: a.id });
    const before = db.select().from(schema.workItems).all();
    const post = (payload: object) => ctx.app.inject({
      method: "POST", url: `/api/tasks/${predecessor.id}/successors`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(a.id) }, payload: { title: "Next", ...payload },
    });
    const response = await post({ ownerMemberId: b.id, ownerInheritanceMode: "explicit" });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe("scope_mismatch");
    expect(db.select().from(schema.workItems).all()).toEqual(before);
    expect((await post({})).json().effectiveOwnerId).toBe(a.id);
  });

  it("rejects conflicting durable owners before SQLite propagates privacy", () => {
    const db = ctx.handle.db;
    const source = insertTestTask(db, { title: "Private", privacyOwnerMemberId: member("A").id });
    const target = insertTestTask(db, { title: "Other", privacyOwnerMemberId: member("B").id });
    const before = db.select().from(schema.workItems).all();
    expect(() => moveTask(db, source.id, { parentTaskId: target.id, expectedRevision: source.revision }))
      .toThrow(expect.objectContaining({ code: "scope_mismatch" }));
    expect(db.select().from(schema.workItems).all()).toEqual(before);
  });

  it("does not acquire another work owner's tree by moving an inherited branch", () => {
    const db = ctx.handle.db;
    const a = member("A");
    const b = member("B");
    const source = createProject(db, { title: "Source", scope: "work", ownerMemberId: a.id });
    const destination = createProject(db, { title: "Destination", scope: "work", ownerMemberId: b.id });
    const child = createTask(db, { title: "Inherited", projectId: source.id });
    const leaf = createChildTask(db, child.id, { title: "Leaf" });
    const before = db.select().from(schema.workItems).all();
    expect(() => moveTask(db, child.id, { projectId: destination.id, expectedRevision: child.revision }))
      .toThrow(expect.objectContaining({ code: "scope_mismatch" }));
    expect(db.select().from(schema.workItems).all()).toEqual(before);
    expect(effectiveOwnerId(db, leaf.id)).toBe(a.id);
  });

  it("checks mixed ancestry without modifying or revealing a legacy branch", async () => {
    const db = ctx.handle.db;
    const a = member("A");
    const b = member("B");
    const root = createTask(db, { title: "Root", scope: "work", createdByMemberId: a.id });
    const child = createChildTask(db, root.id, { title: "Inherited" });
    expect(hasMixedPrivacy(db)).toBe(false);
    const hidden = insertTestProject(db, { title: "Inaccessible", parentId: child.id, scope: "work", ownerMemberId: b.id });
    const before = db.select().from(schema.workItems).all();
    expect(hasMixedPrivacy(db)).toBe(true);
    const headers = { [ACTIVITY_ACTOR_HEADER]: String(a.id) };
    const current = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${root.id}`, headers })).json();
    for (const response of [
      await ctx.app.inject({ method: "DELETE", url: `/api/tasks/${root.id}`, headers }),
      await ctx.app.inject({ method: "PATCH", url: `/api/tasks/${root.id}`, headers,
        payload: { scope: "household", expectedRevision: current.revision } }),
      await ctx.app.inject({ method: "POST", url: `/api/tasks/${root.id}/convert-to-story`, headers,
        payload: { status: "backlog", expectedRevision: current.revision } }),
    ]) {
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error).toEqual({ code: "scope_mismatch", message: expect.any(String) });
      expect(response.body).not.toContain(hidden.title);
      expect(db.select().from(schema.workItems).all()).toEqual(before);
    }
    const unrelated = createTask(db, { title: "Unrelated" });
    expect(createChildTask(db, unrelated.id, { title: "Shared" }).scope).toBe("household");
  });

  it("defaults every new root task/project to household scope", () => {
    const task = createTask(ctx.handle.db, { title: "Wäsche" });
    const project = createProject(ctx.handle.db, { title: "Umzug" });
    expect(task.scope).toBe("household");
    expect(project.scope).toBe("household");
  });

  it("inherits scope from the parent for child tasks and nested projects, ignoring an explicit override", () => {
    const anna = member("Anna");
    const workProject = createProject(ctx.handle.db, {
      title: "Onboarding",
      scope: "work",
      ownerMemberId: anna.id,
    });
    const childTask = createTask(ctx.handle.db, {
      title: "Slides vorbereiten",
      projectId: workProject.id,
      // explicit override on a non-root create must be ignored
      scope: "household",
    });
    expect(childTask.scope).toBe("work");

    const grandchild = createChildTask(ctx.handle.db, childTask.id, {
      title: "Folie 3 überarbeiten",
    });
    expect(grandchild.scope).toBe("work");

    const nestedProject = createProject(ctx.handle.db, {
      title: "Teilprojekt",
      parentId: workProject.id,
    });
    expect(nestedProject.scope).toBe("work");
  });

  it("auto-assigns the creating member as owner for a root work item with no explicit owner", () => {
    const ben = member("Ben");
    const task = createTask(ctx.handle.db, {
      title: "Vertrag prüfen",
      scope: "work",
      createdByMemberId: ben.id,
    });
    expect(task.ownerMemberId).toBe(ben.id);

    const project = createProject(ctx.handle.db, {
      title: "Freelance-Projekt",
      scope: "work",
    }, { actorMemberId: ben.id });
    expect(project.ownerMemberId).toBe(ben.id);
  });

  it("rejects moving a task across a household/work scope boundary", () => {
    const householdProject = createProject(ctx.handle.db, { title: "Haushalt" });
    const workProject = createProject(ctx.handle.db, {
      title: "Arbeit",
      scope: "work",
      ownerMemberId: member("Owner").id,
    });
    const task = createTask(ctx.handle.db, {
      title: "Haushaltsaufgabe",
      projectId: householdProject.id,
    });

    expect(() =>
      moveTask(ctx.handle.db, task.id, {
        projectId: workProject.id,
        parentTaskId: null,
        expectedRevision: task.revision,
      }),
    ).toThrow(
      expect.objectContaining({ code: "scope_mismatch" }),
    );
  });

  it("preserves scope across task<->story role conversion", () => {
    const anna = member("Anna");
    const workTask = createTask(ctx.handle.db, {
      title: "Kundenprojekt starten",
      scope: "work",
      createdByMemberId: anna.id,
    });
    const converted = convertTaskToStory(ctx.handle.db, workTask.id, {
      status: "backlog",
    });
    expect(converted.scope).toBe("work");

    const backToTask = convertStoryToTask(ctx.handle.db, converted.id, {});
    expect(backToTask.scope).toBe("work");
  });

  it("only allows editing scope on a root item, cascading to the whole subtree and auto-assigning an owner", () => {
    const anna = member("Anna");
    const project = createProject(ctx.handle.db, { title: "Projekt" });
    const task = createTask(ctx.handle.db, {
      title: "Aufgabe",
      projectId: project.id,
    });
    const subtask = createChildTask(ctx.handle.db, task.id, {
      title: "Teilaufgabe",
    });

    expect(() =>
      updateTask(ctx.handle.db, task.id, {
        scope: "work",
        expectedRevision: task.revision,
      }),
    ).toThrow(expect.objectContaining({ code: "scope_edit_root_only" }));

    updateProject(
      ctx.handle.db,
      project.id,
      { scope: "work", expectedRevision: project.revision },
      { actorMemberId: anna.id },
    );

    const reloadedProject = ctx.handle.db
      .select()
      .from(schema.workItems)
      .all()
      .find((row) => row.id === project.id)!;
    expect(reloadedProject.scope).toBe("work");
    expect(reloadedProject.ownerMemberId).toBe(anna.id);

    const reloadedTask = ctx.handle.db
      .select()
      .from(schema.workItems)
      .all()
      .find((row) => row.id === task.id)!;
    const reloadedSubtask = ctx.handle.db
      .select()
      .from(schema.workItems)
      .all()
      .find((row) => row.id === subtask.id)!;
    expect(reloadedTask.scope).toBe("work");
    expect(reloadedSubtask.scope).toBe("work");
  });

  it("cascades scope on a root task while preserving inherited and explicit descendant ownership", () => {
    const anna = member("Anna");
    const ben = member("Ben");
    const root = createTask(ctx.handle.db, {
      title: "Arbeitsaufgabe",
      scope: "work",
      ownerMemberId: anna.id,
      ownerInheritanceMode: "explicit",
    });
    const inherited = createChildTask(ctx.handle.db, root.id, {
      title: "Geerbte Unteraufgabe",
    });
    const explicit = createChildTask(ctx.handle.db, root.id, {
      title: "Eigene Unteraufgabe",
      ownerMemberId: anna.id,
      ownerInheritanceMode: "explicit",
    });
    const nested = insertTestProject(ctx.handle.db, {
      title: "Arbeits-Backlog unter Aufgabe",
      parentId: root.id,
      scope: "work",
      status: "backlog",
      ownerMemberId: anna.id,
    });
    const nestedInheritedTask = createTask(ctx.handle.db, {
      title: "Geerbte Aufgabe im verschachtelten Backlog",
      projectId: nested.id,
      scope: "work",
      ownerInheritanceMode: "inherit",
    });
    const nestedProjectOffer = legacyOffer("project", nested, anna.id, ben.id);
    const nestedTaskOffer = legacyOffer("task", nestedInheritedTask, anna.id, ben.id);
    const currentRoot = ctx.handle.db
      .select()
      .from(schema.workItems)
      .where(eq(schema.workItems.id, root.id))
      .get()!;
    const rootOffer = legacyOffer("task", currentRoot, anna.id, ben.id);

    updateTask(
      ctx.handle.db,
      root.id,
      { scope: "household", expectedRevision: currentRoot.revision },
      { actorMemberId: anna.id, viewerMemberId: anna.id },
    );

    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, root.id)).get()?.scope).toBe("household");
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, inherited.id)).get()?.scope).toBe("household");
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, explicit.id)).get()?.scope).toBe("household");
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, nested.id)).get()?.scope).toBe("household");
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, nested.id)).get()?.ownerMemberId).toBeNull();
    expect(effectiveOwnerId(ctx.handle.db, inherited.id)).toBe(anna.id);
    expect(effectiveOwnerId(ctx.handle.db, explicit.id)).toBe(anna.id);
    expect(effectiveOwnerId(ctx.handle.db, nestedInheritedTask.id)).toBeNull();
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, nestedProjectOffer.id)).get()?.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, nestedTaskOffer.id)).get()?.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, rootOffer.id)).get()?.status).toBe("pending");

    const householdRoot = ctx.handle.db
      .select()
      .from(schema.workItems)
      .where(eq(schema.workItems.id, root.id))
      .get()!;
    expect(() => updateTask(
      ctx.handle.db,
      root.id,
      { scope: "work", expectedRevision: householdRoot.revision },
      { actorMemberId: anna.id, viewerMemberId: anna.id },
    )).toThrow(expect.objectContaining({ code: "scope_mismatch" }));
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, root.id)).get()).toEqual(householdRoot);
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, nested.id)).get()?.scope).toBe("household");
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, nested.id)).get()?.ownerMemberId).toBeNull();
    expect(effectiveOwnerId(ctx.handle.db, explicit.id)).toBe(anna.id);
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, nestedProjectOffer.id)).get()?.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, nestedTaskOffer.id)).get()?.status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, rootOffer.id)).get()?.status).toBe("pending");
  });

  it("keeps passive handoff history and adds only still-outstanding latest outgoing declines", () => {
    const viewer = member("Viewer");
    const previousParticipant = member("Previous participant");
    const currentParticipant = member("Current participant");
    const anotherParticipant = member("Another participant");
    const privateOwner = member("Private owner");
    const handoff = (
      workItemId: number,
      requesterMemberId: number,
      recipientMemberId: number,
      requestedAt: string,
      status: "accepted" | "declined" = "declined",
    ) => ctx.handle.db.insert(schema.responsibilityHandoffs).values({
      workItemId,
      entityType: "task",
      requesterMemberId,
      recipientMemberId,
      status,
      requestedAt,
      resolvedAt: requestedAt,
      revisionAtRequest: 1,
    }).returning().get();

    const outstandingTask = insertTestTask(ctx.handle.db, {
      title: "Still mine",
      ownerMemberId: viewer.id,
      ownerInheritanceMode: "explicit",
    });
    const oldOutstanding = handoff(outstandingTask.id, viewer.id, previousParticipant.id, "2035-01-01T00:00:00.000Z");
    const acknowledgedTask = insertTestTask(ctx.handle.db, {
      title: "Already acknowledged",
      ownerMemberId: viewer.id,
      ownerInheritanceMode: "explicit",
    });
    const acknowledged = handoff(acknowledgedTask.id, viewer.id, previousParticipant.id, "2035-01-01T00:00:00.000Z");
    ctx.handle.db.update(schema.responsibilityHandoffs)
      .set({ attentionAcknowledgedAt: "2035-01-02T00:00:00.000Z" })
      .where(eq(schema.responsibilityHandoffs.id, acknowledged.id)).run();
    const recentOutstandingTask = insertTestTask(ctx.handle.db, {
      title: "Recent declined handoff",
      ownerMemberId: viewer.id,
      ownerInheritanceMode: "explicit",
    });
    const recentOutstanding = handoff(recentOutstandingTask.id, viewer.id, previousParticipant.id, "2035-03-03T00:00:00.000Z");

    const replacedTask = insertTestTask(ctx.handle.db, {
      title: "Still mine after another handoff",
      ownerMemberId: viewer.id,
      ownerInheritanceMode: "explicit",
    });
    const passiveHistory = handoff(replacedTask.id, viewer.id, previousParticipant.id, "2035-03-01T00:00:00.000Z");
    handoff(replacedTask.id, currentParticipant.id, anotherParticipant.id, "2035-03-01T00:00:00.000Z", "accepted");

    const wrongOwnerTask = insertTestTask(ctx.handle.db, {
      title: "No longer mine",
      ownerMemberId: currentParticipant.id,
      ownerInheritanceMode: "explicit",
    });
    const wrongOwner = handoff(wrongOwnerTask.id, viewer.id, previousParticipant.id, "2035-01-02T00:00:00.000Z");
    const completedTask = insertTestTask(ctx.handle.db, {
      title: "Already closed",
      status: "done",
      ownerMemberId: viewer.id,
      ownerInheritanceMode: "explicit",
    });
    const closed = handoff(completedTask.id, viewer.id, previousParticipant.id, "2035-01-03T00:00:00.000Z");
    const supersededTask = insertTestTask(ctx.handle.db, {
      title: "Newer offer exists",
      ownerMemberId: viewer.id,
      ownerInheritanceMode: "explicit",
    });
    const superseded = handoff(supersededTask.id, viewer.id, previousParticipant.id, "2035-01-04T00:00:00.000Z");
    handoff(supersededTask.id, currentParticipant.id, anotherParticipant.id, "2035-01-05T00:00:00.000Z", "accepted");
    const missingItem = handoff(90_002, viewer.id, previousParticipant.id, "2035-01-06T00:00:00.000Z");
    const privateTask = insertTestTask(ctx.handle.db, {
      title: "Private work title",
      scope: "work",
      ownerMemberId: privateOwner.id,
      ownerInheritanceMode: "explicit",
    });
    const privateHistory = handoff(privateTask.id, viewer.id, previousParticipant.id, "2035-03-02T00:00:00.000Z");

    const boundedHistory = Array.from({ length: 101 }, (_, index) =>
      handoff(91_000 + index, viewer.id, previousParticipant.id, "2035-02-01T00:00:00.000Z"));

    const result = listResponsibilityHandoffs(ctx.handle.db, { actorMemberId: viewer.id });
    expect(result).toHaveLength(101);
    expect(result.filter((row) => row.id === recentOutstanding.id)).toHaveLength(1);
    expect(result.find((row) => row.id === oldOutstanding.id)).toMatchObject({
      needsAttention: true,
      item: { title: "Still mine" },
    });
    expect(result.find((row) => row.id === passiveHistory.id)).toMatchObject({
      needsAttention: false,
      item: { title: "Still mine after another handoff" },
    });
    expect(result.some((row) => row.id === wrongOwner.id)).toBe(false);
    expect(result.some((row) => row.id === acknowledged.id)).toBe(false);
    expect(result.some((row) => row.id === closed.id)).toBe(false);
    expect(result.some((row) => row.id === superseded.id)).toBe(false);
    expect(result.some((row) => row.id === missingItem.id)).toBe(false);
    expect(result.find((row) => row.id === privateHistory.id)).toMatchObject({ item: null });
    const tiedRows = result.filter((row) => row.requestedAt === "2035-02-01T00:00:00.000Z");
    expect(tiedRows.map((row) => row.id)).toEqual([...tiedRows].map((row) => row.id).sort((a, b) => b - a));
    expect(result.some((row) => row.id === boundedHistory[0]!.id)).toBe(false);
    expect(result.some((row) => row.id === boundedHistory.at(-1)!.id)).toBe(true);
    expect(result.map((row) => [row.requestedAt, row.id])).toEqual([...result]
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt) || b.id - a.id)
      .map((row) => [row.requestedAt, row.id]));
  });

  it("clears nested work-backlog ownership and descendant handoffs when a root project becomes household", () => {
    const anna = member("Anna");
    const ben = member("Ben");
    const root = createProject(ctx.handle.db, {
      title: "Arbeit",
      scope: "work",
      ownerMemberId: anna.id,
    });
    createTask(ctx.handle.db, {
      title: "Aktiver Nächster Schritt",
      projectId: root.id,
      scope: "work",
      status: "actionable",
      ownerInheritanceMode: "inherit",
    });
    const activated = activateProject(ctx.handle.db, root.id, {
      ownerMemberId: anna.id,
      expectedRevision: root.revision,
      nextActionTitle: "Aktiver Nächster Schritt",
    }, { actorMemberId: anna.id, viewerMemberId: anna.id });
    const rootOffer = offerResponsibility(
      ctx.handle.db,
      "project",
      root.id,
      ben.id,
      activated.revision,
      { actorMemberId: anna.id },
    );
    const nested = createProject(ctx.handle.db, {
      title: "Arbeits-Backlog",
      parentId: root.id,
      scope: "work",
      status: "backlog",
      ownerMemberId: anna.id,
    });
    const inheritedTask = createTask(ctx.handle.db, {
      title: "Geerbte Projektaufgabe",
      projectId: nested.id,
      scope: "work",
      ownerInheritanceMode: "inherit",
    });
    const explicitTask = createTask(ctx.handle.db, {
      title: "Explizite Projektaufgabe",
      projectId: nested.id,
      scope: "work",
      ownerMemberId: anna.id,
      ownerInheritanceMode: "explicit",
    });
    const nestedProjectOffer = legacyOffer("project", nested, anna.id, ben.id);
    const inheritedTaskOffer = legacyOffer("task", inheritedTask, anna.id, ben.id);
    const explicitTaskOffer = legacyOffer("task", explicitTask, anna.id, ben.id);
    updateProject(
      ctx.handle.db,
      root.id,
      { scope: "household", expectedRevision: activated.revision },
      { actorMemberId: anna.id, viewerMemberId: anna.id },
    );

    const reloadedNested = ctx.handle.db
      .select()
      .from(schema.workItems)
      .where(eq(schema.workItems.id, nested.id))
      .get();
    expect(reloadedNested?.scope).toBe("household");
    expect(reloadedNested?.ownerMemberId).toBeNull();
    expect(effectiveOwnerId(ctx.handle.db, inheritedTask.id)).toBeNull();
    expect(effectiveOwnerId(ctx.handle.db, explicitTask.id)).toBe(anna.id);
    expect(
      ctx.handle.db
        .select()
        .from(schema.responsibilityHandoffs)
        .where(eq(schema.responsibilityHandoffs.id, nestedProjectOffer.id))
        .get()
        ?.status,
    ).toBe("stale");
    expect(
      ctx.handle.db
        .select()
        .from(schema.responsibilityHandoffs)
        .where(eq(schema.responsibilityHandoffs.id, inheritedTaskOffer.id))
        .get()
        ?.status,
    ).toBe("stale");
    expect(
      ctx.handle.db
        .select()
        .from(schema.responsibilityHandoffs)
        .where(eq(schema.responsibilityHandoffs.id, explicitTaskOffer.id))
        .get()
        ?.status,
    ).toBe("pending");
    expect(
      ctx.handle.db
        .select()
        .from(schema.responsibilityHandoffs)
        .where(eq(schema.responsibilityHandoffs.id, rootOffer.id))
        .get()
        ?.status,
    ).toBe("pending");

    const householdRoot = ctx.handle.db
      .select()
      .from(schema.workItems)
      .where(eq(schema.workItems.id, root.id))
      .get()!;
    expect(() => updateProject(
      ctx.handle.db,
      root.id,
      { scope: "work", expectedRevision: householdRoot.revision },
      { actorMemberId: anna.id, viewerMemberId: anna.id },
    )).toThrow(expect.objectContaining({ code: "scope_mismatch" }));
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, root.id)).get()).toEqual(householdRoot);
    expect(
      ctx.handle.db
        .select()
        .from(schema.workItems)
        .where(eq(schema.workItems.id, nested.id))
        .get()
        ?.ownerMemberId,
    ).toBeNull();
    expect(effectiveOwnerId(ctx.handle.db, explicitTask.id)).toBe(anna.id);
    expect(
      ctx.handle.db
        .select()
        .from(schema.responsibilityHandoffs)
        .where(eq(schema.responsibilityHandoffs.id, nestedProjectOffer.id))
        .get()
        ?.status,
    ).toBe("stale");
    expect(
      ctx.handle.db
        .select()
        .from(schema.responsibilityHandoffs)
        .where(eq(schema.responsibilityHandoffs.id, inheritedTaskOffer.id))
        .get()
        ?.status,
    ).toBe("stale");
    expect(
      ctx.handle.db
        .select()
        .from(schema.responsibilityHandoffs)
        .where(eq(schema.responsibilityHandoffs.id, explicitTaskOffer.id))
        .get()
        ?.status,
    ).toBe("pending");
    expect(
      ctx.handle.db
        .select()
        .from(schema.responsibilityHandoffs)
        .where(eq(schema.responsibilityHandoffs.id, rootOffer.id))
        .get()
        ?.status,
    ).toBe("pending");
  });

  it("hides a work item from other members but keeps it visible to its owner across list/aggregate endpoints", async () => {
    const anna = await ctx.app
      .inject({ method: "POST", url: "/api/members", payload: { name: "Anna", color: "#111111" } })
      .then((res) => res.json());
    const ben = await ctx.app
      .inject({ method: "POST", url: "/api/members", payload: { name: "Ben", color: "#222222" } })
      .then((res) => res.json());

    const workTask = createTask(ctx.handle.db, {
      title: "Geheimes Arbeitsprojekt",
      status: "actionable",
      scope: "work",
      createdByMemberId: anna.id,
    });

    const forOwner = await ctx.app.inject({
      method: "GET",
      url: `/api/tasks/${workTask.id}`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(anna.id) },
    });
    expect(forOwner.statusCode).toBe(200);

    const forOther = await ctx.app.inject({
      method: "GET",
      url: `/api/tasks/${workTask.id}`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(ben.id) },
    });
    expect(forOther.statusCode).toBe(404);

    const projectsForOther = await ctx.app.inject({ method: "GET", url: "/api/projects" });
    expect(projectsForOther.statusCode).toBe(200);

    const searchForOther = await ctx.app.inject({
      method: "GET",
      url: `/api/search?text=${encodeURIComponent("Geheimes")}`,
    });
    expect(searchForOther.json() as unknown[]).toHaveLength(0);

    const searchForOwner = await ctx.app.inject({
      method: "GET",
      url: `/api/search?text=${encodeURIComponent("Geheimes")}`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(anna.id) },
    });
    expect(
      (searchForOwner.json() as Array<{ title: string }>).map((task) => task.title),
    ).toContain("Geheimes Arbeitsprojekt");


    const agendaForOther = await ctx.app.inject({
      method: "GET",
      url: `/api/agenda/today?scope=work&memberId=${ben.id}`,
    });
    const otherTitles = [
      ...agendaForOther.json().shared,
      ...agendaForOther.json().unscheduled,
    ].map((task: { title: string }) => task.title);
    expect(otherTitles).not.toContain("Geheimes Arbeitsprojekt");

    const agendaForOwner = await ctx.app.inject({
      method: "GET",
      url: `/api/agenda/today?scope=work&memberId=${anna.id}`,
    });
    const ownTitles = [
      ...agendaForOwner.json().shared,
      ...agendaForOwner.json().unscheduled,
    ].map((task: { title: string }) => task.title);
    expect(ownTitles).toContain("Geheimes Arbeitsprojekt");
  });

  it("requires a resolvable member for the work agenda scope", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/agenda/today?scope=work",
    });
    expect(res.statusCode).toBe(400);
  });

  it("never mixes a work item into the household (mine/all) agenda view", async () => {
    const anna = await ctx.app
      .inject({ method: "POST", url: "/api/members", payload: { name: "Anna", color: "#111111" } })
      .then((res) => res.json());
    createTask(ctx.handle.db, {
      title: "Arbeitsaufgabe",
      status: "actionable",
      scope: "work",
      createdByMemberId: anna.id,
    });

    const householdAgenda = await ctx.app.inject({
      method: "GET",
      url: `/api/agenda/today?scope=mine&memberId=${anna.id}`,
    });
    const titles = [
      ...householdAgenda.json().shared,
      ...householdAgenda.json().unscheduled,
    ].map((task: { title: string }) => task.title);
    expect(titles).not.toContain("Arbeitsaufgabe");
  });

  it("never contributes to household points/gamification", () => {
    const anna = member("Anna");
    const workTask = createTask(ctx.handle.db, {
      title: "Bezahlter Auftrag",
      status: "actionable",
      scope: "work",
      ownerMemberId: anna.id,
      ownerInheritanceMode: "explicit",
    });

    completeTask(ctx.handle.db, workTask.id, undefined, {
      actorMemberId: anna.id,
    });

    expect(getContributionSummary(ctx.handle.db).sharedTotal).toBe(0);
    expect(
      ctx.handle.db.select().from(schema.contributionEvents).all(),
    ).toHaveLength(0);
  });

  it("hides a captured work item from other members but keeps it visible to its owner in /api/inbox", async () => {
    const anna = await ctx.app
      .inject({ method: "POST", url: "/api/members", payload: { name: "Anna", color: "#111111" } })
      .then((res) => res.json());
    const ben = await ctx.app
      .inject({ method: "POST", url: "/api/members", payload: { name: "Ben", color: "#222222" } })
      .then((res) => res.json());

    const capturedWork = createTask(ctx.handle.db, {
      title: "Erfasste Arbeitsaufgabe",
      status: "captured",
      scope: "work",
      createdByMemberId: anna.id,
    });

    const householdDefault = await ctx.app.inject({ method: "GET", url: "/api/inbox" });
    expect(
      (householdDefault.json() as Array<{ id: number }>).map((task) => task.id),
    ).not.toContain(capturedWork.id);

    const forOther = await ctx.app.inject({
      method: "GET",
      url: `/api/inbox?scope=work&memberId=${ben.id}`,
    });
    expect(
      (forOther.json() as Array<{ id: number }>).map((task) => task.id),
    ).not.toContain(capturedWork.id);

    const forOwner = await ctx.app.inject({
      method: "GET",
      url: `/api/inbox?scope=work&memberId=${anna.id}`,
    });
    expect(
      (forOwner.json() as Array<{ id: number }>).map((task) => task.id),
    ).toContain(capturedWork.id);

    const householdScopeForOwner = await ctx.app.inject({
      method: "GET",
      url: `/api/inbox?scope=all&memberId=${anna.id}`,
    });
    expect(
      (householdScopeForOwner.json() as Array<{ id: number }>).map(
        (task) => task.id,
      ),
    ).not.toContain(capturedWork.id);
  });

  it("requires a resolvable member for the work inbox scope", async () => {
    const res = await ctx.app.inject({
      method: "GET",
      url: "/api/inbox?scope=work",
    });
    expect(res.statusCode).toBe(400);
  });
});
