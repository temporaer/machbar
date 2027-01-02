/**
 * Task read helpers and task CRUD: create (including child/successor/
 * sequence variants), update, and delete. Task lifecycle transitions
 * (complete/cancel/reopen/clarify) live in `taskWorkflow.ts`.
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type {
  AvailabilityRule,
  InheritanceMode,
  TaskKind,
  TaskReminderInput,
  TaskSize,
  TaskStatus,
  WorkItemScope,
} from "@machbar/shared";
import {
  validateSepaTransfer,
  type SepaTransfer,
} from "@machbar/shared";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { AppError } from "../errors.js";
import { reconcileContextNotificationOpportunities, retireTaskContextOpportunities } from "../integrations/homeAssistant.js";
import { householdToday } from "./householdCalendar.js";
import {
  getDescendantIds as repoGetDescendantIds,
  getEffectiveOwners,
  neutralizeContribution,
  neutralizeEntityContributions,
  recordActivity,
  recordContribution,
  closePendingResponsibilityHandoffs,
  closePendingResponsibilityHandoffsForOwnerChanges,
} from "../repo/index.js";
import { addCalendarDays, isIsoCalendarDate } from "./calendarDate.js";
import { Graph } from "./graph.js";
import { deletePendingTaskReminderEvents } from "../notifications/outbox.js";
import { getProjectOrThrow } from "./storyCrud.js";
import { assertReferenceCapableInput } from "./taskKindGuard.js";
import { assertActionTask } from "./taskKindGuard.js";
import { assertAcceptanceCriteriaChecked } from "./acceptanceCriteria.js";
import { insertTaskRow, nextTaskPosition, storedTaskStatus } from "./taskRowInsert.js";
import { cascadeDescendantScope } from "./scopeCascade.js";
import { assertOwnerChangeVisible, assertTreePrivacy, taskSiblings } from "./treePrivacy.js";
import {
  MutationContext,
  actor,
  appendNoteContent,
  assertExpectedRevision,
  assertPhysicalContextsExist,
  effectiveOwnerId,
  nowIso,
  projectHasNextAction,
  projectHasTaskPlan,
  sameIds,
  sortedIds,
  touchTask,
} from "./workItemShared.js";

// ---------------------------------------------------------------------------
// Task read helpers
// ---------------------------------------------------------------------------

export function getTaskOrThrow(db: Db, id: number, context?: MutationContext) {
  const task = Graph.forMutation(db, context).tasksById.get(id);
  if (!task) {
    throw AppError.notFound(
      "task_not_found",
      "The requested task was not found.",
      { taskId: id },
    );
  }
  return task;
}

/** Lifecycle task descendants, excluding historical project subtrees. */
export function listDescendants(db: Db, rootId: number, context?: MutationContext) {
  const graph = Graph.forMutation(db, context);
  const ids = repoGetDescendantIds(db, rootId, [...graph.tasksById.keys(), ...graph.projectsById.keys()]);
  if (ids.some((id) => graph.projectsById.has(id))) {
    throw AppError.conflict("task_transition_invalid", "Move this task's open child projects out before completing or cancelling its outline.", { taskId: rootId, reason: "project_descendants" });
  }
  return ids.map((id) => graph.tasksById.get(id)!);
}

// ---------------------------------------------------------------------------
// Task create / update
// ---------------------------------------------------------------------------

export interface CreateTaskInput {
  projectId?: number | null;
  parentTaskId?: number | null;
  expectedParentProjectId?: number;
  title: string;
  notes?: string;
  sepaTransfer?: SepaTransfer | null;
  /** "action" (default) = actionable work; "reference" = non-actionable
   * outline material. A reference input must not set any task-only field
   * below — see `assertReferenceCapableInput`. */
  kind?: TaskKind;
  status?: TaskStatus;
  needsClarification?: boolean;
  ownerMemberId?: number | null;
  ownerInheritanceMode?: InheritanceMode;
  contextInheritanceMode?: InheritanceMode;
  createdByMemberId?: number | null;
  /** Only meaningful for a root task (no parent/project); a child/successor
   * always inherits its parent's scope regardless of this field. */
  privacyOwnerMemberId?: number;
  scope?: WorkItemScope;
  dueDate?: string | null;
  scheduledDate?: string | null;
  revisitAt?: string | null;
  availabilityRule?: AvailabilityRule | null;
  /** @deprecated Use revisitAt. */
  notBeforeAt?: string | null;
  /** @deprecated Use revisitAt. */
  notBeforeDate?: string | null;
  priority?: number | null;
  size?: TaskSize | null;
  repeatAfterDays?: number | null;
  allowedDeviationDays?: number | null;
  reminders?: TaskReminderInput[];
  tagIds?: number[];
  contextIds?: number[];
}

const REMINDER_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function normalizeSepaTransfer(input: SepaTransfer): SepaTransfer {
  try {
    return validateSepaTransfer(input);
  } catch (error) {
    if (error instanceof Error) {
      throw AppError.badRequest("malformed_request", error.message);
    }
    throw error;
  }
}

function isValidIanaTimezone(value: string): boolean {
  try {
    // Throws a RangeError for an unrecognized IANA zone name.
    Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function assertValidReminderInput(input: TaskReminderInput): void {
  if (input.kind === "absolute") {
    if (!input.at) {
      throw AppError.badRequest(
        "task_reminder_invalid",
        "An absolute reminder requires an instant.",
        { reminder: input },
      );
    }
    return;
  }
  if (!Number.isInteger(input.daysBefore) || input.daysBefore < 0) {
    throw AppError.badRequest(
      "task_reminder_invalid",
      "A deadline-relative reminder requires a non-negative whole number of days.",
      { reminder: input },
    );
  }
  if (!REMINDER_TIME_PATTERN.test(input.time)) {
    throw AppError.badRequest(
      "task_reminder_invalid",
      "A deadline-relative reminder requires an HH:mm time.",
      { reminder: input },
    );
  }
  if (!isValidIanaTimezone(input.timezone)) {
    throw AppError.badRequest(
      "task_reminder_invalid",
      "A deadline-relative reminder requires a valid IANA timezone.",
      { reminder: input },
    );
  }
}

function reminderFieldValues(input: TaskReminderInput) {
  return {
    kind: input.kind,
    at: input.kind === "absolute" ? input.at : null,
    daysBefore: input.kind === "deadline_relative" ? input.daysBefore : null,
    time: input.kind === "deadline_relative" ? input.time : null,
    timezone: input.kind === "deadline_relative" ? input.timezone : null,
  };
}

/** Insert-only reminder persistence for task creation: every reminder is
 * new, so there is nothing to diff against. */
function insertReminders(
  db: Db,
  taskId: number,
  reminders: TaskReminderInput[],
): void {
  for (const reminder of reminders) assertValidReminderInput(reminder);
  const now = nowIso();
  for (const reminder of reminders) {
    db.insert(schema.taskReminders)
      .values({ taskId, ...reminderFieldValues(reminder), createdAt: now, updatedAt: now })
      .run();
  }
}

/**
 * Diffs `nextReminders` against the task's current `task_reminders` rows:
 * reminders carrying an existing id are updated in place (ids stay
 * stable, since they double as the notification dedup/cancellation key),
 * reminders without an id are inserted, and existing rows omitted from
 * `nextReminders` are deleted. Returns whether the persisted set actually
 * changed, so callers can record one "reminders" activity field and clear
 * stale pending notifications only when something really moved.
 */
function applyReminderDiff(
  db: Db,
  taskId: number,
  nextReminders: TaskReminderInput[],
): boolean {
  for (const reminder of nextReminders) assertValidReminderInput(reminder);
  const existing = db
    .select()
    .from(schema.taskReminders)
    .where(eq(schema.taskReminders.taskId, taskId))
    .all();
  const existingById = new Map(existing.map((row) => [row.id, row]));
  const keptIds = new Set<number>();
  let changed = false;
  const now = nowIso();
  for (const reminder of nextReminders) {
    if (reminder.id !== undefined) {
      const current = existingById.get(reminder.id);
      if (!current) {
        throw AppError.badRequest(
          "task_reminder_invalid",
          "A reminder id does not belong to this task.",
          { taskId, reminderId: reminder.id },
        );
      }
      keptIds.add(reminder.id);
      const fields = reminderFieldValues(reminder);
      const unchanged =
        current.kind === fields.kind &&
        current.at === fields.at &&
        current.daysBefore === fields.daysBefore &&
        current.time === fields.time &&
        current.timezone === fields.timezone;
      if (!unchanged) {
        changed = true;
        db.update(schema.taskReminders)
          .set({ ...fields, updatedAt: now })
          .where(eq(schema.taskReminders.id, reminder.id))
          .run();
      }
    } else {
      changed = true;
      db.insert(schema.taskReminders)
        .values({ taskId, ...reminderFieldValues(reminder), createdAt: now, updatedAt: now })
        .run();
    }
  }
  const removedIds = existing
    .filter((row) => !keptIds.has(row.id))
    .map((row) => row.id);
  if (removedIds.length > 0) {
    changed = true;
    db.delete(schema.taskReminders)
      .where(inArray(schema.taskReminders.id, removedIds))
      .run();
  }
  return changed;
}

function assertRecurrenceNumbers(
  repeatAfterDays: number | null,
  allowedDeviationDays: number | null,
): void {
  if (
    (repeatAfterDays === null) !== (allowedDeviationDays === null) ||
    (repeatAfterDays !== null &&
      (!Number.isInteger(repeatAfterDays) || repeatAfterDays < 1)) ||
    (allowedDeviationDays !== null &&
      (!Number.isInteger(allowedDeviationDays) || allowedDeviationDays < 0))
  ) {
    throw AppError.badRequest(
      "recurrence_configuration_invalid",
      "Recurrence requires a positive repeat interval and a non-negative allowed deviation.",
      { repeatAfterDays, allowedDeviationDays },
    );
  }
}

function recurrenceDates(
  repeatAfterDays: number | null,
  allowedDeviationDays: number | null,
  scheduledDate: string | null,
  suppliedDueDate?: string | null,
): { enabled: boolean; dueDate: string | null } {
  assertRecurrenceNumbers(repeatAfterDays, allowedDeviationDays);
  if (repeatAfterDays === null || allowedDeviationDays === null) {
    return { enabled: false, dueDate: suppliedDueDate ?? null };
  }
  if (scheduledDate === null) {
    throw AppError.badRequest(
      "recurring_task_scheduled_required",
      "A recurring task requires a scheduled date.",
    );
  }
  const dueDate = addCalendarDays(scheduledDate, allowedDeviationDays);
  if (suppliedDueDate !== undefined && suppliedDueDate !== dueDate) {
    throw AppError.badRequest(
      "recurrence_configuration_invalid",
      "A recurring task deadline is derived from its schedule and allowed deviation.",
      { scheduledDate, allowedDeviationDays, expectedDueDate: dueDate },
    );
  }
  return { enabled: true, dueDate };
}

function assertRecurringLeaf(db: Db, taskId: number): void {
  if (repoGetDescendantIds(db, taskId).length > 0) {
    throw AppError.conflict(
      "recurring_task_leaf_required",
      "Only tasks without subtasks can recur.",
      { taskId },
    );
  }
}

export function assertParentAcceptsChildren(
  db: Db,
  parentTaskId: number,
  parentSnapshot?: ReturnType<typeof getTaskOrThrow>,
): void {
  const parent = parentSnapshot ?? getTaskOrThrow(db, parentTaskId);
  if (parent.repeatAfterDays !== null) {
    throw AppError.conflict(
      "recurring_parent_forbidden",
      "A recurring task cannot contain subtasks.",
      { parentTaskId },
    );
  }
}

function normalizeTaskStatus(
  status: TaskStatus | undefined,
  needsClarification: boolean | undefined,
  fallback: TaskStatus,
): TaskStatus {
  if (status !== undefined && status !== "actionable") return status;
  if (needsClarification === true) return "captured";
  if (status !== undefined || needsClarification === false) return "actionable";
  return fallback;
}

function assertCapturedTaskShape(
  status: TaskStatus,
  input: {
    repeatAfterDays: number | null;
  },
): void {
  if (
    status === "captured" &&
    input.repeatAfterDays !== null
  ) {
    throw AppError.conflict(
      "task_promotion_invalid",
      "A captured inbox item cannot recur.",
      { reason: "captured_shape_invalid" },
    );
  }
}

export function nextPositionForGroup(
  db: Db,
  parentTaskId: number | null,
  projectId: number | null,
): number {
  return nextTaskPosition(db, parentTaskId ?? projectId);
}

export type TaskCreationFacts = Pick<
  ReturnType<typeof getTaskOrThrow>,
  "id" | "title" | "kind" | "status" | "projectId" | "dueDate" |
    "scheduledDate" | "revisitAt" | "repeatAfterDays" | "reminders"
>;

function insertTask(
  db: Db,
  input: CreateTaskInput,
  context: MutationContext | undefined,
  positionOverride?: number,
  options?: { parentSnapshot?: ReturnType<typeof getTaskOrThrow>; deferProjection?: false },
): ReturnType<typeof getTaskOrThrow>;
function insertTask(
  db: Db,
  input: CreateTaskInput,
  context: MutationContext | undefined,
  positionOverride: number | undefined,
  options: { parentSnapshot: ReturnType<typeof getTaskOrThrow>; deferProjection: true },
): TaskCreationFacts;
function insertTask(
  db: Db,
  input: CreateTaskInput,
  context: MutationContext | undefined,
  positionOverride?: number,
  options: { parentSnapshot?: ReturnType<typeof getTaskOrThrow>; deferProjection?: boolean } = {},
) {
  if (!input.title || input.title.trim() === "") {
    throw AppError.badRequest(
      "task_title_required",
      "The task title must not be empty.",
    );
  }
  const kind: TaskKind = input.kind ?? "action";
  const sepaTransfer = input.sepaTransfer == null
    ? null
    : normalizeSepaTransfer(input.sepaTransfer);
  if (kind === "reference") {
    assertReferenceCapableInput(input as unknown as Record<string, unknown>);
  }
  let projectId = input.projectId ?? null;
  const parentTaskId = input.parentTaskId ?? null;
  let scope: WorkItemScope;

  if (parentTaskId !== null) {
    const parent = options.parentSnapshot ?? getTaskOrThrow(db, parentTaskId, context);
    assertParentAcceptsChildren(db, parentTaskId, parent);
    projectId = parent.projectId;
    scope = parent.scope;
  } else if (projectId !== null) {
    const project = getProjectOrThrow(db, projectId, context);
    scope = project.scope as WorkItemScope;
  } else {
    scope = input.scope ?? "household";
  }
  const isRoot = parentTaskId === null && projectId === null;
  // A "work" item is always owner-only; a root item with nobody set as
  // owner would be invisible to everyone including whoever just created
  // it, so default the owner to the creator when none was given
  // explicitly, and mark it "explicit" so effective-ownership derivations
  // (which a root task's default "inherit" mode would otherwise resolve
  // to nobody) actually see it.
  // A reference is never actionable work, so it always uses the neutral
  // "captured" stored status rather than participating in the
  // captured/actionable/someday lifecycle; it is excluded from every work
  // projection by `kind`, not by this status value (see
  // `Graph.allActions()`/`actionsForProject()`).
  const requestedStatus =
    kind === "reference"
      ? "captured"
      : normalizeTaskStatus(
          input.status,
          input.status === undefined ? input.needsClarification : undefined,
          projectId === null && parentTaskId === null ? "captured" : "actionable",
        );
  const status = requestedStatus;
  const repeatAfterDays = kind === "reference" ? null : input.repeatAfterDays ?? null;
  const allowedDeviationDays =
    kind === "reference" ? null : input.allowedDeviationDays ?? null;
  const scheduledDate = kind === "reference" ? null : input.scheduledDate ?? null;
  const revisitAt =
    kind === "reference"
      ? null
      : input.revisitAt ?? input.notBeforeAt ?? null;
  if (scheduledDate !== null && revisitAt !== null && repeatAfterDays === null) {
    throw AppError.conflict(
      "task_schedule_before_available",
      "An ordinary task cannot have both a work plan and a revisit.",
      { scheduledDate, revisitAt },
    );
  }
  const recurrence = recurrenceDates(
    repeatAfterDays,
    allowedDeviationDays,
    scheduledDate,
    kind === "reference" ? null : input.dueDate,
  );
  if (kind === "action") {
    assertCapturedTaskShape(status, {
      repeatAfterDays,
    });
  }
  if (recurrence.enabled && status === "done") {
    throw AppError.badRequest(
      "recurrence_completion_date_required",
      "A recurring task must be completed through a completion transition.",
    );
  }

  const task = insertTaskRow(db, {
    taskKind: kind,
    sepaTransfer: sepaTransfer === null ? null : JSON.stringify(sepaTransfer),
    parentId: parentTaskId ?? projectId,
    title: input.title,
    notes: input.notes,
    status,
    needsClarification: kind !== "reference" && status === "captured"
      ? true
      : input.needsClarification ?? false,
    scope,
    privacyOwnerMemberId: input.privacyOwnerMemberId,
    ownerMemberId: input.ownerMemberId,
    ownerInheritanceMode: input.ownerInheritanceMode,
    physicalContextInheritanceMode: input.contextInheritanceMode ?? "inherit",
    createdByMemberId: input.createdByMemberId,
    dueDate:
      kind === "reference"
        ? null
        : recurrence.enabled
          ? recurrence.dueDate
          : input.dueDate ?? null,
    scheduledDate,
    revisitAt,
    availabilityRule: input.availabilityRule ?? null,
    priority: kind === "reference" ? null : input.priority ?? null,
    size: kind === "reference" ? null : input.size ?? null,
    repeatAfterDays,
    allowedDeviationDays,
    position: positionOverride,
  });

  if (input.reminders && input.reminders.length > 0) {
    insertReminders(db, task.id, input.reminders);
  }
  if (input.tagIds && input.tagIds.length > 0) {
    for (const tagId of input.tagIds) {
      db.insert(schema.workItemTags).values({ workItemId: task.id, tagId }).run();
    }
  }
  const contextIds = sortedIds(input.contextIds ?? []);
  assertPhysicalContextsExist(db, contextIds);
  for (const contextId of contextIds) {
    db.insert(schema.workItemPhysicalContexts)
      .values({ workItemId: task.id, contextId })
      .run();
  }
  if (options.deferProjection === true) {
    return {
      id: task.id,
      title: task.title,
      kind,
      status,
      projectId,
      dueDate: task.dueDate,
      scheduledDate,
      revisitAt,
      repeatAfterDays,
      reminders: input.reminders ?? [],
    };
  }
  return getTaskOrThrow(db, task.id, context);
}

export function createTask(
  db: Db,
  input: CreateTaskInput,
  context?: MutationContext,
) {
  return db.transaction((tx) =>
    createTaskInTransaction(tx as unknown as Db, input, context),
  );
}

/** Shared transactional implementation used by single and batch step creation. */
export function createTaskInTransaction(
  txDb: Db,
  input: CreateTaskInput,
  context?: MutationContext,
) {
    if (input.expectedParentProjectId !== undefined &&
        (input.parentTaskId == null || input.kind !== "reference")) {
      throw AppError.badRequest("malformed_request", "A material parent is required for this precondition.");
    }
    // A parentTaskId supplied through the general create contract is the same
    // structural mutation as POST /children. Route it through the canonical
    // child implementation so behavior cannot depend on the transport.
    if (input.parentTaskId != null) {
      return createChildTaskInTransaction(txDb, input.parentTaskId, input, context);
    }
    const projectId = input.projectId ?? null;
    const hadNextAction =
      projectId !== null ? projectHasNextAction(txDb, projectId) : true;
    const hadTaskPlan =
      projectId !== null ? projectHasTaskPlan(txDb, projectId) : true;
    const task = insertTask(txDb, input, context);
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "task_created",
      entityType: "task",
      entityTitle: task.title,
      taskId: task.id,
      projectId: task.projectId,
      metadata: {},
    });
    if (
      task.projectId !== null &&
      !hadNextAction &&
      projectHasNextAction(txDb, task.projectId)
    ) {
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "planning",
        reason: "project_next_action_added",
        entityType: "project",
        entityId: task.projectId,
        personalEligible: true,
      });
    } else if (
      task.projectId !== null &&
      !hadTaskPlan &&
      projectHasTaskPlan(txDb, task.projectId)
    ) {
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "planning",
        reason: "project_due_plan_added",
        entityType: "project",
        entityId: task.projectId,
        personalEligible: true,
      });
    }
    return task;
}

export function createChildTask(
  db: Db,
  parentTaskId: number,
  input: Omit<CreateTaskInput, "parentTaskId" | "projectId">,
  context?: MutationContext,
) {
  return db.transaction((tx) =>
    createChildTaskInTransaction(tx as unknown as Db, parentTaskId, input, context),
  );
}

/** Shared child-create implementation. */
export interface ChildTaskBatchState {
  parent: ReturnType<typeof getTaskOrThrow>;
  nextPosition: number;
  hasActionChild: boolean;
  hasOpenActionChild: boolean;
  hasNextAction: boolean;
  hasTaskPlan: boolean;
}

export function createChildTaskInTransaction(
  txDb: Db,
  parentTaskId: number,
  input: CreateTaskInput,
  context?: MutationContext,
  options?: { batchState?: undefined },
): ReturnType<typeof getTaskOrThrow>;
export function createChildTaskInTransaction(
  txDb: Db,
  parentTaskId: number,
  input: CreateTaskInput,
  context: MutationContext | undefined,
  options: { batchState: ChildTaskBatchState },
): TaskCreationFacts;
export function createChildTaskInTransaction(
  txDb: Db,
  parentTaskId: number,
  input: CreateTaskInput,
  context?: MutationContext,
  options: { batchState?: ChildTaskBatchState } = {},
): ReturnType<typeof getTaskOrThrow> | TaskCreationFacts {
    const batchState = options.batchState;
    const parent = batchState?.parent ?? getTaskOrThrow(txDb, parentTaskId, context);
    if (input.expectedParentProjectId !== undefined &&
        (parent.kind !== "reference" || parent.projectId !== input.expectedParentProjectId)) {
      throw AppError.conflict("stale_write_conflict", "The material destination changed. Choose a destination again.");
    }
    assertParentAcceptsChildren(txDb, parentTaskId, parent);
    const actionChildAlreadyExists = batchState
      ? batchState.hasActionChild
      : txDb.select({ id: schema.workItems.id }).from(schema.workItems)
          .where(and(
            eq(schema.workItems.role, "task"),
            eq(schema.workItems.parentId, parentTaskId),
            eq(schema.workItems.taskKind, "action"),
          )).get() !== undefined;
    if (parent.kind === "action" && parent.status === "captured" &&
        input.kind !== "reference" && !actionChildAlreadyExists) {
      txDb.update(schema.workItems).set({
        status: "active",
        needsClarification: false,
        revision: sql`${schema.workItems.revision} + 1`,
        updatedAt: nowIso(),
      }).where(eq(schema.workItems.id, parentTaskId)).run();
      recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: "task_status_changed",
        entityType: "task",
        entityTitle: parent.title,
        taskId: parentTaskId,
        projectId: parent.projectId,
        metadata: { previousStatus: "captured", nextStatus: "actionable", changedFields: ["status", "needsClarification"] },
      });
      if (batchState && parent.projectId !== null) {
        batchState.hasNextAction = projectHasNextAction(txDb, parent.projectId);
      }
    }
    const hadNextAction =
      parent.projectId === null
        ? true
        : batchState
          ? batchState.hasNextAction
          : projectHasNextAction(txDb, parent.projectId);
    const hadTaskPlan =
      parent.projectId === null
        ? true
        : batchState
          ? batchState.hasTaskPlan
          : projectHasTaskPlan(txDb, parent.projectId);
    const hadOpenChild = batchState
      ? batchState.hasOpenActionChild
      : txDb
          .select({ status: schema.workItems.status })
          .from(schema.workItems)
          .where(and(
            eq(schema.workItems.role, "task"),
            eq(schema.workItems.parentId, parentTaskId),
            eq(schema.workItems.taskKind, "action"),
          ))
          .all()
          .some((child) => child.status !== "done" && child.status !== "cancelled");
    const defaultChildStatus = parent.status === "someday" ? "someday" : "actionable";
    const childInput = input.kind === "reference"
      ? { ...input, parentTaskId }
      : { ...input, status: input.status ?? defaultChildStatus, parentTaskId };
    const task = batchState
      ? insertTask(txDb, childInput, context, batchState.nextPosition, { parentSnapshot: parent, deferProjection: true })
      : insertTask(txDb, childInput, context, undefined, { parentSnapshot: parent });
    if (batchState) {
      batchState.nextPosition += 1;
      if (task.kind === "action") {
        batchState.hasActionChild = true;
        if (task.status !== "done" && task.status !== "cancelled") {
          batchState.hasOpenActionChild = true;
        }
      }
      if (
        task.projectId !== null &&
        !batchState.hasNextAction &&
        task.kind === "action" &&
        task.status === "actionable"
      ) {
        // A newly inserted actionable child is a leaf with no dependencies
        // or waits, so this is the only possible false-to-true transition.
        batchState.hasNextAction = projectHasNextAction(txDb, task.projectId);
      }
      if (
        task.projectId !== null &&
        !batchState.hasTaskPlan &&
        task.kind === "action" &&
        task.status !== "done" &&
        task.status !== "cancelled" &&
        (task.dueDate !== null || task.scheduledDate !== null)
      ) {
        batchState.hasTaskPlan = true;
      }
    }
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "task_created",
      entityType: "task",
      entityTitle: task.title,
      taskId: task.id,
      projectId: task.projectId,
      metadata: {},
    });
    if (
      parent.size === "XL" &&
      task.kind === "action" &&
      !hadOpenChild &&
      task.status !== "done" &&
      task.status !== "cancelled"
    ) {
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "planning",
        reason: "task_broken_down",
        entityType: "task",
        entityId: parentTaskId,
        personalEligible: true,
      });
    } else if (
      task.projectId !== null &&
      !hadNextAction &&
      (batchState ? batchState.hasNextAction : projectHasNextAction(txDb, task.projectId))
    ) {
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "planning",
        reason: "project_next_action_added",
        entityType: "project",
        entityId: task.projectId,
        personalEligible: true,
      });
    } else if (
      task.projectId !== null &&
      !hadTaskPlan &&
      (batchState ? batchState.hasTaskPlan : projectHasTaskPlan(txDb, task.projectId))
    ) {
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "planning",
        reason: "project_due_plan_added",
        entityType: "project",
        entityId: task.projectId,
        personalEligible: true,
      });
    }
    if (!batchState) reconcileContextNotificationOpportunities(txDb, new Date());
    return task;
}

/** Creates one sibling immediately downstream of an existing task. */
export function createTaskSuccessor(
  db: Db,
  taskId: number,
  input: Omit<CreateTaskInput, "parentTaskId" | "projectId">,
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const predecessor = getTaskOrThrow(txDb, taskId, context);
    assertTreePrivacy(txDb, taskId);
    assertActionTask(predecessor, "createSuccessor");
    const privateRoot = predecessor.scope === "work" && predecessor.parentTaskId === null && predecessor.projectId === null;
    if (privateRoot && (input.ownerInheritanceMode === "none" ||
      (input.ownerMemberId != null && input.ownerMemberId !== predecessor.effectiveOwnerId))) {
      throw AppError.conflict("scope_mismatch", "A private successor must keep the same owner.");
    }
    const hadNextAction =
      predecessor.projectId === null
        ? true
        : projectHasNextAction(txDb, predecessor.projectId);
    const hadTaskPlan =
      predecessor.projectId === null
        ? true
        : projectHasTaskPlan(txDb, predecessor.projectId);
    const successorPosition = predecessor.position + 1;
    const laterSiblings = taskSiblings(txDb, predecessor.parentTaskId ?? predecessor.projectId, predecessor)
      .filter((item) => item.position >= successorPosition);
    for (const sibling of laterSiblings) {
      tx
        .update(schema.workItems)
        .set({
          position: sibling.position + 1,
          revision: sql`${schema.workItems.revision} + 1`,
          updatedAt: nowIso(),
        })
        .where(eq(schema.workItems.id, sibling.id))
        .run();
    }
    const successor = insertTask(txDb, {
      ...input,
      scope: predecessor.scope,
      ...(predecessor.privacyOwnerMemberId != null ? { privacyOwnerMemberId: predecessor.privacyOwnerMemberId } : {}),
      ...(privateRoot
        ? { ownerMemberId: predecessor.effectiveOwnerId, ownerInheritanceMode: "explicit" as const } : {}),
      status: input.status ?? "actionable",
      projectId: predecessor.projectId,
      parentTaskId: predecessor.parentTaskId,
    }, context, successorPosition);
    tx
      .insert(schema.taskDependencies)
      .values({ taskId: successor.id, dependsOnTaskId: predecessor.id })
      .run();
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "task_created",
      entityType: "task",
      entityTitle: successor.title,
      taskId: successor.id,
      projectId: successor.projectId,
      metadata: {
        relatedTaskIds: [predecessor.id],
        relatedTaskTitles: [predecessor.title],
      },
    });
    if (
      successor.projectId !== null &&
      !hadNextAction &&
      projectHasNextAction(txDb, successor.projectId)
    ) {
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "planning",
        reason: "project_next_action_added",
        entityType: "project",
        entityId: successor.projectId,
        personalEligible: true,
      });
    } else if (
      successor.projectId !== null &&
      !hadTaskPlan &&
      projectHasTaskPlan(txDb, successor.projectId)
    ) {
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "planning",
        reason: "project_due_plan_added",
        entityType: "project",
        entityId: successor.projectId,
        personalEligible: true,
      });
    }
    reconcileContextNotificationOpportunities(txDb, new Date());
    return successor;
  });
}

export interface UpdateTaskInput {
  title?: string;
  notes?: string;
  sepaTransfer?: SepaTransfer | null;
  status?: TaskStatus;
  needsClarification?: boolean;
  clarificationRevisitDate?: string | null;
  discussionRequested?: boolean;
  ownerMemberId?: number | null;
  ownerInheritanceMode?: InheritanceMode;
  contextInheritanceMode?: InheritanceMode;
  /** Only legal on a root task (no parent/project); cascades to the whole
   * subtree. Converting to "work" auto-assigns the acting member as owner
   * when no owner is set, since a work item is always owner-only. */
  scope?: WorkItemScope;
  dueDate?: string | null;
  scheduledDate?: string | null;
  revisitAt?: string | null;
  availabilityRule?: AvailabilityRule | null;
  externalWait?: {
    waitingFor?: string | null;
  } | null;
  priority?: number | null;
  size?: TaskSize | null;
  repeatAfterDays?: number | null;
  allowedDeviationDays?: number | null;
  completedOn?: string;
  reminders?: TaskReminderInput[];
  additionalNextAction?: boolean;
  tagIds?: number[];
  excludedTagIds?: number[];
  contextIds?: number[];
  expectedRevision?: number;
}

export function updateTask(
  db: Db,
  id: number,
  input: UpdateTaskInput,
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const currentTask = getTaskOrThrow(txDb, id, context);
    if (currentTask.kind === "reference") {
      assertReferenceCapableInput(input as unknown as Record<string, unknown>);
    }
    const currentExternalWait = tx
      .select()
      .from(schema.taskExternalWaits)
      .where(eq(schema.taskExternalWaits.taskId, id))
      .get();
    const requestedExternalWait: { waitingFor: string } | null =
      input.externalWait === undefined
        ? currentExternalWait
          ? { waitingFor: currentExternalWait.waitingFor?.trim() ?? "" }
          : null
        : input.externalWait === null
          ? null
          : { waitingFor: input.externalWait.waitingFor?.trim() ?? "" };
    if (input.sepaTransfer !== undefined && input.expectedRevision === undefined) {
      throw AppError.badRequest("request_body_invalid", "An expected revision is required when changing SEPA transfer details.", { taskId: id });
    }
    assertExpectedRevision("task", id, currentTask.revision, input.expectedRevision);
    const effectiveOwnerBefore = effectiveOwnerId(txDb, id);
    const changesOwnership = input.ownerMemberId !== undefined || input.ownerInheritanceMode !== undefined || input.scope !== undefined;
    if (changesOwnership) assertTreePrivacy(txDb, id);
    const descendantOwnerIds = changesOwnership
      ? repoGetDescendantIds(txDb, id)
      : [];
    const ownersBefore = descendantOwnerIds.length > 0 ? getEffectiveOwners(txDb) : null;
    const projectHadNextAction =
      currentTask.projectId !== null
        ? projectHasNextAction(txDb, currentTask.projectId)
        : true;
    const projectHadTaskPlan =
      currentTask.projectId !== null
        ? projectHasTaskPlan(txDb, currentTask.projectId)
        : true;
    if (input.title !== undefined && input.title.trim() === "") {
      throw AppError.badRequest(
        "task_title_required",
        "The task title must not be empty.",
        { taskId: id },
      );
    }
    const patch: Partial<typeof schema.workItems.$inferInsert> = {};
    const changedFields: string[] = [];
    if (input.sepaTransfer !== undefined) {
      const sepaTransfer = input.sepaTransfer === null
        ? null
        : normalizeSepaTransfer(input.sepaTransfer);
      const comparablePayment = (payment: SepaTransfer | null) =>
        payment === null ? null : Object.fromEntries(
          Object.entries(payment)
            .filter(([key, value]) => key !== "remittance" || value !== "")
            .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
        );
      if (
        JSON.stringify(comparablePayment(sepaTransfer)) !==
        JSON.stringify(comparablePayment(currentTask.sepaTransfer))
      ) {
        patch.sepaTransfer = sepaTransfer === null ? null : JSON.stringify(sepaTransfer);
        changedFields.push("sepaTransfer");
      }
    }
    const title = input.title?.trim();
    if (title !== undefined && title !== currentTask.title) {
      patch.title = title;
      changedFields.push("title");
    }
    if (input.notes !== undefined && input.notes !== currentTask.notes) {
      patch.notes = input.notes;
      changedFields.push("notes");
    }
    let nextStatus = input.status !== undefined
      ? normalizeTaskStatus(input.status, undefined, "actionable")
      : input.needsClarification === false && currentTask.status === "captured"
        ? "actionable"
        : undefined;
    const nextRepeatAfterDays =
      input.repeatAfterDays !== undefined
        ? input.repeatAfterDays
        : currentTask.repeatAfterDays;
    const nextAllowedDeviationDays =
      input.allowedDeviationDays !== undefined
        ? input.allowedDeviationDays
        : currentTask.allowedDeviationDays;
    const nextScheduledDate =
      input.scheduledDate !== undefined
        ? input.scheduledDate
        : currentTask.scheduledDate;
    const nextRevisitAt =
      input.revisitAt !== undefined ? input.revisitAt : currentTask.revisitAt;
    const hasExternalWait = requestedExternalWait !== null;
    const recurrenceAllowsBoth = nextRepeatAfterDays !== null;
    const allowsBoth = hasExternalWait || recurrenceAllowsBoth;
    if (input.externalWait !== undefined && requestedExternalWait !== null) {
      assertActionTask(currentTask, "updateTask");
      if (currentTask.status !== "actionable" && !(currentTask.status === "someday" && currentExternalWait)) {
        throw AppError.conflict(
          "external_wait_status_invalid",
          "Only actionable tasks can wait for an external event.",
          { taskId: id },
        );
      }
      if (nextRepeatAfterDays !== null) {
        throw AppError.conflict(
          "external_wait_recurring_forbidden",
          "Recurring tasks cannot use an external wait.",
          { taskId: id },
        );
      }
      if (!requestedExternalWait.waitingFor) {
        throw AppError.badRequest(
          "external_wait_reason_required",
          "An external wait requires a reason.",
          { taskId: id },
        );
      }
    }
    if (
      input.scheduledDate !== undefined &&
      input.revisitAt !== undefined &&
      input.scheduledDate !== null &&
      input.revisitAt !== null &&
      !allowsBoth
    ) {
      throw AppError.conflict(
        "task_schedule_before_available",
        "An ordinary task cannot have both a work plan and a revisit.",
        { taskId: id, scheduledDate: input.scheduledDate, revisitAt: input.revisitAt },
      );
    }
    let effectiveScheduledDate = nextScheduledDate;
    let effectiveRevisitAt = nextRevisitAt;
    if (!allowsBoth) {
      if (
        input.scheduledDate !== undefined &&
        input.revisitAt === undefined &&
        input.scheduledDate !== null
      ) {
        effectiveRevisitAt = null;
      } else if (
        input.revisitAt !== undefined &&
        input.scheduledDate === undefined &&
        input.revisitAt !== null
      ) {
        effectiveScheduledDate = null;
      }
    }
    if (
      (nextStatus === "done" || nextStatus === "cancelled") &&
      effectiveRevisitAt !== null
    ) {
      effectiveRevisitAt = null;
    }
    if ((nextStatus ?? currentTask.status) === "captured") {
      assertCapturedTaskShape("captured", {
        repeatAfterDays: nextRepeatAfterDays,
      });
      const hasDependency = tx
        .select({ id: schema.taskDependencies.id })
        .from(schema.taskDependencies)
        .where(
        or(
          eq(schema.taskDependencies.taskId, id),
          eq(schema.taskDependencies.dependsOnTaskId, id),
        ),
        )
        .get();
      if (currentExternalWait || hasDependency) {
        throw AppError.conflict(
        "task_promotion_invalid",
          "A captured inbox item cannot have waits or dependencies.",
        { taskId: id, reason: "captured_task_only_relations" },
        );
      }
    }
    const recurrence = recurrenceDates(
      nextRepeatAfterDays,
      nextAllowedDeviationDays,
      effectiveScheduledDate,
      input.dueDate,
    );
    const effectiveDueDate = recurrence.enabled
      ? recurrence.dueDate
      : input.dueDate !== undefined
        ? input.dueDate
        : currentTask.dueDate;
    const addsExecutionCommitment =
      (input.dueDate !== undefined && input.dueDate !== currentTask.dueDate && input.dueDate !== null) ||
      (input.scheduledDate !== undefined && input.scheduledDate !== currentTask.scheduledDate && input.scheduledDate !== null) ||
      (input.repeatAfterDays !== undefined && input.repeatAfterDays !== null && currentTask.repeatAfterDays === null) ||
      (input.reminders !== undefined && input.reminders.some((reminder) =>
        reminder.id === undefined || !currentTask.reminders.some((existing) => existing.id === reminder.id)));
    if (addsExecutionCommitment && (currentTask.status === "done" || currentTask.status === "cancelled") && nextStatus !== "actionable") {
      throw AppError.conflict(
        "task_reopen_required",
        "Reopen this completed or cancelled task before adding an execution commitment.",
        { taskId: id, currentStatus: currentTask.status, requiredStatus: "actionable" },
      );
    }
    if (currentExternalWait && nextRepeatAfterDays !== null) {
      throw AppError.conflict(
        "external_wait_recurring_forbidden",
        "Resolve the external wait before enabling recurrence.",
        { taskId: id },
      );
    }
    const recurringCompletion =
      nextStatus === "done" && recurrence.enabled;
    if (recurrence.enabled && currentTask.repeatAfterDays === null) {
      assertRecurringLeaf(txDb, id);
    }
    if (recurringCompletion) {
      assertRecurringLeaf(txDb, id);
      if (!input.completedOn || !isIsoCalendarDate(input.completedOn)) {
        throw AppError.badRequest(
          "recurrence_completion_date_required",
          "Recurring completion requires the browser-local completion date.",
          { taskId: id },
        );
      }
      if (input.expectedRevision === undefined) {
        throw AppError.badRequest(
          "recurrence_completion_revision_required",
          "Recurring completion requires the task revision.",
          { taskId: id },
        );
      }
    }
    const statusChanged =
      nextStatus !== undefined && nextStatus !== currentTask.status;
    if (statusChanged && nextStatus === "done") {
      assertAcceptanceCriteriaChecked(txDb, id);
    }
    const removingExternalWait =
      currentExternalWait !== undefined &&
      (input.externalWait === null ||
        (statusChanged && nextStatus !== "actionable" && nextStatus !== "someday"));
    if (statusChanged && nextStatus !== undefined && !recurringCompletion) {
      patch.status = storedTaskStatus(nextStatus);
      // Lifecycle and the clarification request are independent. Entering
      // capture requests clarification; other lifecycle transitions preserve
      // an existing request unless the caller explicitly resolves it.
      if (nextStatus === "captured") patch.needsClarification = true;
      else if (
        currentTask.status === "captured" &&
        input.needsClarification === undefined
      ) patch.needsClarification = false;
      patch.completedAt = nextStatus === "done" ? nowIso() : null;
      patch.cancelledAt = nextStatus === "cancelled" ? nowIso() : null;
      if (nextStatus === "done" || nextStatus === "cancelled") {
        patch.revisitAt = null;
        if (currentTask.revisitAt !== null) changedFields.push("revisitAt");
      }
      if (removingExternalWait) {
        changedFields.push("externalWait");
      }
    }
    if (
      input.needsClarification !== undefined &&
      input.needsClarification !== currentTask.needsClarification
    ) {
      patch.needsClarification = nextStatus === "captured"
        ? true
        : input.needsClarification;
      changedFields.push("needsClarification");
    }
    const nextNeedsClarification = nextStatus === "captured"
      ? true
      : input.needsClarification ?? (
          currentTask.status === "captured" && nextStatus === "actionable"
            ? false
            : currentTask.needsClarification
        );
    const clearsClarificationDeferral =
      input.needsClarification === true ||
      input.needsClarification === false ||
      (currentTask.status === "captured" && nextStatus === "actionable" && input.needsClarification === undefined);
    const nextClarificationRevisitDate = input.clarificationRevisitDate !== undefined
      ? input.clarificationRevisitDate
      : clearsClarificationDeferral
        ? null
        : currentTask.clarificationRevisitDate;
    // A recurring completion records the current occurrence, then leaves the
    // task open for its next scheduled occurrence. Its clarification state
    // therefore remains valid even though the requested transition is `done`.
    const resultingStatus = recurringCompletion
      ? currentTask.status
      : nextStatus ?? currentTask.status;
    if (
      nextClarificationRevisitDate !== null &&
      (!nextNeedsClarification ||
        ((resultingStatus === "done" || resultingStatus === "cancelled") &&
          input.clarificationRevisitDate !== undefined &&
          input.clarificationRevisitDate !== null))
    ) {
      throw AppError.conflict(
        "clarification_revisit_invalid",
        "Only work marked for clarification can be deferred, and terminal work cannot receive a new clarification revisit date.",
        { taskId: id },
      );
    }
    if (nextClarificationRevisitDate !== currentTask.clarificationRevisitDate) {
      patch.clarificationRevisitDate = nextClarificationRevisitDate;
      changedFields.push("clarificationRevisitDate");
    }
    if (
      input.discussionRequested !== undefined &&
      input.discussionRequested !== currentTask.discussionRequested
    ) {
      patch.discussionRequested = input.discussionRequested;
      changedFields.push("discussionRequested");
    }
    if (
      input.ownerMemberId !== undefined &&
      input.ownerMemberId !== currentTask.ownerMemberId
    ) {
      changedFields.push("ownerMemberId");
      patch.ownerMemberId = input.ownerMemberId;
    }
    if (
      input.ownerInheritanceMode !== undefined &&
      input.ownerInheritanceMode !== currentTask.ownerInheritanceMode
    ) {
      changedFields.push("ownerInheritanceMode");
      patch.ownerInheritanceMode = input.ownerInheritanceMode;
    }
    if (
      input.contextInheritanceMode !== undefined &&
      input.contextInheritanceMode !== currentTask.contextInheritanceMode
    ) {
      changedFields.push("contextInheritanceMode");
      patch.physicalContextInheritanceMode = input.contextInheritanceMode;
    }
    if (input.scope !== undefined && input.scope !== currentTask.scope) {
      if (currentTask.parentTaskId !== null || currentTask.projectId !== null) {
        throw AppError.conflict(
          "scope_edit_root_only",
          "Only a root task's scope can be changed; it always cascades to the whole subtree.",
          { taskId: id },
        );
      }
      patch.scope = input.scope;
      changedFields.push("scope");
      // A "work" item is always owner-only; default the owner to the
      // acting member if converting to "work" leaves nobody owning it,
      // and mark it "explicit" so effective-ownership derivations (which
      // "inherit" with no parent would otherwise resolve to nobody)
      // actually see it.
      const actingMemberId = actor(context);
      if (
        input.scope === "work" &&
        actingMemberId !== null &&
        (patch.ownerMemberId !== undefined
          ? patch.ownerMemberId
          : currentTask.ownerMemberId) === null
      ) {
        patch.ownerMemberId = actingMemberId;
        if (!changedFields.includes("ownerMemberId")) {
          changedFields.push("ownerMemberId");
        }
        if (
          input.ownerInheritanceMode === undefined &&
          currentTask.ownerInheritanceMode !== "explicit"
        ) {
          patch.ownerInheritanceMode = "explicit";
          if (!changedFields.includes("ownerInheritanceMode")) {
            changedFields.push("ownerInheritanceMode");
          }
        }
      }
    }
    if (changesOwnership) assertOwnerChangeVisible(txDb, id, patch, context);
    if (recurrence.enabled) {
      if (recurrence.dueDate !== currentTask.dueDate) {
        patch.dueDate = recurrence.dueDate;
        changedFields.push("dueDate");
      }
    } else if (
      input.dueDate !== undefined &&
      input.dueDate !== currentTask.dueDate
    ) {
      patch.dueDate = input.dueDate;
      changedFields.push("dueDate");
    }
    if (effectiveScheduledDate !== currentTask.scheduledDate) {
      patch.scheduledDate = effectiveScheduledDate;
      changedFields.push("scheduledDate");
    }
    if (
      effectiveRevisitAt !== currentTask.revisitAt
    ) {
      patch.revisitAt = effectiveRevisitAt;
      changedFields.push("revisitAt");
    }
    if (input.availabilityRule !== undefined &&
      JSON.stringify(input.availabilityRule) !== JSON.stringify(currentTask.availabilityRule)) {
      patch.availabilityRule = input.availabilityRule;
      changedFields.push("availabilityRule");
    }
    for (const field of [
      "priority",
      "size",
      "additionalNextAction",
    ] as const) {
      if (input[field] !== undefined && input[field] !== currentTask[field]) {
        patch[field] = input[field] as never;
        changedFields.push(field);
      }
    }
    if (
      input.repeatAfterDays !== undefined &&
      input.repeatAfterDays !== currentTask.repeatAfterDays
    ) {
      patch.repeatAfterDays = input.repeatAfterDays;
      changedFields.push("repeatAfterDays");
    }
    if (
      input.allowedDeviationDays !== undefined &&
      input.allowedDeviationDays !== currentTask.allowedDeviationDays
    ) {
      patch.allowedDeviationDays = input.allowedDeviationDays;
      changedFields.push("allowedDeviationDays");
    }
    let occurrence:
      | typeof schema.taskRecurrenceOccurrences.$inferSelect
      | null = null;
    if (recurringCompletion) {
      const completedOn = input.completedOn!;
      const scheduledDate = effectiveScheduledDate!;
      const deadlineDate = recurrence.dueDate!;
      const result = completedOn <= deadlineDate ? "hit" : "miss";
      occurrence = tx
        .insert(schema.taskRecurrenceOccurrences)
        .values({
          taskId: id,
          scheduledDate,
          deadlineDate,
          completedOn,
          completedAt: nowIso(),
          result,
        })
        .returning()
        .get();
      const followingScheduledDate = addCalendarDays(
        completedOn,
        nextRepeatAfterDays!,
      );
      patch.status = storedTaskStatus(currentTask.status);
      patch.completedAt = null;
      patch.cancelledAt = null;
      patch.scheduledDate = followingScheduledDate;
      patch.dueDate = addCalendarDays(
        followingScheduledDate,
        nextAllowedDeviationDays!,
      );
      patch.revisitAt = null;
      if (!changedFields.includes("revisitAt")) changedFields.push("revisitAt");
    }

    const existingTagIds = sortedIds(
      tx.select({ tagId: schema.workItemTags.tagId })
        .from(schema.workItemTags)
        .where(eq(schema.workItemTags.workItemId, id))
        .all()
        .map((row) => row.tagId),
    );
    const nextTagIds =
      input.tagIds === undefined ? existingTagIds : sortedIds(input.tagIds);
    const tagsChanged = !sameIds(existingTagIds, nextTagIds);
    const existingExcludedTagIds = sortedIds(
      tx.select({ tagId: schema.taskExcludedTags.tagId })
        .from(schema.taskExcludedTags)
        .where(eq(schema.taskExcludedTags.taskId, id))
        .all()
        .map((row) => row.tagId),
    );
    const nextExcludedTagIds =
      input.excludedTagIds === undefined
        ? existingExcludedTagIds
        : sortedIds(input.excludedTagIds);
    const excludedTagsChanged = !sameIds(
      existingExcludedTagIds,
      nextExcludedTagIds,
    );
    const existingContextIds = sortedIds(
      tx
        .select({ contextId: schema.workItemPhysicalContexts.contextId })
        .from(schema.workItemPhysicalContexts)
        .where(eq(schema.workItemPhysicalContexts.workItemId, id))
        .all()
        .map((row) => row.contextId),
    );
    const nextContextIds =
      input.contextIds === undefined
        ? existingContextIds
        : sortedIds(input.contextIds);
    assertPhysicalContextsExist(txDb, nextContextIds);
    const contextsChanged = !sameIds(existingContextIds, nextContextIds);

    if (Object.keys(patch).length > 0) {
      patch.updatedAt = nowIso();
      tx.update(schema.workItems).set(patch).where(eq(schema.workItems.id, id)).run();
    }
    if (patch.scope !== undefined) {
      const descendantIds = repoGetDescendantIds(txDb, id);
      const clearedProjectIds = cascadeDescendantScope(txDb, descendantIds, patch.scope);
      if (clearedProjectIds.length > 0) {
        closePendingResponsibilityHandoffs(txDb, "project", clearedProjectIds, actor(context));
      }
    }
    if (changesOwnership) assertTreePrivacy(txDb, id);
    if (removingExternalWait) {
      if (!changedFields.includes("externalWait")) {
        changedFields.push("externalWait");
      }
      tx.delete(schema.taskExternalWaits)
        .where(eq(schema.taskExternalWaits.taskId, id))
        .run();
    } else if (
      input.externalWait !== undefined &&
      requestedExternalWait !== null &&
      currentExternalWait?.waitingFor !== requestedExternalWait.waitingFor
    ) {
      const now = nowIso();
      if (currentExternalWait) {
        tx.update(schema.taskExternalWaits)
          .set({ waitingFor: requestedExternalWait.waitingFor, updatedAt: now })
          .where(eq(schema.taskExternalWaits.taskId, id))
          .run();
      } else {
        tx.insert(schema.taskExternalWaits)
          .values({ taskId: id, waitingFor: requestedExternalWait.waitingFor, createdAt: now, updatedAt: now })
          .run();
      }
      changedFields.push("externalWait");
    }

    if (tagsChanged) {
      tx.delete(schema.workItemTags).where(eq(schema.workItemTags.workItemId, id)).run();
      for (const tagId of nextTagIds) {
        tx.insert(schema.workItemTags).values({ workItemId: id, tagId }).run();
      }
    }
    if (excludedTagsChanged) {
      tx.delete(schema.taskExcludedTags)
        .where(eq(schema.taskExcludedTags.taskId, id))
        .run();
      for (const tagId of nextExcludedTagIds) {
        tx.insert(schema.taskExcludedTags).values({ taskId: id, tagId }).run();
      }
    }
    if (contextsChanged) {
      tx.delete(schema.workItemPhysicalContexts)
        .where(eq(schema.workItemPhysicalContexts.workItemId, id))
        .run();
      for (const contextId of nextContextIds) {
        tx.insert(schema.workItemPhysicalContexts)
          .values({ workItemId: id, contextId })
          .run();
      }
    }
    const remindersChanged =
      input.reminders !== undefined
        ? applyReminderDiff(txDb, id, input.reminders)
        : false;
    if (
      Object.keys(patch).length > 0 ||
      changedFields.includes("externalWait") ||
      tagsChanged ||
      excludedTagsChanged ||
      contextsChanged ||
      remindersChanged
    ) {
      touchTask(txDb, id);
    }
    const updated = getTaskOrThrow(txDb, id, context);
    if (effectiveOwnerBefore !== effectiveOwnerId(txDb, id) ||
      (patch.ownerMemberId !== undefined && patch.ownerMemberId !== currentTask.ownerMemberId) ||
      (patch.ownerInheritanceMode !== undefined && patch.ownerInheritanceMode !== currentTask.ownerInheritanceMode)) {
      closePendingResponsibilityHandoffs(txDb, "task", id, actor(context));
    }
    if (descendantOwnerIds.length > 0 && ownersBefore) {
      const ownerAfter = getEffectiveOwners(txDb);
      closePendingResponsibilityHandoffsForOwnerChanges(
        txDb,
        descendantOwnerIds,
        ownersBefore,
        ownerAfter,
        actor(context),
      );
    }
    if (recurringCompletion || (updated.status !== currentTask.status && (updated.status === "done" || updated.status === "cancelled"))) {
      closePendingResponsibilityHandoffs(txDb, "task", id, actor(context));
    }
    const effectiveOwnerAfter = effectiveOwnerId(txDb, id);
    // Editing reminders, a deadline (which changes relative occurrences), or
    // an effective-ownership change (which changes who the current/future
    // reminder recipients are) can make an already-enqueued-but-undelivered
    // `task_reminder` event stale: clear it so the next runner pass
    // re-resolves recipients/occurrences from scratch instead of firing with
    // obsolete recipient or timing.
    // Already-delivered events are untouched (they are just dedup/history
    // state); this only ever removes still-pending ones.
    if (
      remindersChanged ||
      changedFields.includes("dueDate") ||
      effectiveOwnerBefore !== effectiveOwnerAfter
    ) {
      deletePendingTaskReminderEvents(txDb, id);
    }
    const coalescedChangedFields = [
      ...changedFields,
      ...(tagsChanged ? ["tags"] : []),
      ...(excludedTagsChanged ? ["excludedTags"] : []),
      ...(contextsChanged ? ["contexts"] : []),
      ...(remindersChanged ? ["reminders"] : []),
    ];
    if (recurringCompletion && occurrence) {
      const updatedScheduledDate = updated.scheduledDate!;
      const updatedDueDate = updated.dueDate!;
      const activityEventId = recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: "task_status_changed",
        entityType: "task",
        entityTitle: updated.title,
        taskId: id,
        projectId: updated.projectId,
        metadata: {
          previousStatus: currentTask.status as TaskStatus,
          nextStatus: updated.status as TaskStatus,
          before: {
            effectiveOwnerId: effectiveOwnerBefore,
            dueDate: currentTask.dueDate,
            scheduledDate: currentTask.scheduledDate,
            revisitAt: currentTask.revisitAt,
            executable: currentTask.executable,
            blocked: currentTask.blocked,
            taskKind: currentTask.kind,
            projectId: currentTask.projectId,
          },
          after: {
            effectiveOwnerId: effectiveOwnerAfter,
            dueDate: updated.dueDate,
            scheduledDate: updated.scheduledDate,
            revisitAt: updated.revisitAt,
            executable: updated.executable,
            blocked: updated.blocked,
            taskKind: updated.kind,
            projectId: updated.projectId,
          },
          recurrenceOccurrenceId: occurrence.id,
          recurrenceResult: occurrence.result,
          occurrenceScheduledDate: occurrence.scheduledDate,
          occurrenceDeadlineDate: occurrence.deadlineDate,
          occurrenceCompletedOn: occurrence.completedOn,
          nextScheduledDate: updatedScheduledDate,
          nextDeadlineDate: updatedDueDate,
          ...(coalescedChangedFields.length > 0
            ? { changedFields: coalescedChangedFields }
            : {}),
        },
      });
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "completion",
        reason: "task_completed",
        entityType: "task_occurrence",
        entityId: occurrence.id,
        personalEligible:
          effectiveOwnerBefore === null ||
          effectiveOwnerBefore === actor(context),
      });
      if (occurrence.result === "miss") {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: effectiveOwnerBefore,
          category: "completion",
          reason: "recurrence_missed",
          entityType: "task_occurrence",
          entityId: occurrence.id,
          personalEligible: effectiveOwnerBefore !== null,
        });
      }
    } else if (statusChanged) {
      const activityEventId = recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: "task_status_changed",
        entityType: "task",
        entityTitle: updated.title,
        taskId: id,
        projectId: updated.projectId,
        metadata: {
          previousStatus: currentTask.status as TaskStatus,
          nextStatus: updated.status as TaskStatus,
          before: {
            effectiveOwnerId: effectiveOwnerBefore,
            executable: currentTask.executable,
            blocked: currentTask.blocked,
            taskKind: currentTask.kind,
            projectId: currentTask.projectId,
          },
          after: {
            effectiveOwnerId: effectiveOwnerAfter,
            executable: updated.executable,
            blocked: updated.blocked,
            taskKind: updated.kind,
            projectId: updated.projectId,
          },
          ...(coalescedChangedFields.length > 0
            ? { changedFields: coalescedChangedFields }
            : {}),
        },
      });
      if (updated.status === "done") {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "completion",
          reason: "task_completed",
          entityType: "task",
          entityId: id,
          personalEligible:
            effectiveOwnerBefore === null ||
            effectiveOwnerBefore === actor(context),
        });
      } else if (currentTask.status === "done") {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "task_completed",
          entityType: "task",
          entityId: id,
        });
      } else if (
        currentTask.status === "captured" &&
        updated.status === "actionable"
      ) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "task_clarified",
          entityType: "task",
          entityId: id,
          personalEligible: true,
        });
      } else if (
        currentTask.status === "actionable" &&
        updated.status === "captured"
      ) {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "task_clarified",
          entityType: "task",
          entityId: id,
        });
      }
      if (updated.projectId !== null && updated.status !== "done") {
        if (
          projectHadNextAction &&
          !projectHasNextAction(txDb, updated.projectId)
        ) {
          neutralizeContribution(txDb, {
            activityEventId,
            reason: "project_next_action_added",
            entityType: "project",
            entityId: updated.projectId,
          });
        }
        if (
          projectHadTaskPlan &&
          !projectHasTaskPlan(txDb, updated.projectId)
        ) {
          neutralizeContribution(txDb, {
            activityEventId,
            reason: "project_due_plan_added",
            entityType: "project",
            entityId: updated.projectId,
          });
        }
      }
    } else if (changedFields.length > 0) {
      const activityEventId = recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: "task_updated",
        entityType: "task",
        entityTitle: updated.title,
        taskId: id,
        projectId: updated.projectId,
        metadata: {
          changedFields: coalescedChangedFields,
          before: {
            effectiveOwnerId: effectiveOwnerBefore,
            dueDate: currentTask.dueDate,
            scheduledDate: currentTask.scheduledDate,
            revisitAt: currentTask.revisitAt,
            executable: currentTask.executable,
            blocked: currentTask.blocked,
            taskKind: currentTask.kind,
            projectId: currentTask.projectId,
          },
          after: {
            effectiveOwnerId: effectiveOwnerAfter,
            dueDate: updated.dueDate,
            scheduledDate: updated.scheduledDate,
            revisitAt: updated.revisitAt,
            executable: updated.executable,
            blocked: updated.blocked,
            taskKind: updated.kind,
            projectId: updated.projectId,
          },
        },
      });
      if (
        effectiveOwnerBefore === null &&
        effectiveOwnerAfter !== null &&
        updated.status === "actionable"
      ) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "task_assigned",
          entityType: "task",
          entityId: id,
          personalEligible: true,
        });
      } else if (
        currentTask.size === null &&
        updated.size !== null &&
        updated.status !== "done" &&
        updated.status !== "cancelled"
      ) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "task_estimated",
          entityType: "task",
          entityId: id,
          personalEligible: true,
        });
      } else if (
        currentTask.dueDate === null &&
        currentTask.scheduledDate === null &&
        (updated.dueDate !== null || updated.scheduledDate !== null) &&
        updated.status !== "done" &&
        updated.status !== "cancelled"
      ) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "task_planned",
          entityType: "task",
          entityId: id,
          personalEligible: true,
        });
      } else if (
        updated.projectId !== null &&

        !projectHadNextAction &&
        projectHasNextAction(txDb, updated.projectId)
      ) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "project_next_action_added",
          entityType: "project",
          entityId: updated.projectId,
          personalEligible: true,
        });
      } else if (
        updated.projectId !== null &&

        !projectHadTaskPlan &&
        projectHasTaskPlan(txDb, updated.projectId)
      ) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "project_due_plan_added",
          entityType: "project",
          entityId: updated.projectId,
          personalEligible: true,
        });
      }

      if (effectiveOwnerBefore !== null && effectiveOwnerAfter === null) {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "task_assigned",
          entityType: "task",
          entityId: id,
        });
      }
      if (currentTask.size !== null && updated.size === null) {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "task_estimated",
          entityType: "task",
          entityId: id,
        });
      }
      if (
        (currentTask.dueDate !== null ||
          currentTask.scheduledDate !== null) &&
        updated.dueDate === null &&
        updated.scheduledDate === null
      ) {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "task_planned",
          entityType: "task",
          entityId: id,
        });
      }
      if (updated.projectId !== null) {
        if (
          projectHadNextAction &&
          !projectHasNextAction(txDb, updated.projectId)
        ) {
          neutralizeContribution(txDb, {
            activityEventId,
            reason: "project_next_action_added",
            entityType: "project",
            entityId: updated.projectId,
          });
        }
        if (
          projectHadTaskPlan &&
          !projectHasTaskPlan(txDb, updated.projectId)
        ) {
          neutralizeContribution(txDb, {
            activityEventId,
            reason: "project_due_plan_added",
            entityType: "project",
            entityId: updated.projectId,
          });
        }
      }
    } else if (tagsChanged || excludedTagsChanged || contextsChanged) {
      recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: contextsChanged ? "task_contexts_changed" : "task_tags_changed",
        entityType: "task",
        entityTitle: updated.title,
        taskId: id,
        projectId: updated.projectId,
        metadata: {},
      });
    }
    const retirementTime = new Date();
    if (recurringCompletion || (
      changedFields.includes("scheduledDate") &&
      updated.scheduledDate !== null &&
      updated.scheduledDate > householdToday(txDb, retirementTime)
    )) {
      retireTaskContextOpportunities(txDb, id, retirementTime);
    }
    if (statusChanged || recurringCompletion || contextsChanged || changedFields.some((field) =>
      ["ownerMemberId", "ownerInheritanceMode", "contextInheritanceMode", "scope",
        "dueDate", "scheduledDate", "revisitAt", "availabilityRule", "externalWait",
        "additionalNextAction", "needsClarification"].includes(field))) {
      reconcileContextNotificationOpportunities(txDb, new Date());
    }
    return updated;
  });
}

export function appendTaskNotes(
  db: Db,
  id: number,
  content: string,
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const task = getTaskOrThrow(txDb, id);
    const notes = appendNoteContent(task.notes, content);
    if (notes === task.notes) return task;
    const updated = tx
      .update(schema.workItems)
      .set({
        notes,
        revision: sql`${schema.workItems.revision} + 1`,
        updatedAt: nowIso(),
      })
      .where(eq(schema.workItems.id, id))
      .returning()
      .get();
    const returned = getTaskOrThrow(txDb, id);
    recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "task_updated",
      entityType: "task",
      entityTitle: returned.title,
      taskId: id,
      projectId: returned.projectId,
      metadata: { changedFields: ["notesAppended"] },
    });
    return returned;
  });
}

export function deleteTask(db: Db, id: number, context?: MutationContext) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const task = getTaskOrThrow(txDb, id, context);
    assertTreePrivacy(txDb, id);
    const descendantIds = repoGetDescendantIds(txDb, id);
    const affectedCount = descendantIds.length + 1;
    const projectHadNextAction =
      task.projectId === null ? true : projectHasNextAction(txDb, task.projectId);
    const projectHadTaskPlan =
      task.projectId === null ? true : projectHasTaskPlan(txDb, task.projectId);
    const parent =
      task.parentTaskId === null
        ? null
        : getTaskOrThrow(txDb, task.parentTaskId);
    const recurrenceOccurrenceIds = txDb
      .select({ id: schema.taskRecurrenceOccurrences.id })
      .from(schema.taskRecurrenceOccurrences)
      .where(
        inArray(
          schema.taskRecurrenceOccurrences.taskId,
          [id, ...descendantIds],
        ),
      )
      .all()
      .map((row) => row.id);
    // Deleting the task cascades to descendants via parentTaskId, but that
    // internal cascade does not clean up each descendant's own shared
    // work_items row, so retire the whole subtree's ids explicitly here
    // (deleting each work_items row also cascades to its tasks row).
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "task_deleted",
      entityType: "task",
      entityTitle: task.title,
      taskId: id,
      projectId: task.projectId,
      metadata: {
        scope: task.scope,
        affectedWorkItemId: id,
        affectedEntityType: "task",
        ...(affectedCount > 1 ? { affectedCount } : {}),
        before: {
          status: task.status,
          ownerMemberId: task.ownerMemberId,
          effectiveOwnerId: effectiveOwnerId(txDb, id),
          projectId: task.projectId,
          taskKind: task.kind ?? undefined,
        },
      },
    });
    const deletedIds = [id, ...descendantIds];
    const nestedProjectIds = txDb.select({ id: schema.workItems.id })
      .from(schema.workItems)
      .where(and(inArray(schema.workItems.id, deletedIds), eq(schema.workItems.role, "story")))
      .all()
      .map((row) => row.id);
    closePendingResponsibilityHandoffs(txDb, "task", deletedIds, actor(context));
    closePendingResponsibilityHandoffs(txDb, "project", nestedProjectIds, actor(context));
    tx.delete(schema.workItems)
      .where(inArray(schema.workItems.id, deletedIds))
      .run();
    for (const taskId of [id, ...descendantIds]) {
      neutralizeEntityContributions(txDb, {
        activityEventId,
        entityType: "task",
        entityId: taskId,
      });
    }
    for (const occurrenceId of recurrenceOccurrenceIds) {
      neutralizeEntityContributions(txDb, {
        activityEventId,
        entityType: "task_occurrence",
        entityId: occurrenceId,
      });
    }
    if (
      parent?.size === "XL" &&
      !txDb
        .select({ id: schema.workItems.id })
        .from(schema.workItems)
        .where(and(eq(schema.workItems.role, "task"), eq(schema.workItems.parentId, parent.id)))
        .get()
    ) {
      neutralizeContribution(txDb, {
        activityEventId,
        reason: "task_broken_down",
        entityType: "task",
        entityId: parent.id,
      });
    }
    if (task.projectId !== null) {
      if (
        projectHadNextAction &&
        !projectHasNextAction(txDb, task.projectId)
      ) {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "project_next_action_added",
          entityType: "project",
          entityId: task.projectId,
        });
      }
      if (
        projectHadTaskPlan &&
        !projectHasTaskPlan(txDb, task.projectId)
      ) {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "project_due_plan_added",
          entityType: "project",
          entityId: task.projectId,
        });
      }
    }
    reconcileContextNotificationOpportunities(txDb, new Date());
  });
}
