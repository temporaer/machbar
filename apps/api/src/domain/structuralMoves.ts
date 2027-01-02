/**
 * Canonical task and project hierarchy moves on the unified parent edge.
 */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { AppError } from "../errors.js";
import { reconcileContextNotificationOpportunities } from "../integrations/homeAssistant.js";
import {
  getDescendantIds as repoGetDescendantIds,
  getAncestorIds,
  getDirectChildren,
  neutralizeContribution,
  recordActivity,
  recordContribution,
  wouldCreateHierarchyCycle,
} from "../repo/index.js";
import { getProjectOrThrow } from "./storyCrud.js";
import { assertParentAcceptsChildren, getTaskOrThrow } from "./taskCrud.js";
import { getEffectiveOwners } from "../repo/effectiveRepo.js";
import { closePendingResponsibilityHandoffsForOwnerChanges } from "../repo/responsibilityHandoffRepo.js";
import { assertTreePrivacy, taskSiblings } from "./treePrivacy.js";
import {
  MutationContext,
  actor,
  assertExpectedRevision,
  nowIso,
  projectHasNextAction,
  projectHasTaskPlan,
} from "./workItemShared.js";

// ---------------------------------------------------------------------------
// Hierarchy
// ---------------------------------------------------------------------------

export interface MoveTaskInput {
  parentTaskId?: number | null;
  projectId?: number | null;
  position?: number;
  expectedRevision: number;
}

function assertMoveBoundary(
  source: { scope: string; privacyOwnerMemberId?: number | null },
  destination: { scope: string; privacyOwnerMemberId?: number | null },
) {
  if (source.scope !== destination.scope ||
    (source.privacyOwnerMemberId ?? null) !== (destination.privacyOwnerMemberId ?? null)) {
    throw AppError.conflict("scope_mismatch", "A move cannot cross a privacy boundary.");
  }
}

function reindexGroup(tx: Db, orderedIds: number[], movingId: number) {
  orderedIds.forEach((id, position) => {
    tx.update(schema.workItems)
      .set({
        position,
        // The moved root was already revision-checked and touched once.
        // Reindexed siblings must invalidate their own pending mutations too.
        ...(id === movingId ? {} : { revision: sql`${schema.workItems.revision} + 1` }),
        updatedAt: nowIso(),
      })
      .where(and(eq(schema.workItems.id, id), ne(schema.workItems.position, position)))
      .run();
  });
}

/**
 * Canonical transactional hierarchy mutation. UI gestures calculate a
 * concrete destination; this command validates concurrency and hierarchy
 * invariants, moves the whole subtree, and normalizes both sibling groups.
 */
export function moveTask(
  db: Db,
  taskId: number,
  input: MoveTaskInput,
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const task = getTaskOrThrow(txDb, taskId, context);
    assertExpectedRevision(
      "task",
      taskId,
      task.revision,
      input.expectedRevision,
    );

    assertTreePrivacy(txDb, taskId);
    const newParentTaskId =
      "parentTaskId" in input ? input.parentTaskId ?? null : task.parentTaskId;

    let newProjectId: number | null;
    if (newParentTaskId !== null) {
      if (newParentTaskId === taskId) {
        throw AppError.conflict(
          "task_parent_self",
          "A task cannot be its own parent.",
          { taskId },
        );
      }
      const newParent = getTaskOrThrow(txDb, newParentTaskId, context);
      assertParentAcceptsChildren(txDb, newParentTaskId);
      if (wouldCreateHierarchyCycle(txDb, taskId, newParentTaskId)) {
        throw AppError.conflict(
          "task_hierarchy_cycle",
          "This move would create a cycle in the task hierarchy.",
          { taskId, parentTaskId: newParentTaskId },
        );
      }
      newProjectId = newParent.projectId;
      assertMoveBoundary(task, newParent);
    } else {
      newProjectId = "projectId" in input ? input.projectId ?? null : task.projectId;
      if (newProjectId !== null && newProjectId !== task.projectId) {
        const newProject = getProjectOrThrow(txDb, newProjectId, context);
        if (wouldCreateHierarchyCycle(txDb, taskId, newProjectId)) {
          throw AppError.conflict("task_hierarchy_cycle", "This move would create a cycle in the hierarchy.", { taskId, projectId: newProjectId });
        }
        assertMoveBoundary(task, newProject);
      }
    }
    const refilesCapturedInboxItem =
      task.kind === "action" &&
      task.status === "captured" &&
      task.projectId === null &&
      task.parentTaskId === null &&
      (newParentTaskId !== null || newProjectId !== null);
    const sourceHadNextAction =
      task.projectId === null
        ? true
        : projectHasNextAction(txDb, task.projectId);
    const sourceHadTaskPlan =
      task.projectId === null
        ? true
        : projectHasTaskPlan(txDb, task.projectId);
    const destinationHadNextAction =
      newProjectId === null
        ? true
        : newProjectId === task.projectId
          ? sourceHadNextAction
          : projectHasNextAction(txDb, newProjectId);
    const destinationHadTaskPlan =
      newProjectId === null
        ? true
        : newProjectId === task.projectId
          ? sourceHadTaskPlan
          : projectHasTaskPlan(txDb, newProjectId);

    const movingWithinSameGroup =
      newParentTaskId === task.parentTaskId && newProjectId === task.projectId;
    const affectedTaskIds = movingWithinSameGroup ? [] : [taskId, ...repoGetDescendantIds(txDb, taskId)];
    const ownersBefore = affectedTaskIds.length ? getEffectiveOwners(txDb) : null;

    const destinationId = newParentTaskId ?? newProjectId;
    if (destinationId !== null && !movingWithinSameGroup) assertTreePrivacy(txDb, destinationId);
    const destinationSiblings = taskSiblings(txDb, destinationId, task);
    const rawIndex = input.position ?? destinationSiblings.length;
    const index = Math.max(0, Math.min(rawIndex, destinationSiblings.length));
    const destinationIds = destinationSiblings.map((t) => t.id);
    destinationIds.splice(index, 0, taskId);

    tx.update(schema.workItems)
      .set({
        parentId: destinationId,
        ...(destinationId === null && task.scope === "work" && task.ownerInheritanceMode === "inherit"
          ? { ownerMemberId: task.effectiveOwnerId, ownerInheritanceMode: "explicit" as const } : {}),
        revision: sql`${schema.workItems.revision} + 1`,
        updatedAt: nowIso(),
        ...(refilesCapturedInboxItem
          ? { status: "active" as const, needsClarification: false }
          : {}),
      })
      .where(eq(schema.workItems.id, taskId))
      .run();

    assertTreePrivacy(txDb, taskId);
    reindexGroup(txDb, destinationIds, taskId);

    if (!movingWithinSameGroup) {
      const sourceSiblings = taskSiblings(txDb, task.parentTaskId ?? task.projectId, task);
      reindexGroup(
        txDb,
        sourceSiblings.map((t) => t.id),
        taskId,
      );
    }
    if (ownersBefore) {
      const ownersAfter = getEffectiveOwners(txDb);
      if (task.scope === "work" && ownersAfter.get(taskId)?.ownerId !== task.effectiveOwnerId) {
        throw AppError.conflict("scope_mismatch", "A move cannot change the private owner.");
      }
      closePendingResponsibilityHandoffsForOwnerChanges(
        txDb, affectedTaskIds, ownersBefore, ownersAfter, actor(context),
      );
    }

    const updated = getTaskOrThrow(txDb, taskId);
    if (!movingWithinSameGroup) {
      const destinationProject =
        newProjectId !== task.projectId && newProjectId !== null
          ? getProjectOrThrow(txDb, newProjectId)
          : null;
      const destinationParent =
        newParentTaskId !== null
          ? getTaskOrThrow(txDb, newParentTaskId)
          : null;
      const activityEventId = recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: "task_moved",
        entityType: "task",
        entityTitle: updated.title,
        taskId,
        projectId: updated.projectId,
        metadata: {
          ...(destinationProject
            ? {
                relatedProjectIds: [destinationProject.id],
                relatedProjectTitles: [destinationProject.title],
              }
            : {}),
          ...(destinationParent
            ? {
                relatedTaskIds: [destinationParent.id],
                relatedTaskTitles: [destinationParent.title],
              }
            : {}),
        },
      });
      if (
        task.projectId !== null &&
        sourceHadNextAction &&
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
        task.projectId !== null &&
        sourceHadTaskPlan &&
        !projectHasTaskPlan(txDb, task.projectId)
      ) {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "project_due_plan_added",
          entityType: "project",
          entityId: task.projectId,
        });
      }
      if (
        newProjectId !== null &&
        !destinationHadNextAction &&
        projectHasNextAction(txDb, newProjectId)
      ) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "project_next_action_added",
          entityType: "project",
          entityId: newProjectId,
          personalEligible: true,
        });
      } else if (
        newProjectId !== null &&
        !destinationHadTaskPlan &&
        projectHasTaskPlan(txDb, newProjectId)
      ) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "project_due_plan_added",
          entityType: "project",
          entityId: newProjectId,
          personalEligible: true,
        });
      }
    }
    if (!movingWithinSameGroup) reconcileContextNotificationOpportunities(txDb, new Date());
    return updated;
  });
}

/** A reviewed hierarchy snapshot protects membership and every affected revision. */
export function assertHierarchySnapshot(
  db: Db,
  requiredIds: number[],
  expected: Array<{ id: number; revision: number }>,
) {
  const revisions = new Map(expected.map((entry) => [entry.id, entry.revision]));
  if (revisions.size !== expected.length || revisions.size !== new Set(requiredIds).size ||
    requiredIds.some((id) => !revisions.has(id))) {
    throw AppError.conflict("stale_write_conflict", "The hierarchy changed. Reload before continuing.");
  }
  const rows = db.select().from(schema.workItems).where(inArray(schema.workItems.id, [...revisions.keys()])).all();
  if (rows.length !== revisions.size) throw AppError.conflict("stale_write_conflict", "An affected item no longer exists.");
  for (const row of rows) assertExpectedRevision(row.role === "story" ? "project" : "task", row.id, row.revision, revisions.get(row.id));
}

export interface MoveProjectInput {
  /** Projects move to another project or become standalone; task destinations are not offered. */
  parentId: number | null;
  expectedRevision: number;
  expectedHierarchyRevisions: Array<{ id: number; revision: number }>;
}

/** Canonical project reparenting, preserving the whole subtree and obligations. */
export function moveProject(db: Db, projectId: number, input: MoveProjectInput, context?: MutationContext) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, projectId, context);
    assertExpectedRevision("project", projectId, project.revision, input.expectedRevision);
    assertTreePrivacy(txDb, projectId);
    const descendants = repoGetDescendantIds(txDb, projectId);
    if (input.parentId !== null && wouldCreateHierarchyCycle(txDb, projectId, input.parentId)) {
      throw AppError.conflict("project_transition_invalid", "A project cannot move into itself or its descendants.");
    }
    const destination = input.parentId === null ? null : getProjectOrThrow(txDb, input.parentId, context);
    if (destination) assertTreePrivacy(txDb, destination.id);
    if (destination) assertMoveBoundary(project, destination);
    const requiredIds = [projectId, ...descendants, ...getAncestorIds(txDb, projectId),
      ...(destination ? [destination.id, ...getAncestorIds(txDb, destination.id)] : [])];
    assertHierarchySnapshot(txDb, requiredIds, input.expectedHierarchyRevisions);
    if (project.parentId === input.parentId) return project;
    // Moving inherited work must not silently give it to a different owner.
    const ownersBefore = getEffectiveOwners(txDb);
    const subtreeIds = [projectId, ...descendants];
    const siblings = getDirectChildren(txDb, input.parentId).filter((row) => row.id !== projectId);
    const position = Math.max(-1, ...siblings.map((row) => row.position)) + 1;
    txDb.update(schema.workItems).set({ parentId: input.parentId, position,
      revision: sql`${schema.workItems.revision} + 1`, updatedAt: nowIso() }).where(eq(schema.workItems.id, projectId)).run();
    assertTreePrivacy(txDb, projectId);
    const ownersAfter = getEffectiveOwners(txDb);
    if (subtreeIds.some((id) => ownersBefore.get(id)?.ownerId !== ownersAfter.get(id)?.ownerId)) {
      throw AppError.conflict("project_transition_invalid", "Choose a destination that preserves this project's ownership.");
    }
    recordActivity(txDb, { actorMemberId: actor(context), kind: "project_updated", entityType: "project", entityTitle: project.title, projectId,
      metadata: { changedFields: ["parentId"], relatedProjectIds: input.parentId === null ? [] : [input.parentId] } });
    reconcileContextNotificationOpportunities(txDb, new Date());
    return getProjectOrThrow(txDb, projectId);
  });
}
