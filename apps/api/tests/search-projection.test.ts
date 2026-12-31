import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../src/db/schema.js";
import { Graph } from "../src/domain/graph.js";
import { createProject } from "../src/domain/storyCrud.js";
import { createChildTask, createTask } from "../src/domain/taskCrud.js";
import { searchTaskRecords, searchTasks } from "../src/domain/search.js";
import { ACTIVITY_ACTOR_HEADER, type SearchFilters } from "@machbar/shared";
import { closeTestContext, createTestContext, insertTestTask, type TestContext } from "./helpers.js";

describe("search task projection", () => {
  let ctx: TestContext;

  beforeEach(() => { ctx = createTestContext(); });
  afterEach(async () => { await closeTestContext(ctx); });

  it("serializes an opt-in inventory as one record per task with direct visible parents", async () => {
    const root = createTask(ctx.handle.db, { title: "Inventory root" });
    const child = createChildTask(ctx.handle.db, root.id, { title: "Inventory child" });
    const grandchild = createChildTask(ctx.handle.db, child.id, { title: "Inventory terminal" });
    ctx.handle.db.update(schema.workItems).set({ status: "done" })
      .where(eq(schema.workItems.id, grandchild.id)).run();

    const response = await ctx.app.inject({ method: "GET", url: "/api/search?includeTerminal=true&compact=true" });
    expect(response.statusCode).toBe(200);
    const tasks = response.json<Array<{ id: number; inventoryParentId: number | null; children: unknown[] }>>();
    expect(tasks.map(task => task.id)).toEqual(expect.arrayContaining([root.id, child.id, grandchild.id]));
    expect(tasks.find(task => task.id === root.id)).toMatchObject({ inventoryParentId: null, children: [] });
    expect(tasks.find(task => task.id === child.id)).toMatchObject({ inventoryParentId: root.id, children: [] });
    expect(tasks.find(task => task.id === grandchild.id)).toMatchObject({ inventoryParentId: child.id, children: [] });
    expect(response.body.match(/Inventory terminal/g)).toHaveLength(1);
    const normal = (await ctx.app.inject({ method: "GET", url: "/api/search?includeTerminal=true" })).json<Array<{ id: number; children: Array<{ id: number }> }>>();
    expect(normal.find(task => task.id === root.id)?.children.map(task => task.id)).toContain(child.id);
  });

  it("does not reveal an opaque direct parent in compact search", async () => {
    const db = ctx.handle.db;
    const owner = db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get();
    const viewer = db.insert(schema.members).values({ name: "Viewer", color: "#654321" }).returning().get();
    const hidden = db.insert(schema.workItems).values({
      role: "task", title: "Hidden parent", status: "backlog", scope: "work", ownerMemberId: owner.id,
      ownerInheritanceMode: "explicit",
    }).returning().get();
    const child = db.insert(schema.workItems).values({
      role: "task", title: "Visible child", status: "active", parentId: hidden.id, scope: "household",
    }).returning().get();
    const read = async () => {
      const response = await ctx.app.inject({
        method: "GET", url: "/api/search?includeTerminal=true&compact=true",
        headers: { [ACTIVITY_ACTOR_HEADER]: String(viewer.id) },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain("Hidden parent");
      return response.json<Array<{ id: number; inventoryParentId: number | null; effectivelyDeferred: boolean | null }>>();
    };
    const deferred = await read();
    expect(deferred.some(task => task.id === hidden.id)).toBe(false);
    expect(deferred.find(task => task.id === child.id)).toMatchObject({
      inventoryParentId: null, effectivelyDeferred: null,
    });
    db.update(schema.workItems).set({ status: "active" }).where(eq(schema.workItems.id, hidden.id)).run();
    expect(await read()).toEqual(deferred);
  });

  it("omits unauthorized children but includes them for their owner", async () => {
    const db = ctx.handle.db;
    const owner = db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get();
    const other = db.insert(schema.members).values({ name: "Other", color: "#654321" }).returning().get();
    const parent = createTask(db, { title: "Public parent" });
    const hidden = db.insert(schema.workItems).values({
      role: "task", title: "Hidden child", status: "done", parentId: parent.id,
      scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit",
    }).returning().get();
    const read = async (viewer: number) => {
      const response = await ctx.app.inject({
        method: "GET", url: "/api/search?includeTerminal=true&compact=true",
        headers: { [ACTIVITY_ACTOR_HEADER]: String(viewer) },
      });
      expect(response.statusCode).toBe(200);
      return response.json<Array<{ id: number; inventoryParentId: number | null; children: unknown[] }>>();
    };
    const otherResults = await read(other.id);
    expect(otherResults.some(task => task.id === hidden.id)).toBe(false);
    expect(JSON.stringify(otherResults)).not.toContain("Hidden child");
    const ownerResults = await read(owner.id);
    expect(ownerResults.find(task => task.id === hidden.id)).toMatchObject({
      inventoryParentId: parent.id, children: [],
    });
  });

  it("matches the full Graph search projection for filters, inheritance, hierarchy, terminal work, and viewers", async () => {
    const member = (name: string) => ctx.handle.db.insert(schema.members)
      .values({ name, color: "#334455" }).returning().get();
    const alice = member("Search Alice");
    const bob = member("Search Bob");
    const inheritedTag = (await ctx.app.inject({ method: "POST", url: "/api/tags", payload: { name: "Inherited search" } })).json<{ id: number }>();
    const explicitTag = (await ctx.app.inject({ method: "POST", url: "/api/tags", payload: { name: "Explicit search" } })).json<{ id: number }>();

    const ownedProject = createProject(ctx.handle.db, {
      title: "Private inherited project", scope: "work", ownerMemberId: alice.id,
      tagIds: [inheritedTag.id],
    });
    const root = createTask(ctx.handle.db, {
      projectId: ownedProject.id, title: "Öl Werkzeug reparieren", notes: "Ordnungsamt Termin vorbereiten",
    });
    const explicitChild = createChildTask(ctx.handle.db, root.id, {
      title: "Werkzeug Kind erledigen", notes: "Kellerkran prüfen",
    });
    const disabledGrandchild = createChildTask(ctx.handle.db, explicitChild.id, {
      title: "Werkzeug ohne Besitzer", notes: "Kellerkran Ersatzteil",
    });
    ctx.handle.db.update(schema.workItems).set({ ownerMemberId: bob.id, ownerInheritanceMode: "explicit" })
      .where(eq(schema.workItems.id, explicitChild.id)).run();
    ctx.handle.db.insert(schema.workItemTags).values({ workItemId: explicitChild.id, tagId: explicitTag.id }).run();
    ctx.handle.db.update(schema.workItems).set({ ownerMemberId: null, ownerInheritanceMode: "none" })
      .where(eq(schema.workItems.id, disabledGrandchild.id)).run();
    ctx.handle.db.insert(schema.taskExcludedTags).values({ taskId: disabledGrandchild.id, tagId: inheritedTag.id }).run();
    ctx.handle.db.update(schema.workItems).set({ status: "done" }).where(eq(schema.workItems.id, explicitChild.id)).run();

    const publicTask = createTask(ctx.handle.db, {
      title: "Werkzeug öffentliche Aufgabe", notes: "Ordnungsamt Suche",
    });
    const publicChild = createChildTask(ctx.handle.db, publicTask.id, {
      title: "Werkzeug öffentliche Teilaufgabe",
    });
    const nestedActiveProject = ctx.handle.db.insert(schema.workItems).values({
      parentId: publicTask.id,
      role: "story",
      title: "Active child project boundary",
      status: "active",
      ownerMemberId: alice.id,
      scope: "work",
    }).returning().get();
    ctx.handle.db.insert(schema.workItemTags)
      .values({ workItemId: nestedActiveProject.id, tagId: inheritedTag.id }).run();
    const nestedProjectTask = insertTestTask(ctx.handle.db, {
      scope: "work",
      ownerInheritanceMode: "inherit",
      projectId: nestedActiveProject.id,
      title: "Boundary nested task",
      status: "actionable",
    });
    const privateProject = createProject(ctx.handle.db, {
      title: "Bob private project", scope: "work", ownerMemberId: bob.id,
    });
    const bobPrivate = createTask(ctx.handle.db, { projectId: privateProject.id, title: "Werkzeug Bob confidential" });
    const alicePrivate = createTask(ctx.handle.db, { projectId: privateProject.id, title: "Werkzeug Alice private" });
    ctx.handle.db.update(schema.workItems).set({ privacyOwnerMemberId: alice.id })
      .where(eq(schema.workItems.id, alicePrivate.id)).run();

    const externalWait = createTask(ctx.handle.db, { title: "Werkzeug waiting on supplier" });
    ctx.handle.db.insert(schema.taskExternalWaits).values({ taskId: externalWait.id, waitingFor: "Supplier" }).run();
    ctx.handle.db.insert(schema.taskDependencies).values({ taskId: publicTask.id, dependsOnTaskId: externalWait.id }).run();

    const filterSets: SearchFilters[] = [
      { text: "werkzeug ordnungsamt", includeTerminal: true },
      { text: "boundary", includeTerminal: true },
      { text: "KELLERKRAN", includeTerminal: true },
      { ownerId: alice.id, includeTerminal: true },
      { projectId: nestedActiveProject.id, ownerId: alice.id, tagIds: [inheritedTag.id], includeTerminal: true },
      { ownerId: bob.id, tagIds: [inheritedTag.id], includeTerminal: true },
      { tagIds: [inheritedTag.id, explicitTag.id], includeTerminal: true },
      { blocked: true, includeTerminal: true },
      { externalWait: true, includeTerminal: true },
      { status: "done" },
      { projectId: ownedProject.id, kinds: ["action"], includeTerminal: true },
    ];

    for (const viewerId of [undefined, alice.id, bob.id]) {
      const graph = Graph.load(ctx.handle.db, undefined, viewerId);
      const projectedTasks = Graph.loadSearchTasks(ctx.handle.db, viewerId);
      for (const filters of filterSets) {
        expect(searchTaskRecords(projectedTasks, filters)).toEqual(searchTasks(graph, filters));
      }
    }

    const aliceResults = searchTaskRecords(Graph.loadSearchTasks(ctx.handle.db, alice.id), { text: "confidential" });
    expect(aliceResults.map((task) => task.id)).not.toContain(bobPrivate.id);
    expect(aliceResults.map((task) => task.title)).not.toContain("Werkzeug Bob confidential");
    expect(searchTaskRecords(Graph.loadSearchTasks(ctx.handle.db, bob.id), { text: "confidential" }).map((task) => task.id))
      .toContain(bobPrivate.id);
    const nestedAlice = searchTaskRecords(Graph.loadSearchTasks(ctx.handle.db, alice.id), {
      text: "boundary", includeTerminal: true,
    });
    expect(nestedAlice.map((task) => task.id)).toContain(nestedProjectTask.id);
    expect(nestedAlice.find((task) => task.id === nestedProjectTask.id)).toMatchObject({
      projectId: nestedActiveProject.id,
      projectTitle: "Active child project boundary",
      effectiveOwnerId: alice.id,
      effectiveTags: [expect.objectContaining({ id: inheritedTag.id })],
    });
    const nestedBob = searchTaskRecords(Graph.loadSearchTasks(ctx.handle.db, bob.id), {
      text: "boundary", includeTerminal: true,
    });
    expect(nestedBob.map((task) => task.id)).not.toContain(nestedProjectTask.id);

    const hierarchyResults = searchTaskRecords(Graph.loadSearchTasks(ctx.handle.db, alice.id), {
      text: "Werkzeug", includeTerminal: true,
    });
    const returnedRoot = hierarchyResults.find((task) => task.id === publicTask.id)!;
    expect(returnedRoot.children.map((task) => task.id)).toContain(publicChild.id);
  });
});
