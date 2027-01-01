import type { Task } from "@machbar/shared";

function isOpen(task: Task): boolean {
  return task.status !== "done" && task.status !== "cancelled";
}

function isOpenAction(task: Task): boolean {
  return task.kind === "action" && isOpen(task);
}

/**
 * An unclassified root capture: still `captured`, never filed under a
 * project or parent task. Filing it into a project/parent via
 * `task.changeProject` is the intended refile/clarification path — the API
 * atomically classifies it out of `captured` as part of that move — so this
 * helper must NOT be used to hide the move affordance. It still gates
 * commands the API rejects outright for a captured root item: adding
 * children/splitting it (`task_promotion_invalid`, since it isn't filed
 * anywhere yet to hold steps) and other classification-requiring commands.
 */
export function isCapturedInboxItem(task: Task): boolean {
  return (
    task.status === "captured" &&
    task.projectId === null &&
    task.parentTaskId === null
  );
}

export function hasOpenDescendants(task: Task): boolean {
  return task.children.some((child) => isOpenAction(child) || hasOpenDescendants(child));
}

export function sameDecisionTree(left: Task, right: Task): boolean {
  return left.id === right.id && left.revision === right.revision &&
    left.status === right.status && left.kind === right.kind &&
    left.children.length === right.children.length &&
    left.children.every((child, index) => {
      const other = right.children[index];
      return other !== undefined && sameDecisionTree(child, other);
    });
}

/** Compact search contains one viewer-authorized row per task, without nested copies. */
export function compactTaskTrees(tasks: readonly Task[]) {
  const byId = new Map(tasks.map(task => [task.id, { ...task, children: [] as Task[] }]));
  for (const task of byId.values()) {
    if (task.parentTaskId !== null) byId.get(task.parentTaskId)?.children.push(task);
  }
  for (const task of byId.values()) {
    task.children.sort((a, b) => a.position - b.position || a.id - b.id);
  }
  return byId;
}

/**
 * Returns the highest open task on each descendant branch. Closed tasks may
 * still contain open descendants, so their branches must keep being searched.
 */
export function openDescendantRoots(task: Task): Task[] {
  const roots: Task[] = [];
  const walk = (children: Task[]) => {
    for (const child of children) {
      if (isOpenAction(child)) roots.push(child);
      else walk(child.children);
    }
  };
  walk(task.children);
  return roots;
}

export function sortByPosition<T extends { position: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.position - b.position);
}

export function countTasks(tasks: Task[]): { open: number; done: number } {
  let open = 0;
  let done = 0;
  const walk = (list: Task[]) => {
    for (const t of list) {
      if (t.kind === "action") {
        if (t.status === "done" || t.status === "cancelled") done += 1;
        else open += 1;
      }
      if (t.children.length) walk(t.children);
    }
  };
  walk(tasks);
  return { open, done };
}

export function flattenTasks(tasks: Task[]): Task[] {
  const out: Task[] = [];
  const walk = (list: Task[]) => {
    for (const t of list) {
      out.push(t);
      if (t.children.length) walk(t.children);
    }
  };
  walk(tasks);
  return out;
}

/** Sort authoritative siblings, preserving compiled-view order where requested. */
export function orderTaskTree(tasks: Task[], preserveRoots = false, preserveDescendants = false): Task[] {
  const roots = preserveRoots ? tasks : sortByPosition(tasks);
  return roots.map(task => ({ ...task,
    children: preserveDescendants ? task.children : orderTaskTree(task.children),
  }));
}
