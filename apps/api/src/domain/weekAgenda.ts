import type {
  ContextAvailability,
  WeekAgenda,
  WeekAttentionProjection,
  WeekWorkItemPlacement,
  WeekWorkItemSummary,
} from "@machbar/shared";
import { calendarDateForInstant } from "@machbar/shared";
import { projectWeekAttention } from "@machbar/shared";
import type { Graph, ProjectRecord, TaskRecord } from "./graph.js";
import {
  createAgendaSelection,
  selectCurrentAvailableWork,
} from "./agendaSelection.js";
import {
  pruneProjectForCompiledView,
  pruneReferenceContainers,
} from "./compiledViewProjection.js";

function addDaysIso(dateIso: string, days: number): string {
  const date = new Date(`${dateIso}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function isOpenStory(story: ProjectRecord): boolean {
  return story.status !== "completed" && story.status !== "archived";
}

function isWeekDatedTask(
  task: TaskRecord,
  graph: Graph,
  selection: ReturnType<typeof createAgendaSelection>,
): boolean {
  const delegatedDeadline = selection.isProjectDriverDeadlineTask(task);
  if (graph.isEffectivelyDeferred(task.id) && selection.isReconsiderationAttentionTask(task)) return true;
  if (task.status === "captured") return selection.isDeadlineAttentionTask(task);
  if (
    task.kind !== "action" ||
    (task.status !== "actionable" &&
      !(task.status === "someday" && graph.isEffectivelyDeferred(task.id))) ||
    (task.needsClarification && task.scheduledDate === null && task.dueDate === null) ||
    (!selection.matchesOwner(task) && !delegatedDeadline) ||
    !selection.matchesScope(task)
  ) {
    return false;
  }
  if (delegatedDeadline) return selection.isDeadlineAttentionTask(task);
  if (graph.isEffectivelyDeferred(task.id)) {
    return selection.isDeadlineAttentionTask(task);
  }
  if (task.projectId === null) return selection.isAgendaTask(task);
  const story = graph.projectsById.get(task.projectId);
  return story !== undefined && isOpenStory(story);
}

function isWeekDirectExternalWaitAttention(
  task: TaskRecord,
  graph: Graph,
  selection: ReturnType<typeof createAgendaSelection>,
): boolean {
  return (
    isWeekDatedTask(task, graph, selection) &&
    task.blocked &&
    task.externalWait !== null
  );
}

function compareItems(
  a: WeekWorkItemSummary,
  b: WeekWorkItemSummary,
): number {
  const dateA = a.attentionDate ?? "9999-99-99";
  const dateB = b.attentionDate ?? "9999-99-99";
  if (dateA !== dateB) return dateA.localeCompare(dateB);
  const placementOrder: Record<WeekWorkItemPlacement, number> = {
    scheduled: 0,
    revisit: 1,
    due: 2,
    unplanned: 3,
  };
  if (a.placement !== b.placement) {
    return placementOrder[a.placement] - placementOrder[b.placement];
  }
  if (a.role !== b.role) return a.role === "story" ? -1 : 1;
  return a.title.localeCompare(b.title, "de") || a.id - b.id;
}

function taskSummary(
  task: TaskRecord,
  graph: Graph,
  placement: WeekWorkItemPlacement,
  attentionDate: string | null,
  delegatedDeadline = false,
  excludedTaskIds: ReadonlySet<number> = new Set(),
  isAvailable: (task: TaskRecord) => boolean = () => true,
): WeekWorkItemSummary {
  const parent =
    task.parentTaskId !== null ? graph.tasksById.get(task.parentTaskId) ?? null : null;
  return {
    id: task.id,
    revision: task.revision,
    role: "task",
    title: task.title,
    status: task.status,
    ownerMemberId: task.effectiveOwnerId,
    scheduledDate: task.scheduledDate,
    dueDate: task.dueDate,
    externalWait: task.externalWait,
    placement,
    attentionDate,
    projectId: task.projectId,
    projectTitle: task.projectTitle ?? null,
    parentId: task.parentTaskId,
    parentTitle: parent?.title ?? null,
    tags: task.effectiveTags,
    contexts: task.effectiveContexts,
    blocked: task.blocked,
    executable: task.executable,
    stuckReason: null,
    task: {
      ...pruneReferenceContainers(task, isAvailable, {
        excludedSubtrees: excludedTaskIds,
        promoteUnavailableChildren: delegatedDeadline,
      }),
      ...(delegatedDeadline ? { delegatedDeadline: true } : {}),
    },
    project: null,
  };
}

function storySummary(
  story: ProjectRecord,
  graph: Graph,
  placement: WeekWorkItemPlacement,
  attentionDate: string | null,
  excludedTaskIds: ReadonlySet<number>,
): WeekWorkItemSummary {
  const parent =
    story.parentId !== null ? graph.projectsById.get(story.parentId) ?? null : null;
  return {
    id: story.id,
    revision: story.revision,
    role: "story",
    title: story.title,
    status: story.status,
    ownerMemberId: story.ownerMemberId,
    scheduledDate: null,
    dueDate: story.dueDate,
    externalWait: null,
    placement,
    attentionDate,
    projectId: story.id,
    projectTitle: story.title,
    parentId: story.parentId,
    parentTitle: parent?.title ?? null,
    tags: story.effectiveTags,
    contexts: story.contexts,
    blocked: story.stuckReason !== null,
    executable: story.nextAction !== null,
    stuckReason: story.stuckReason ?? null,
    task: null,
    project: pruneProjectForCompiledView(story, () => true, {
      excludedSubtrees: excludedTaskIds,
    }),
  };
}

export interface BuildWeekAgendaOptions {
  start: string;
  memberId?: number;
  scope?: "mine" | "all" | "work";
  includeProjectDriverDeadlines?: boolean;
  today?: string;
  householdTimezone?: string;
  contextAvailability?: (
    task: TaskRecord,
    target: number | "household",
  ) => ContextAvailability;
}

export function buildWeekAgenda(
  graph: Graph,
  options: BuildWeekAgendaOptions,
): WeekAgenda {
  const today = options.today ?? todayIso();
  const days = Array.from({ length: 7 }, (_, index) => ({
    date: addDaysIso(options.start, index),
    items: [] as WeekWorkItemSummary[],
  }));
  const dateSet = new Set(days.map((day) => day.date));
  const dayByDate = new Map(days.map((day) => [day.date, day]));
  const unplanned: WeekWorkItemSummary[] = [];
  const selection = createAgendaSelection(graph, options);
  const placedIds = new Set<number>();
  const datedTasks: Array<{
    task: TaskRecord;
    projection: WeekAttentionProjection;
    delegatedDeadline: boolean;
  }> = [];

  const place = (
    item: WeekWorkItemSummary,
    projection: WeekAttentionProjection,
  ) => {
    dayByDate.get(projection.attentionDate)?.items.push(item);
    placedIds.add(item.id);
  };

  for (const task of graph.allTasks()) {
    if (!isWeekDatedTask(task, graph, selection)) continue;
    const waiting = isWeekDirectExternalWaitAttention(task, graph, selection);
    const deferred = graph.isEffectivelyDeferred(task.id);
    const delegatedDeadline = selection.isProjectDriverDeadlineTask(task);
    // Directly-waiting tasks ignore scheduledDate: a wait's revisit date
    // (or its deadline) drives attention, not an incidental schedule.
    const projection = projectWeekAttention(
      {
        scheduledDate: delegatedDeadline || waiting || deferred || task.status === "captured" ||
            (task.repeatAfterDays === null && task.scheduledDate !== null && task.scheduledDate < today)
            ? null : task.scheduledDate,
        revisitDate:
          delegatedDeadline || (task.status === "captured" && !deferred)
            ? null : calendarDateForInstant(task.revisitAt, options.householdTimezone) ?? null,
        dueDate: task.dueDate,
      },
      today,
    );
    if (!projection || !dateSet.has(projection.attentionDate)) continue;
    datedTasks.push({ task, projection, delegatedDeadline });
    placedIds.add(task.id);
  }

  const available = selectCurrentAvailableWork(graph, {
    ...options,
    // Availability for the unplanned pool is evaluated as of this week's
    // own start, not the real wall-clock date, so a week view keeps
    // showing consistent results regardless of when it happens to be
    // requested relative to the (test or real) calendar dates involved.
    today: options.today ?? options.start,
    ignoreContextAvailability: true,
  });
  const unplannedTasks = [...available.shared, ...available.unscheduled]
    .filter((task) => !placedIds.has(task.id));
  const delegatedDescendants = new Set<number>();
  const visited = new Set<number>();
  const pending = datedTasks.filter((item) => item.delegatedDeadline).map((item) => item.task);
  while (pending.length > 0) {
    const task = pending.pop()!;
    if (visited.has(task.id)) continue;
    visited.add(task.id);
    for (const child of task.children) {
      delegatedDescendants.add(child.id);
      if (!visited.has(child.id)) pending.push(child);
    }
  }
  const projectedRootIds = new Set([
    ...placedIds,
    ...unplannedTasks.filter((task) => delegatedDescendants.has(task.id)).map((task) => task.id),
  ]);

  for (const { task, projection, delegatedDeadline } of datedTasks) {
    place(taskSummary(
      task, graph, projection.placement, projection.attentionDate, delegatedDeadline,
      delegatedDeadline ? projectedRootIds : placedIds,
      delegatedDeadline
        ? (child) => selection.matchesOwner(child) && selection.matchesScope(child)
        : () => true,
    ), projection);
  }

  for (const story of graph.listProjectsWithComputed()) {
    if (
      !isOpenStory(story) ||
      !selection.matchesOwnerId(story.ownerMemberId) ||
      !selection.matchesScope(story)
    ) {
      continue;
    }
    const projection = projectWeekAttention(
      {
        scheduledDate: null,
        revisitDate:
          story.status === "backlog" ||
          (story.revisitAt !== null &&
            story.reviewedAt !== null &&
            Date.parse(story.reviewedAt) >= Date.parse(story.revisitAt))
            ? null
            : calendarDateForInstant(story.revisitAt, options.householdTimezone) ?? null,
        dueDate: story.dueDate,
      },
      today,
    );
    if (!projection || !dateSet.has(projection.attentionDate)) continue;
    place(
      storySummary(
        story,
        graph,
        projection.placement,
        projection.attentionDate,
        projectedRootIds,
      ),
      projection,
    );
  }

  unplanned.push(
    ...unplannedTasks.map((task) => taskSummary(task, graph, "unplanned", null, false, placedIds)),
  );

  for (const day of days) day.items.sort(compareItems);
  unplanned.sort(compareItems);

  return {
    start: days[0]!.date,
    end: days[6]!.date,
    days,
    unplanned,
  };
}
