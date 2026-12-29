import { describe, expect, it } from "vitest";
import { makeProject, makeTask } from "../test/fixtures";
import { selectLaterInventoryRoots } from "./laterInventory";

describe("selectLaterInventoryRoots", () => {
  it("only suppresses projects through a continuous matching mixed-role path", () => {
    const root = makeProject({ id: 201, title: "Needle root", status: "backlog" });
    const middle = {
      ...makeTask({ id: 202, title: "Needle task", projectId: root.id }),
      inventoryParentId: root.id,
    };
    const child = makeProject({ id: 203, title: "Needle child", status: "backlog", parentId: middle.id });
    const options = { query: "needle", scope: "all" as const, currentMemberId: null };
    expect(selectLaterInventoryRoots([root, child], [middle], options).projects.map(p => p.id))
      .toEqual([root.id]);
    expect(selectLaterInventoryRoots(
      [root, child], [{ ...middle, title: "Other task" }], options,
    ).projects.map(p => p.id)).toEqual([child.id, root.id]);
  });

  it("promotes a matching project across a filtered project intermediary", () => {
    const root = makeProject({ id: 211, title: "Needle root", status: "backlog" });
    const middle = makeProject({ id: 212, title: "Other story", status: "backlog", parentId: root.id });
    const child = makeProject({ id: 213, title: "Needle child", status: "backlog", parentId: middle.id });
    const inventory = selectLaterInventoryRoots([root, middle, child], [], {
      query: "needle", scope: "all", currentMemberId: null,
    });
    expect(inventory.projects.map(p => p.id)).toEqual([child.id, root.id]);
  });

  it("does not suppress projects across an out-of-scope or stale task intermediary", () => {
    const root = makeProject({ id: 221, title: "Root", status: "backlog" });
    const middle = {
      ...makeTask({ id: 222, title: "Task", projectId: root.id, effectiveOwnerId: 2 }),
      inventoryParentId: root.id,
    };
    const child = makeProject({ id: 223, title: "Child", status: "backlog", parentId: middle.id });
    expect(selectLaterInventoryRoots([root, child], [middle], {
      query: "", scope: "mine", currentMemberId: 1,
    }).projects.map(p => p.id)).toEqual([child.id, root.id]);
    expect(selectLaterInventoryRoots([root, child], [middle], {
      query: "", scope: "all", currentMemberId: 1, tasksComplete: false,
    }).projects.map(p => p.id)).toEqual([child.id, root.id]);
  });

  it("keeps active standalone tasks out and groups deferred roots without duplicating descendants", () => {
    const project = makeProject({
      id: 1,
      title: "Backlog project",
      status: "backlog",
    });
    const deferredChildProject = makeProject({
      id: 2,
      title: "Deferred child project",
      status: "active",
      parentId: project.id,
      effectivelyDeferred: true,
    });
    const deferredProjectTask = makeTask({
      id: 3,
      title: "Deferred project task",
      projectId: deferredChildProject.id,
      status: "someday",
      effectivelyDeferred: true,
    });
    const activeTask = makeTask({
      id: 4,
      title: "Available standalone task",
      status: "actionable",
      effectivelyDeferred: false,
    });
    const deferredTask = makeTask({
      id: 5,
      title: "Deferred standalone task",
      status: "someday",
      effectivelyDeferred: true,
    });

    const inventory = selectLaterInventoryRoots(
      [project, deferredChildProject],
      [deferredProjectTask, activeTask, deferredTask],
      { query: "", scope: "all", currentMemberId: null },
    );

    expect(inventory.projects.map((item) => item.id)).toEqual([project.id]);
    expect(inventory.tasks.map((item) => item.id)).toEqual([deferredTask.id]);
  });

  it("promotes a deferred child when its parent is hidden by search and leaves unknown deferral unconfirmed", () => {
    const parent = makeProject({
      id: 10,
      title: "Unmatched parent",
      status: "backlog",
    });
    const child = makeProject({
      id: 11,
      title: "Matching child",
      status: "active",
      parentId: parent.id,
      effectivelyDeferred: true,
    });
    const unknownTask = makeTask({
      id: 12,
      title: "Unknown ancestor state",
      status: "actionable",
      effectivelyDeferred: null,
    });

    const inventory = selectLaterInventoryRoots(
      [parent, child],
      [unknownTask],
      { query: "matching", scope: "all", currentMemberId: null },
    );

    expect(inventory.projects.map((item) => item.id)).toEqual([child.id]);
    expect(inventory.tasks).toEqual([]);
  });

  it("includes unassigned household tasks in mine scope but excludes other owners and private work", () => {
    const unassigned = makeTask({
      id: 20,
      title: "Unassigned household task",
      status: "someday",
      effectiveOwnerId: null,
    });
    const otherOwner = makeTask({
      id: 21,
      title: "Other owner task",
      status: "someday",
      effectiveOwnerId: 2,
    });
    const privateWork = makeTask({
      id: 22,
      title: "Private work task",
      status: "someday",
      scope: "work",
      effectiveOwnerId: 1,
    });

    const inventory = selectLaterInventoryRoots(
      [],
      [unassigned, otherOwner, privateWork],
      { query: "", scope: "mine", currentMemberId: 1 },
    );

    expect(inventory.tasks.map((item) => item.id)).toEqual([unassigned.id]);
  });

  it.each([
    ["title", "Matching project", ""],
    ["notes", "Unrelated project", "Matching project notes"],
    ["neither", "Unrelated project", "Unrelated project notes"],
  ])("keeps an explicitly searched deferred task discoverable when project %s matches", (_case, title, notes) => {
    const project = makeProject({
      id: 30,
      title,
      notes,
      status: "active",
      effectivelyDeferred: false,
    });
    const task = makeTask({
      id: 31,
      projectId: project.id,
      title: "Matching deferred task",
      status: "someday",
      effectivelyDeferred: true,
    });

    const inventory = selectLaterInventoryRoots([project], [task], {
      query: "matching",
      scope: "all",
      currentMemberId: null,
    });

    expect(inventory.tasks.map((item) => item.id)).toEqual([task.id]);
  });

  it("filters nested task rows by the same search and ownership scope as inventory roots", () => {
    const matchingChild = makeTask({
      id: 41,
      title: "Needle child",
      status: "actionable",
    });
    const otherOwnerChild = makeTask({
      id: 42,
      title: "Needle other owner",
      status: "someday",
      effectiveOwnerId: 2,
    });
    const unmatchedChild = makeTask({
      id: 43,
      title: "Unmatched child",
      status: "someday",
    });
    const root = makeTask({
      id: 40,
      title: "Needle deferred root",
      status: "someday",
      children: [matchingChild, otherOwnerChild, unmatchedChild],
    });

    const inventory = selectLaterInventoryRoots([], [root, matchingChild, otherOwnerChild, unmatchedChild], {
      query: "needle",
      scope: "mine",
      currentMemberId: 1,
    });

    expect(inventory.tasks.map((item) => item.id)).toEqual([root.id]);
    expect(inventory.tasks[0]?.children.map((item) => item.id)).toEqual([
      matchingChild.id,
    ]);
  });

  it("promotes a matching deferred task when its parent is hidden by search", () => {
    const child = makeTask({
      id: 52,
      title: "Needle child",
      parentTaskId: 51,
      status: "someday",
      effectivelyDeferred: true,
    });
    const parent = makeTask({
      id: 51,
      title: "Unmatched parent",
      status: "someday",
      children: [child],
    });

    const inventory = selectLaterInventoryRoots([], [parent, child], {
      query: "needle",
      scope: "all",
      currentMemberId: null,
    });

    expect(inventory.tasks.map((item) => item.id)).toEqual([child.id]);
  });

  it("keeps a deferred project visible beside a matching deferred task ancestor", () => {
    const task = makeTask({
      id: 60,
      title: "Needle deferred task",
      status: "someday",
    });
    const project = makeProject({
      id: 61,
      title: "Needle deferred project",
      status: "backlog",
      parentId: task.id,
    });

    const inventory = selectLaterInventoryRoots([project], [task], {
      query: "needle",
      scope: "all",
      currentMemberId: null,
    });

    expect(inventory.projects.map((item) => item.id)).toEqual([project.id]);
    expect(inventory.tasks.map((item) => item.id)).toEqual([task.id]);
  });

  it("keeps a visible deferred project when its task ancestor is outside the selected scope", () => {
    const task = makeTask({
      id: 70,
      title: "Other owner's deferred task",
      status: "someday",
      effectiveOwnerId: 2,
    });
    const project = makeProject({
      id: 71,
      title: "Unassigned deferred project",
      status: "backlog",
      parentId: task.id,
      ownerMemberId: null,
    });

    const inventory = selectLaterInventoryRoots([project], [task], {
      query: "",
      scope: "mine",
      currentMemberId: 1,
    });

    expect(inventory.projects.map((item) => item.id)).toEqual([project.id]);
    expect(inventory.tasks).toEqual([]);
  });

  it("does not classify project-owned deferred tasks as standalone when the project read is incomplete", () => {
    const standalone = makeTask({
      id: 80,
      title: "Known standalone task",
      status: "someday",
    });
    const projectTask = makeTask({
      id: 81,
      title: "Project task with missing project read",
      projectId: 99,
      status: "someday",
    });

    const inventory = selectLaterInventoryRoots([], [standalone, projectTask], {
      query: "",
      scope: "all",
      currentMemberId: null,
      projectsComplete: false,
    });

    expect(inventory.tasks.map((task) => task.id)).toEqual([standalone.id]);
  });

  it("allows explicit matches from a valid task read when projects are incomplete", () => {
    const task = makeTask({ id: 82, title: "Known project task", projectId: 99, status: "someday" });
    const options = { scope: "all" as const, currentMemberId: null, projectsComplete: false };
    expect(selectLaterInventoryRoots([], [task], { ...options, query: "" }).tasks).toEqual([]);
    expect(selectLaterInventoryRoots([], [task], { ...options, query: "known project" }).tasks.map(item => item.id)).toEqual([82]);
  });
});
