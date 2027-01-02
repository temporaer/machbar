/**
 * Story lifecycle transitions (`backlog -> active -> done`, with `archived`
 * a terminal retirement reachable from any non-archived point) and the
 * review-acknowledgement timestamp.
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { ProjectStatus } from "@machbar/shared";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { AppError } from "../errors.js";
import { reconcileContextNotificationOpportunities } from "../integrations/homeAssistant.js";
import {
  neutralizeContribution,
  recordActivity,
  recordContribution,
  closePendingResponsibilityHandoffs,
  closePendingResponsibilityHandoffsForOwnerChanges,
  getEffectiveOwners,
} from "../repo/index.js";
import { getProjectOrThrow } from "./storyCrud.js";
import {
  activateProjectFromWorkflow,
} from "./commitmentActivation.js";
import {
  MutationContext,
  actor,
  assertExpectedRevision,
  nowIso,
} from "./workItemShared.js";
import { Graph } from "./graph.js";
import { moveTask } from "./structuralMoves.js";
import { cancelTask } from "./taskWorkflow.js";
import { checkCriteriaForCompletion } from "./acceptanceCriteria.js";
import { getTaskIdsForStory } from "../repo/treeRepo.js";
import { assertTreePrivacy } from "./treePrivacy.js";

// ---------------------------------------------------------------------------
// Explicit workflow transitions
// ---------------------------------------------------------------------------
//
// A story moves through `backlog -> active -> completed`. `archived` is a
// terminal retirement state reachable from any non-archived status, but it
// is not itself another parking state: the only way out is an explicit
// `return_to_backlog`, after which normal activation rules apply again.
// There is no direct `archived -> active` transition. Every transition is
// its own small, transactional function; `availableProjectWorkflowActions`
// is the single source of truth both for validating a requested transition
// and for advertising which actions are currently legal in API responses.

export type ProjectWorkflowAction =
  | "activate"
  | "return_to_backlog"
  | "complete"
  | "reopen"
  | "archive";

const workflowActionsByStatus: Record<ProjectStatus, ProjectWorkflowAction[]> = {
  backlog: ["activate", "archive"],
  active: ["return_to_backlog", "complete", "archive"],
  completed: ["reopen", "archive"],
  archived: ["return_to_backlog"],
};

export function availableProjectWorkflowActions(
  status: ProjectStatus,
): ProjectWorkflowAction[] {
  return workflowActionsByStatus[status];
}

function assertWorkflowAction(
  project: { id: number; status: string },
  action: ProjectWorkflowAction,
) {
  const status = project.status as ProjectStatus;
  if (!availableProjectWorkflowActions(status).includes(action)) {
    throw AppError.conflict(
      "project_transition_invalid",
      "The requested project status transition is not allowed.",
      {
        projectId: project.id,
        currentStatus: status,
        action,
        allowedActions: availableProjectWorkflowActions(status),
      },
    );
  }
}

export interface ActivateProjectInput {
  ownerMemberId?: number | null;
  expectedRevision?: number;
  nextActionTitle?: string;
}

/**
 * `backlog` -> `active`. A story can only ever become active once it has a
 * driver: either already set on the project, or supplied here in the same
 * call (which also lets activation double as "assign the driver and start
 * work" in one step). An archived story cannot activate directly; it must
 * first `return_to_backlog`.
 */
export function activateProject(
  db: Db,
  id: number,
  input: ActivateProjectInput = {},
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id, context);
    assertExpectedRevision("project", id, project.revision, input.expectedRevision);
    assertWorkflowAction(project, "activate");
    const descendantTaskIds = getTaskIdsForStory(txDb, id);
    const ownersBefore = getEffectiveOwners(txDb);
    const ownerMemberId = input.ownerMemberId !== undefined
      ? input.ownerMemberId
      : project.ownerMemberId;
    activateProjectFromWorkflow(txDb, id, ownerMemberId, context, input.nextActionTitle);
    const updated = getProjectOrThrow(txDb, id, context);
    closePendingResponsibilityHandoffs(txDb, "project", id, actor(context));
    closePendingResponsibilityHandoffsForOwnerChanges(
      txDb, descendantTaskIds, ownersBefore, getEffectiveOwners(txDb), actor(context),
    );
    reconcileContextNotificationOpportunities(txDb, new Date());
    return updated;
  });
}

/**
 * `active`/`archived` -> `backlog`. The only way for a story to reach a
 * state where its driver may be cleared again.
 */
export function returnProjectToBacklog(
  db: Db,
  id: number,
  context?: MutationContext,
  expectedRevision?: number,
  revisitAt?: string | null,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id, context);
    assertExpectedRevision("project", id, project.revision, expectedRevision);
    assertWorkflowAction(project, "return_to_backlog");
    if (project.scope === "household" && project.ownerMemberId !== null) assertTreePrivacy(txDb, id);
    const descendantTaskIds = getTaskIdsForStory(txDb, id);
    const ownersBefore = getEffectiveOwners(txDb);
    tx.update(schema.workItems)
      .set({
        status: "backlog",
        ...(project.scope === "household" ? { ownerMemberId: null } : {}),
        archivedAt: null,
        ...(revisitAt !== undefined ? { revisitAt } : {}),
        revision: sql`${schema.workItems.revision} + 1`,
        updatedAt: nowIso(),
      })
      .where(eq(schema.workItems.id, id))
      .run();
    const updated = getProjectOrThrow(txDb, id);
    closePendingResponsibilityHandoffs(txDb, "project", id, actor(context));
    closePendingResponsibilityHandoffsForOwnerChanges(
      txDb, descendantTaskIds, ownersBefore, getEffectiveOwners(txDb), actor(context),
    );
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "project_status_changed",
      entityType: "project",
      entityTitle: updated.title,
      projectId: id,
      metadata: {
        previousStatus: project.status as ProjectStatus,
        nextStatus: "backlog",
        ...(project.scope === "household" && project.ownerMemberId !== null
          ? { changedFields: ["ownerMemberId"], previousOwnerMemberId: project.ownerMemberId, ownerMemberId: null }
          : {}),
      },
    });
    if (project.scope === "household" && project.ownerMemberId !== null) {
      neutralizeContribution(txDb, {
        activityEventId,
        reason: "project_driver_assigned",
        entityType: "project",
        entityId: id,
      });
    }
    reconcileContextNotificationOpportunities(txDb, new Date());
    return updated;
  });
}

/**
 * `active` -> `completed`. Always a deliberate, manual decision: nothing
 * auto-completes a story just because every task is done/cancelled — that
 * situation only ever surfaces as the `completion_review` stuck reason,
 * prompting a human to call this action (or {@link reopenProject}/
 * {@link archiveProject} instead).
 */
export function completeProject(
  db: Db,
  id: number,
  context?: MutationContext,
  expectedRevision?: number,
  input: {
    criteriaToCheck?: readonly number[];
    expectedTaskRevisions?: readonly { taskId: number; revision: number }[];
    descendantResolutions?: readonly { taskId: number; action: "cancel" | "move_to_inbox"; expectedRevision: number }[];
  } = {},
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id, context);
    assertExpectedRevision("project", id, project.revision, expectedRevision);
    assertWorkflowAction(project, "complete");
    const graph = Graph.forMutation(txDb, context);
    const projectTasks = graph.tasksForProject(id);
    const openActions = graph.actionsForProject(id).filter((task) => task.status !== "done" && task.status !== "cancelled");
    const openIds = new Set(openActions.map((task) => task.id));
    const branches = openActions.filter((task) => !graph.taskAncestorsFor(task.id)
      .some((ancestor) => ancestor.role === "task" && openIds.has(ancestor.id)));
    const resolutions = input.descendantResolutions ?? [];
    if (branches.length > 0) {
      const branchIds = new Set(branches.map((task) => task.id));
      const byId = new Map(resolutions.map((resolution) => [resolution.taskId, resolution]));
      if (byId.size !== resolutions.length || byId.size !== branchIds.size || [...branchIds].some((taskId) => !byId.has(taskId))) {
        throw AppError.conflict("project_completion_resolution_required", "Choose what to do with every open task branch before completing this project.", {
          projectId: id, openTaskBranches: branches.map((task) => ({ taskId: task.id, title: task.title, revision: task.revision })),
        });
      }
      const expected = new Map((input.expectedTaskRevisions ?? []).map((entry) => [entry.taskId, entry.revision]));
      const expectedIds = input.expectedTaskRevisions?.map((entry) => entry.taskId) ?? [];
      const duplicateExpectedIds = new Set(expectedIds).size !== expectedIds.length;
      const stale = projectTasks.filter((task) => expected.get(task.id) !== task.revision);
      if (stale.length > 0 || duplicateExpectedIds || expectedIds.length !== projectTasks.length) {
        throw AppError.conflict("stale_write_conflict", "Project tasks changed before completion could be applied.", {
          entityType: "task", staleItems: stale.map((task) => ({ taskId: task.id, expectedRevision: expected.get(task.id), currentRevision: task.revision })),
        });
      }
      for (const branch of branches) {
        const resolution = byId.get(branch.id)!;
        if (resolution.expectedRevision !== branch.revision) {
          throw AppError.conflict("stale_write_conflict", "An open task changed before project completion.", {
            entityType: "task", entityId: branch.id, expectedRevision: resolution.expectedRevision, currentRevision: branch.revision,
          });
        }
      }
      for (const branch of branches) {
        const resolution = byId.get(branch.id)!;
        if (resolution.action === "cancel") {
          cancelTask(txDb, branch.id, "cancel_children", context, branch.revision);
        } else {
          moveTask(txDb, branch.id, { parentTaskId: null, projectId: null, expectedRevision: branch.revision }, context);
        }
      }
    } else if (resolutions.length > 0) {
      throw AppError.badRequest("project_completion_resolution_invalid", "There are no open task branches to resolve.", { projectId: id });
    }
    checkCriteriaForCompletion(txDb, id, input.criteriaToCheck ?? [], context);
    tx.update(schema.workItems)
      .set({
        status: "done",
        archivedAt: null,
        revisitAt: null,
        completedAt: nowIso(),
        revision: sql`${schema.workItems.revision} + 1`,
        updatedAt: nowIso(),
      })
      .where(eq(schema.workItems.id, id))
      .run();
    const updated = getProjectOrThrow(txDb, id);
    closePendingResponsibilityHandoffs(txDb, "project", id, actor(context));
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "project_status_changed",
      entityType: "project",
      entityTitle: updated.title,
      projectId: id,
      metadata: { previousStatus: "active", nextStatus: "completed" },
    });
    recordContribution(txDb, {
      activityEventId,
      actorMemberId: actor(context),
      category: "completion",
      reason: "project_completed",
      entityType: "project",
      entityId: id,
      personalEligible:
        project.ownerMemberId === null ||
        project.ownerMemberId === actor(context),
    });
    reconcileContextNotificationOpportunities(txDb, new Date());
    return updated;
  });
}

/** `completed` -> `active` again, optionally replacing a missing driver atomically. */
export function reopenProject(
  db: Db,
  id: number,
  context?: MutationContext,
  expectedRevision?: number,
  ownerMemberId?: number | null,
  nextActionTitle?: string,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id, context);
    assertExpectedRevision("project", id, project.revision, expectedRevision);
    assertWorkflowAction(project, "reopen");
    const descendantTaskIds = getTaskIdsForStory(txDb, id);
    const ownersBefore = getEffectiveOwners(txDb);
    const nextOwnerMemberId = ownerMemberId !== undefined
      ? ownerMemberId
      : project.ownerMemberId;
    const activityEventId = activateProjectFromWorkflow(txDb, id, nextOwnerMemberId, context, nextActionTitle);
    const updated = getProjectOrThrow(txDb, id, context);
    closePendingResponsibilityHandoffs(txDb, "project", id, actor(context));
    closePendingResponsibilityHandoffsForOwnerChanges(
      txDb, descendantTaskIds, ownersBefore, getEffectiveOwners(txDb), actor(context),
    );
    neutralizeContribution(txDb, {
      activityEventId,
      reason: "project_completed",
      entityType: "project",
      entityId: id,
    });
    reconcileContextNotificationOpportunities(txDb, new Date());
    return updated;
  });
}

/**
 * `backlog`/`active`/`completed` -> `archived`. Shelves/retires a story
 * without touching its driver.
 */
export function archiveProject(
  db: Db,
  id: number,
  context?: MutationContext,
  expectedRevision?: number,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id, context);
    assertExpectedRevision("project", id, project.revision, expectedRevision);
    assertWorkflowAction(project, "archive");
    tx.update(schema.workItems)
      .set({
        archivedAt: nowIso(),
        revisitAt: null,
        revision: sql`${schema.workItems.revision} + 1`,
        updatedAt: nowIso(),
      })
      .where(eq(schema.workItems.id, id))
      .run();
    const updated = getProjectOrThrow(txDb, id);
    closePendingResponsibilityHandoffs(txDb, "project", id, actor(context));
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "project_status_changed",
      entityType: "project",
      entityTitle: updated.title,
      projectId: id,
      metadata: {
        previousStatus: project.status as ProjectStatus,
        nextStatus: "archived",
      },
    });
    if (project.status === "completed") {
      neutralizeContribution(txDb, {
        activityEventId,
        reason: "project_completed",
        entityType: "project",
        entityId: id,
      });
    }
    reconcileContextNotificationOpportunities(txDb, new Date());
    return updated;
  });
}

export function acknowledgeProjectReview(
  db: Db,
  id: number,
  expectedRevision?: number,
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id, context);
    assertExpectedRevision("project", id, project.revision, expectedRevision);
    const updated = tx
      .update(schema.workItems)
      .set({
        reviewedAt: nowIso(),
        revision: sql`${schema.workItems.revision} + 1`,
      })
      .where(eq(schema.workItems.id, id))
      .returning()
      .get();
    const returned = getProjectOrThrow(txDb, id);
    recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "project_updated",
      entityType: "project",
      entityTitle: returned.title,
      projectId: id,
      metadata: { changedFields: ["reviewedAt"] },
    });
    return returned;
  });
}
