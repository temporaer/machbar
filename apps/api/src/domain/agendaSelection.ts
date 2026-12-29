import type { ContextAvailability, ProjectStatus } from "@machbar/shared";
import { DEFAULT_HOUSEHOLD_TIMEZONE } from "@machbar/shared";
import type { Graph, TaskRecord } from "./graph.js";
import { isTaskInWorkingSystem } from "./workEligibility.js";
import { isTaskAvailableInWindow } from "./taskAvailability.js";
import { hasExecutionCommitment } from "./commitmentTransition.js";

export type AgendaScope = "mine" | "all" | "work";
export type AgendaLaneSelection =
  | { scope: "mine"; memberId: number }
  | { scope: "all" };

export interface AgendaSelectionOptions {
  /** Only Today evaluates execution windows; Week/inventory remain accessible. */
  now?: string;
  /** Today-only execution date; other compiled views keep their own placement rules. */
  executionDate?: string;
  householdTimezone?: string;
  memberId?: number;
  scope?: AgendaScope;
  /** Include another member's deadlines when they drive its nearest project. */
  includeProjectDriverDeadlines?: boolean;
  ignoreContextAvailability?: boolean;
  contextAvailability?: (
    task: TaskRecord,
    target: number | "household",
  ) => ContextAvailability;
}

export interface CurrentAvailableWorkOptions extends AgendaSelectionOptions {
  today: string;
  dueSoonDays?: number;
}

export interface AgendaAvailableWork {
  shared: TaskRecord[];
  unscheduled: TaskRecord[];
}

export function isOpenTask(task: TaskRecord): boolean {
  return task.status !== "done" && task.status !== "cancelled";
}

function sortByPriorityTitleId(a: TaskRecord, b: TaskRecord): number {
  const prA = a.priority ?? Number.POSITIVE_INFINITY;
  const prB = b.priority ?? Number.POSITIVE_INFINITY;
  if (prA !== prB) return prA - prB;
  return a.title.localeCompare(b.title, "de") || a.id - b.id;
}

function addDaysIso(dateIso: string, days: number): string {
  const date = new Date(`${dateIso}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function taskDescendantIds(task: TaskRecord): number[] {
  const ids: number[] = [];
  const walk = (children: TaskRecord[]) => {
    for (const child of children) {
      ids.push(child.id);
      if (child.children.length > 0) walk(child.children);
    }
  };
  walk(task.children);
  return ids;
}

export function createAgendaSelection(
  graph: Graph,
  options: AgendaSelectionOptions = {},
) {
  const { memberId } = options;
  const scope = options.scope ?? (memberId === undefined ? "all" : "mine");
  // "work" reuses the same ownership lane as "mine" (owner-only); the
  // household/work split itself is enforced separately via `matchesScope`.
  const laneSelection: AgendaLaneSelection =
    (scope === "mine" || scope === "work") && memberId !== undefined
      ? { scope: "mine", memberId }
      : { scope: "all" };
  const projectStatusById = new Map<number, ProjectStatus>(
    [...graph.projectsById.values()].map((project) => [
      project.id,
      project.status,
    ]),
  );
  const contextAvailability = (task: TaskRecord): ContextAvailability => {
    if (options.ignoreContextAvailability) {
      return { status: "available", availableNow: true, missingContexts: [] };
    }
    const target =
      task.effectiveOwnerId ??
      (scope === "mine" && memberId !== undefined ? memberId : "household");
    return (
      options.contextAvailability?.(task, target) ?? {
        status: "available",
        availableNow: true,
        missingContexts: [],
      }
    );
  };
  const isWindowAvailable = (task: TaskRecord) =>
    options.now === undefined || isTaskAvailableInWindow(
      task.availabilityRule,
      options.now,
      options.householdTimezone ?? DEFAULT_HOUSEHOLD_TIMEZONE,
    );
  const isContextAvailable = (task: TaskRecord) =>
    contextAvailability(task).status !== "unavailable";
  const isExecutionAvailable = (task: TaskRecord) =>
    isContextAvailable(task) && isWindowAvailable(task);
  const isScheduledDateEligible = (task: TaskRecord) =>
    options.executionDate === undefined ||
    task.scheduledDate === null || task.scheduledDate <= options.executionDate;
  const matchesOwnerId = (ownerId: number | null) =>
    memberId === undefined ||
    ownerId === null ||
    ownerId === memberId;
  const matchesOwner = (task: TaskRecord) => matchesOwnerId(task.effectiveOwnerId);
  // Household views ("mine"/"all") never show work items, even the
  // viewer's own; the "work" view shows only work items. Other members'
  // work items are already excluded at the Graph level.
  const matchesScope = (item: { scope: TaskRecord["scope"]; privacyOwnerMemberId?: number | null }) =>
    (scope !== "all" || item.privacyOwnerMemberId == null) &&
    (scope === "work" ? item.scope === "work" : item.scope !== "work");
  const isOperationalTask = (task: TaskRecord) =>
    !graph.isEffectivelyDeferred(task.id) &&
    isTaskInWorkingSystem(task, projectStatusById);
  const isAttentionEligibleTask = (task: TaskRecord) =>
    task.kind === "action" &&
    isOpenTask(task) &&
    (isTaskInWorkingSystem(task, projectStatusById) ||
      (graph.isEffectivelyDeferred(task.id) &&
        (task.projectId === null ||
          !["completed", "archived"].includes(projectStatusById.get(task.projectId) ?? "")))) &&
    matchesScope(task);
  const isAttentionTask = (task: TaskRecord) =>
    isAttentionEligibleTask(task) && matchesOwner(task);
  const isDeadlineEligibleTask = (task: TaskRecord) =>
    (task.status === "actionable" ||
      (task.status === "captured" && task.dueDate !== null) ||
      (task.status === "someday" && graph.isEffectivelyDeferred(task.id))) &&
    (!task.needsClarification ||
      hasExecutionCommitment({
        kind: task.kind,
        dueDate: task.dueDate,
        scheduledDate: task.scheduledDate,
        revisitAt: task.revisitAt,
        reminders: task.reminders,
      }) ||
      (task.externalWait !== null && task.revisitAt !== null));
  const isProjectDriverDeadlineOwner = (task: TaskRecord) => {
    if (
      !options.includeProjectDriverDeadlines ||
      memberId === undefined ||
      scope === "all" ||
      task.dueDate === null ||
      task.effectiveOwnerId === null ||
      task.effectiveOwnerId === memberId ||
      !matchesScope(task)
    ) {
      return false;
    }
    const project = task.projectId === null
      ? undefined
      : graph.projectsById.get(task.projectId);
    return project?.ownerMemberId === memberId;
  };
  const isProjectDriverDeadlineTask = (task: TaskRecord) =>
    isProjectDriverDeadlineOwner(task) &&
    isAttentionEligibleTask(task) &&
    isDeadlineEligibleTask(task);
  const isDeadlineAttentionTask = (task: TaskRecord) =>
    isDeadlineEligibleTask(task) &&
    (isAttentionTask(task) || isProjectDriverDeadlineTask(task));
  const isAgendaTask = (task: TaskRecord) =>
    task.status === "actionable" &&
    isDeadlineAttentionTask(task) &&
    matchesOwner(task) &&
    isOperationalTask(task);
  const isReconsiderationAttentionTask = (task: TaskRecord) =>
    task.revisitAt !== null &&
    (graph.isEffectivelyDeferred(task.id) ? isAttentionTask(task) : isAgendaTask(task));
  const isExecutionSuggestion = (task: TaskRecord) =>
    isAgendaTask(task) && task.executable && isExecutionAvailable(task) &&
    isScheduledDateEligible(task) &&
    (options.executionDate === undefined || !graph.taskContainsUnfinishedWork(task.id));
  const isCandidateAvailable = options.executionDate === undefined
    ? isExecutionAvailable : isExecutionSuggestion;
  const selectedProjectTaskIds = new Set(
    [...graph.projectsById.values()]
      .filter((project) => project.status === "active")
      .flatMap((project) => [
        ...graph
          .selectedNextActionsFor(project.id, laneSelection, isCandidateAvailable)
          .map((task) => task.id),
        ...graph
          .additionalSelectedNextActionsFor(
            project.id,
            laneSelection,
                  )
          .map((task) => task.id),
      ]),
  );
  const isSelectedOrdinaryWork = (task: TaskRecord) =>
    !graph.taskContainsOpenProject(task.id) &&
    (options.executionDate === undefined || !graph.taskContainsUnfinishedWork(task.id)) && (
      task.projectId === null ||
      selectedProjectTaskIds.has(task.id) ||
      (task.needsClarification &&
        (task.scheduledDate !== null || task.dueDate !== null))
    );
  const isExecutableWork = (task: TaskRecord) =>
    isExecutionSuggestion(task) && isSelectedOrdinaryWork(task);
  const isDirectExternalWaitAttention = (task: TaskRecord) =>
    isAgendaTask(task) && task.blocked && task.externalWait !== null;
  const availableWork = (
    excludedIds: ReadonlySet<number> = new Set(),
    today?: string,
  ): AgendaAvailableWork => {
    const available = graph
      .allTasks()
      .filter(
        (task) =>
          !excludedIds.has(task.id) &&
          (task.scheduledDate === null ||
            (today !== undefined && task.repeatAfterDays === null && task.scheduledDate < today)) &&
          isExecutableWork(task),
      )
      .sort(sortByPriorityTitleId);
    return {
      shared: available.filter((task) => task.effectiveOwnerId === null),
      unscheduled: available.filter((task) => task.effectiveOwnerId !== null),
    };
  };

  return {
    scope,
    memberId,
    laneSelection,
    contextAvailability,
    isContextAvailable,
    isWindowAvailable,
    isExecutionAvailable,
    isScheduledDateEligible,
    isExecutionSuggestion,
    matchesOwnerId,
    matchesOwner,
    matchesScope,
    isOperationalTask,
    isProjectDriverDeadlineTask,
    isDeadlineAttentionTask,
    isReconsiderationAttentionTask,
    isAgendaTask,
    isExecutableWork,
    isSelectedOrdinaryWork,
    isDirectExternalWaitAttention,
    availableWork,
  };
}

export function selectCurrentAvailableWork(
  graph: Graph,
  options: CurrentAvailableWorkOptions,
): AgendaAvailableWork {
  const selection = createAgendaSelection(graph, options);
  const soonLimit = addDaysIso(options.today, options.dueSoonDays ?? 3);
  const takenByCurrentAttention = new Set<number>();

  for (const task of graph.allTasks()) {
    if (
      selection.isDirectExternalWaitAttention(task) &&
      task.revisitAt &&
      Date.parse(task.revisitAt) <= Date.parse(options.now ?? new Date().toISOString())
    ) {
      takenByCurrentAttention.add(task.id);
      for (const descendantId of taskDescendantIds(task)) {
        takenByCurrentAttention.add(descendantId);
      }
      continue;
    }
    if (
      selection.isAgendaTask(task) &&
      task.executable &&
      selection.isContextAvailable(task) &&
      ((task.status === "actionable" &&
        !!task.scheduledDate &&
        (task.scheduledDate === options.today ||
          (task.repeatAfterDays !== null && task.scheduledDate < options.today)) && selection.isWindowAvailable(task)) ||
        (!!task.dueDate && task.dueDate <= soonLimit))
    ) {
      takenByCurrentAttention.add(task.id);
      for (const descendantId of taskDescendantIds(task)) {
        takenByCurrentAttention.add(descendantId);
      }
    }
  }

  return selection.availableWork(takenByCurrentAttention, options.today);
}
