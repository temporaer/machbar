/**
 * Task lifecycle transitions: complete/cancel/reopen/clarify, and the
 * review-acknowledgement timestamp.
 */
import { eq, sql } from "drizzle-orm";
import { calendarDateForInstant, DEFAULT_HOUSEHOLD_TIMEZONE } from "@machbar/shared";
import type { TaskStatus } from "@machbar/shared";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { AppError } from "../errors.js";
import { reconcileContextNotificationOpportunities } from "../integrations/homeAssistant.js";
import {
  neutralizeContribution,
  recordActivity,
  recordContribution,
  closePendingResponsibilityHandoffs,
} from "../repo/index.js";
import { getTaskOrThrow, listDescendants, updateTask } from "./taskCrud.js";
import { assertActionTask } from "./taskKindGuard.js";
import { assertAcceptanceCriteriaChecked, checkCriteriaForCompletion } from "./acceptanceCriteria.js";
import { Graph } from "./graph.js";
import {
  MutationContext,
  actor,
  assertExpectedRevision,
  effectiveOwnerId,
  nowIso,
  projectHasNextAction,
  projectHasTaskPlan,
} from "./workItemShared.js";

export function acknowledgeTaskReview(
  db: Db,
  id: number,
  expectedRevision?: number,
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const task = getTaskOrThrow(txDb, id, context);
    assertActionTask(task, "acknowledgeTaskReview");
    assertExpectedRevision("task", id, task.revision, expectedRevision);
    const updated = tx
      .update(schema.workItems)
      .set({
        reviewedAt: nowIso(),
        revision: sql`${schema.workItems.revision} + 1`,
      })
      .where(eq(schema.workItems.id, id))
      .returning()
      .get();
    const returned = getTaskOrThrow(txDb, id, context);
    recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "task_updated",
      entityType: "task",
      entityTitle: returned.title,
      taskId: id,
      projectId: returned.projectId,
      metadata: { changedFields: ["reviewedAt"] },
    });
    return returned;
  });
}

// ---------------------------------------------------------------------------
// Complete / cancel / reopen with explicit descendants policy
// ---------------------------------------------------------------------------

export type DescendantsPolicy =
  | "leave_open"
  | "complete_children"
  | "cancel_children";
export type CompleteDescendantsPolicy = DescendantsPolicy;
export type CancelDescendantsPolicy = DescendantsPolicy;

function openDescendants(db: Db, id: number, context?: MutationContext) {
  // References are transparent containers for this check: an action's
  // completion/cancellation prompt (and its cascade) only ever considers
  // open *actionable* descendants. A reference itself is never included
  // here and must never be mutated by a completion/cancellation cascade,
  // even when it sits between the ancestor action and an open descendant
  // action.
  return listDescendants(db, id, context).filter(
    (t) => t.kind === "action" && t.status !== "done" && t.status !== "cancelled",
  );
}

export function completeTask(
  db: Db,
  id: number,
  descendantsPolicy?: CompleteDescendantsPolicy,
  context?: MutationContext,
  completedOn?: string,
  expectedRevision?: number,
  criteriaToCheck: readonly number[] = [],
) {
  const current = getTaskOrThrow(db, id, context);
  assertActionTask(current, "complete");
  if (current.repeatAfterDays !== null) {
    return db.transaction((tx) => {
      const txDb = tx as unknown as Db;
      const task = getTaskOrThrow(txDb, id, context);
      assertExpectedRevision("task", id, task.revision, expectedRevision);
      if (task.status !== "done") checkCriteriaForCompletion(txDb, id, criteriaToCheck, context);
      return updateTask(txDb, id, { status: "done", completedOn, expectedRevision: task.revision }, context);
    });
  }
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const task = getTaskOrThrow(txDb, id, context);
    assertExpectedRevision("task", id, task.revision, expectedRevision);
    if (task.status !== "done") checkCriteriaForCompletion(txDb, id, criteriaToCheck, context);
    const graphBefore = Graph.load(txDb);
    const dependentTaskIds = tx
      .select({ taskId: schema.taskDependencies.taskId })
      .from(schema.taskDependencies)
      .where(eq(schema.taskDependencies.dependsOnTaskId, id))
      .all()
      .map((row) => row.taskId);
    const openChildren = openDescendants(txDb, id, context);
    const descendantsOnly =
      task.status === "done" &&
      descendantsPolicy !== undefined &&
      descendantsPolicy !== "leave_open" &&
      openChildren.length > 0;
    if (
      task.status === "done" &&
      !descendantsOnly
    ) {
      return task;
    }
    if (openChildren.length > 0 && descendantsPolicy === undefined) {
      throw new AppError(
        409,
        "descendants_policy_required",
        "A descendants policy is required because this task has open children.",
        {
          taskId: id,
          transition: "complete",
          openChildrenCount: openChildren.length,
          options: ["leave_open", "complete_children", "cancel_children"],
        },
      );
    }
    const recurringOpenChildren = openChildren.filter(
      (child) => child.repeatAfterDays !== null,
    );
    if (
      descendantsPolicy === "complete_children" &&
      recurringOpenChildren.length > 0
    ) {
      throw AppError.conflict(
        "recurring_descendant_completion_required",
        "Recurring subtasks must be completed individually.",
        {
          taskId: id,
          recurringTaskIds: recurringOpenChildren.map((child) => child.id),
        },
      );
    }
    if (descendantsPolicy === "complete_children") {
      for (const child of openChildren) assertAcceptanceCriteriaChecked(txDb, child.id);
    }
    const now = nowIso();
    if (!descendantsOnly) {
      tx.update(schema.workItems)
        .set({
          status: "done",
          completedAt: now,
          revision: sql`${schema.workItems.revision} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.workItems.id, id))
        .run();
      tx.delete(schema.taskExternalWaits)
        .where(eq(schema.taskExternalWaits.taskId, id))
        .run();
    }

    if (
      descendantsPolicy === "complete_children" ||
      descendantsPolicy === "cancel_children"
    ) {
      const descendantStatus =
        descendantsPolicy === "complete_children" ? "done" : "cancelled";
      for (const child of openChildren) {
        tx.update(schema.workItems)
          .set({
            status: descendantStatus,
            completedAt: descendantStatus === "done" ? now : null,
            cancelledAt: descendantStatus === "cancelled" ? now : null,
            revision: sql`${schema.workItems.revision} + 1`,
            updatedAt: now,
          })
          .where(eq(schema.workItems.id, child.id))
          .run();
        tx.delete(schema.taskExternalWaits)
          .where(eq(schema.taskExternalWaits.taskId, child.id))
          .run();
      }
    }
    const updated = getTaskOrThrow(txDb, id, context);
    closePendingResponsibilityHandoffs(txDb, "task", [id, ...(descendantsPolicy && descendantsPolicy !== "leave_open" ? openChildren.map((child) => child.id) : [])], actor(context));
    const graphAfter = Graph.load(txDb);
    const newlyExecutable = dependentTaskIds
      .map((taskId) => ({
        before: graphBefore.tasksById.get(taskId),
        after: graphAfter.tasksById.get(taskId),
      }))
      .filter(
        (value) =>
          value.before !== undefined &&
          value.after !== undefined &&
          !value.before.executable &&
          value.after.executable,
      );
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: descendantsOnly
        ? "task_descendants_status_changed"
        : "task_status_changed",
      entityType: "task",
      entityTitle: updated.title,
      taskId: id,
      projectId: updated.projectId,
      metadata: descendantsOnly
        ? {
            nextStatus:
              descendantsPolicy === "complete_children" ? "done" : "cancelled",
            affectedCount: openChildren.length,
          }
        : {
            previousStatus: task.status as TaskStatus,
            nextStatus: "done",
          ...(newlyExecutable.length > 0
            ? {
                newlyExecutableTaskIds: newlyExecutable.map(
                  (value) => value.after!.id,
                ),
              }
            : {}),
            ...(descendantsPolicy !== undefined &&
            descendantsPolicy !== "leave_open"
              ? { affectedCount: openChildren.length + 1 }
              : {}),
          },
    });
    if (!descendantsOnly) {
      const ownerId = effectiveOwnerId(txDb, id);
      recordContribution(txDb, {
        activityEventId,
        actorMemberId: actor(context),
        category: "completion",
        reason: "task_completed",
        entityType: "task",
        entityId: id,
        personalEligible: ownerId === null || ownerId === actor(context),
      });
    }
    reconcileContextNotificationOpportunities(txDb, new Date(now));
    return updated;
  });
}

export function cancelTask(
  db: Db,
  id: number,
  descendantsPolicy?: CancelDescendantsPolicy,
  context?: MutationContext,
  expectedRevision?: number,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const task = getTaskOrThrow(txDb, id, context);
    assertActionTask(task, "cancel");
    assertExpectedRevision("task", id, task.revision, expectedRevision);
    const projectHadNextAction =
      task.projectId === null ? true : projectHasNextAction(txDb, task.projectId);
    const projectHadTaskPlan =
      task.projectId === null ? true : projectHasTaskPlan(txDb, task.projectId);
    const openChildren = openDescendants(txDb, id, context);
    const descendantsOnly =
      task.status === "cancelled" &&
      descendantsPolicy !== undefined &&
      descendantsPolicy !== "leave_open" &&
      openChildren.length > 0;
    if (
      task.status === "cancelled" &&
      !descendantsOnly
    ) {
      return task;
    }
    if (openChildren.length > 0 && descendantsPolicy === undefined) {
      throw new AppError(
        409,
        "descendants_policy_required",
        "A descendants policy is required because this task has open children.",
        {
          taskId: id,
          transition: "cancel",
          openChildrenCount: openChildren.length,
          options: ["leave_open", "complete_children", "cancel_children"],
        },
      );
    }
    const recurringOpenChildren = openChildren.filter(
      (child) => child.repeatAfterDays !== null,
    );
    if (
      descendantsPolicy === "complete_children" &&
      recurringOpenChildren.length > 0
    ) {
      throw AppError.conflict(
        "recurring_descendant_completion_required",
        "Recurring subtasks must be completed individually.",
        {
          taskId: id,
          recurringTaskIds: recurringOpenChildren.map((child) => child.id),
        },
      );
    }
    const now = nowIso();
    if (!descendantsOnly) {
      tx.update(schema.workItems)
        .set({
          status: "cancelled",
          cancelledAt: now,
          revision: sql`${schema.workItems.revision} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.workItems.id, id))
        .run();
      tx.delete(schema.taskExternalWaits)
        .where(eq(schema.taskExternalWaits.taskId, id))
        .run();
    }

    if (
      descendantsPolicy === "complete_children" ||
      descendantsPolicy === "cancel_children"
    ) {
      const descendantStatus =
        descendantsPolicy === "complete_children" ? "done" : "cancelled";
      for (const child of openChildren) {
        tx.update(schema.workItems)
          .set({
            status: descendantStatus,
            completedAt: descendantStatus === "done" ? now : null,
            cancelledAt: descendantStatus === "cancelled" ? now : null,
            revision: sql`${schema.workItems.revision} + 1`,
            updatedAt: now,
          })
          .where(eq(schema.workItems.id, child.id))
          .run();
        tx.delete(schema.taskExternalWaits)
          .where(eq(schema.taskExternalWaits.taskId, child.id))
          .run();
      }
    }
    const updated = getTaskOrThrow(txDb, id, context);
    closePendingResponsibilityHandoffs(txDb, "task", [id, ...(descendantsPolicy && descendantsPolicy !== "leave_open" ? openChildren.map((child) => child.id) : [])], actor(context));
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: descendantsOnly
        ? "task_descendants_status_changed"
        : "task_status_changed",
      entityType: "task",
      entityTitle: updated.title,
      taskId: id,
      projectId: updated.projectId,
      metadata: descendantsOnly
        ? {
            nextStatus:
              descendantsPolicy === "complete_children" ? "done" : "cancelled",
            affectedCount: openChildren.length,
          }
        : {
            previousStatus: task.status as TaskStatus,
            nextStatus: "cancelled",
            ...(descendantsPolicy !== undefined &&
            descendantsPolicy !== "leave_open"
              ? { affectedCount: openChildren.length + 1 }
              : {}),
          },
    });
    if (!descendantsOnly && task.status === "done") {
      neutralizeContribution(txDb, {
        activityEventId,
        reason: "task_completed",
        entityType: "task",
        entityId: id,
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
    reconcileContextNotificationOpportunities(txDb, new Date(now));
    return updated;
  });
}

export function reopenTask(
  db: Db,
  id: number,
  context?: MutationContext,
  expectedRevision?: number,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const task = getTaskOrThrow(txDb, id, context);
    assertActionTask(task, "reopen");
    assertExpectedRevision("task", id, task.revision, expectedRevision);
    if (task.status === "actionable") return task;
    const now = nowIso();
    tx.update(schema.workItems)
      .set({
        status: "active",
        completedAt: null,
        cancelledAt: null,
        revision: sql`${schema.workItems.revision} + 1`,
        updatedAt: now,
      })
      .where(eq(schema.workItems.id, id))
      .run();
    const updated = getTaskOrThrow(txDb, id, context);
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "task_status_changed",
      entityType: "task",
      entityTitle: updated.title,
      taskId: id,
      projectId: updated.projectId,
      metadata: {
        previousStatus: task.status as TaskStatus,
        nextStatus: "actionable",
      },
    });
    neutralizeContribution(txDb, {
      activityEventId,
      reason: "task_completed",
      entityType: "task",
      entityId: id,
    });
    reconcileContextNotificationOpportunities(txDb, new Date());
    return updated;
  });
}

export function clarifyTask(
  db: Db,
  id: number,
  expectedRevision?: number,
  context?: MutationContext,
) {
  // Resolving a clarification only promotes captured work. An active,
  // scheduled or waiting commitment keeps its lifecycle while its separate
  // clarification flag is cleared.
  return updateTask(db, id, { needsClarification: false, expectedRevision }, context);
}

/** Defer only the clarification queue entry; execution planning is untouched. */
export function deferTaskClarification(
  db: Db,
  id: number,
  clarificationRevisitDate: string,
  expectedRevision: number,
  context?: MutationContext,
) {
  const timezone = db
    .select({ value: schema.householdSettings.value })
    .from(schema.householdSettings)
    .where(eq(schema.householdSettings.key, "timezone"))
    .get()?.value ?? DEFAULT_HOUSEHOLD_TIMEZONE;
  const today = calendarDateForInstant(nowIso(), timezone);
  if (today !== null && clarificationRevisitDate <= today) {
    throw AppError.badRequest(
      "clarification_revisit_invalid",
      "Choose a clarification revisit date after today.",
      { taskId: id, clarificationRevisitDate, today },
    );
  }
  return updateTask(
    db,
    id,
    { clarificationRevisitDate, expectedRevision },
    context,
  );
}
