/**
 * Story ("project") CRUD: create/update/delete and free-text notes.
 * Lifecycle transitions live in `storyWorkflow.ts`; acceptance criteria live
 * in `acceptanceCriteria.ts`.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { ProjectStatus, WorkItemScope } from "@machbar/shared";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { AppError } from "../errors.js";
import { reconcileContextNotificationOpportunities } from "../integrations/homeAssistant.js";
import {
  getDescendantIds as repoGetDescendantIds,
  getDirectChildren,
  getEffectiveOwners,
  neutralizeContribution,
  neutralizeEntityContributions,
  recordActivity,
  recordContribution,
  closePendingResponsibilityHandoffs,
  closePendingResponsibilityHandoffsForOwnerChanges,
  reconcileStalePendingResponsibilityHandoffs,
} from "../repo/index.js";
import {
  MutationContext,
  actor,
  appendNoteContent,
  assertExpectedRevision,
  assertPhysicalContextsExist,
  assertProjectActivationReady,
  nowIso,
  sameIds,
  sortedIds,
  touchProject,
} from "./workItemShared.js";
import { cascadeDescendantScope } from "./scopeCascade.js";
import { workItemVisibleToViewer } from "./workItemVisibility.js";
import { assertOwnerChangeVisible, assertTreePrivacy } from "./treePrivacy.js";

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

function projectStatusToStored(status: ProjectStatus): "backlog" | "active" | "done" {
  switch (status) {
    case "backlog":
    case "active":
      return status;
    case "completed":
      return "done";
    case "archived":
      return "backlog";
  }
}

function projectStatusFromStored(
  status: string,
  archivedAt: string | null,
): ProjectStatus {
  if (archivedAt !== null) return "archived";
  switch (status) {
    case "active":
      return "active";
    case "done":
      return "completed";
    case "backlog":
    default:
      return "backlog";
  }
}

export interface CreateProjectInput {
  title: string;
  notes?: string;
  parentId?: number | null;
  status?: ProjectStatus;
  ownerMemberId?: number | null;
  dueDate?: string | null;
  revisitAt?: string | null;
  tagIds?: number[];
  contextIds?: number[];
  /** Only meaningful for a root project (no `parentId`); a nested project
   * always inherits its parent's scope regardless of this field. */
  scope?: WorkItemScope;
}

export function getProjectOrThrow(db: Db, id: number, context?: MutationContext) {
  const project = db
    .select()
    .from(schema.workItems)
    .where(and(eq(schema.workItems.id, id), eq(schema.workItems.role, "story")))
    .get();
  if (!project || (context?.viewerScope !== undefined && project.scope !== context.viewerScope)
    || (context && ("viewerMemberId" in context || context.viewerScope !== undefined)
      && !workItemVisibleToViewer(project, context.viewerMemberId ?? undefined))) {
    throw AppError.notFound(
      "project_not_found",
      "The requested project was not found.",
      { projectId: id },
    );
  }
  return {
    ...project,
    status: projectStatusFromStored(project.status, project.archivedAt),
  };
}

/**
 * New stories default to `backlog`. Direct `active` creation goes through
 * the same readiness invariant as {@link activateProject}; because this
 * command creates no tasks, an unready active request is rolled back.
 */
export function createProject(
  db: Db,
  input: CreateProjectInput,
  context?: MutationContext,
) {
  if (!input.title || input.title.trim() === "") {
    throw AppError.badRequest(
      "project_title_required",
      "The project title must not be empty.",
    );
  }
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const parentId = input.parentId ?? null;
    const parent = parentId !== null ? getProjectOrThrow(txDb, parentId, context) : null;
    const scope: WorkItemScope =
      parent !== null ? (parent.scope as WorkItemScope) : input.scope ?? "household";
    const requestedStatus = input.status ?? "backlog";
    if (
      scope === "household" &&
      requestedStatus === "backlog" &&
      input.ownerMemberId != null
    ) {
      throw AppError.badRequest(
        "project_backlog_owner_forbidden",
        "A household project in the backlog cannot have an owner. Activate it to assign a driver.",
      );
    }
    // A "work" project is always owner-only; a root project with nobody set
    // as owner would be invisible to everyone including whoever just
    // created it, so default the owner to the creator when none was given.
    const ownerMemberId =
      input.ownerMemberId ?? (scope === "work" ? parent?.ownerMemberId ?? actor(context) : null);
    const maxPosition = getDirectChildren(txDb, parentId)
      .reduce((max, item) => Math.max(max, item.position), -1);

    const project = tx
      .insert(schema.workItems)
      .values({
        role: "story",
        parentId,
        title: input.title.trim(),
        notes: input.notes ?? "",
        status: projectStatusToStored(input.status ?? "backlog"),
        archivedAt: input.status === "archived" ? nowIso() : null,
        ownerMemberId,
        scope,
        dueDate: input.dueDate ?? null,
        revisitAt: (input.status ?? "backlog") === "backlog" ? input.revisitAt ?? null : null,
        position: maxPosition + 1,
      })
      .returning()
      .get();

    if (parentId !== null || scope === "work") assertTreePrivacy(txDb, project.id);
    if (input.tagIds && input.tagIds.length > 0) {
      for (const tagId of input.tagIds) {
        tx.insert(schema.workItemTags)
          .values({ workItemId: project.id, tagId })
          .run();
      }
    }
    const contextIds = sortedIds(input.contextIds ?? []);
    assertPhysicalContextsExist(tx as unknown as Db, contextIds);
    for (const contextId of contextIds) {
      tx.insert(schema.workItemPhysicalContexts)
        .values({ workItemId: project.id, contextId })
        .run();
    }
    const returned = {
      ...project,
      status: projectStatusFromStored(project.status, project.archivedAt),
    };
    if (returned.status === "active") {
      assertProjectActivationReady(txDb, project.id, project.ownerMemberId);
    }
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "project_created",
      entityType: "project",
      entityTitle: returned.title,
      projectId: project.id,
      metadata: {},
    });
    return returned;
  });
}

export interface UpdateProjectInput {
  title?: string;
  notes?: string;
  discussionRequested?: boolean;
  ownerMemberId?: number | null;
  /** Only legal on a root project (no `parentId`); cascades to the whole
   * subtree. Converting to "work" auto-assigns the acting member as owner
   * when no owner is set, since a work item is always owner-only. */
  scope?: WorkItemScope;
  dueDate?: string | null;
  revisitAt?: string | null;
  position?: number;
  tagIds?: number[];
  contextIds?: number[];
  expectedRevision?: number;
}

/**
 * Editable project/story metadata: title, driver (`ownerMemberId`),
 * due/scheduled dates and tags. Status transitions are
 * deliberately **not** accepted here — they only ever happen through the
 * explicit {@link activateProject}/{@link returnProjectToBacklog}/
 * {@link completeProject}/{@link reopenProject}/{@link archiveProject}
 * operations below, so every workflow invariant is enforced in exactly one
 * place.
 *
 * A story's driver can never be cleared (`ownerMemberId: null`) while it is
 * `active`/`completed`/`archived` — an `active`/`completed` story must
 * always retain its driver, and clearing it requires first sending the
 * story back to `backlog`.
 */
export function updateProject(
  db: Db,
  id: number,
  input: UpdateProjectInput,
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id, context);
    assertExpectedRevision("project", id, project.revision, input.expectedRevision);
    const mayChangeEffectiveOwners =
      (input.ownerMemberId !== undefined && input.ownerMemberId !== project.ownerMemberId) ||
      (input.scope !== undefined && input.scope !== project.scope);
    if (mayChangeEffectiveOwners) assertTreePrivacy(txDb, id);
    const descendantIds = mayChangeEffectiveOwners
      ? repoGetDescendantIds(txDb, id)
      : [];
    const descendantTaskIds = descendantIds.length > 0
      ? tx.select({ id: schema.workItems.id }).from(schema.workItems)
        .where(and(inArray(schema.workItems.id, descendantIds), eq(schema.workItems.role, "task"))).all().map((row) => row.id)
      : [];
    const ownersBefore = descendantTaskIds.length > 0 ? getEffectiveOwners(txDb) : null;
    if (input.title !== undefined && input.title.trim() === "") {
      throw AppError.badRequest(
        "project_title_required",
        "The project title must not be empty.",
        { projectId: id },
      );
    }
    const nextScope = input.scope ?? project.scope;
    if (
      project.status === "backlog" &&
      nextScope === "household" &&
      input.ownerMemberId != null
    ) {
      throw AppError.conflict(
        "project_backlog_owner_forbidden",
        "A household project in the backlog cannot have an owner. Activate it to assign a driver.",
        { projectId: id, currentStatus: project.status, scope: nextScope },
      );
    }
    if (input.ownerMemberId === null && project.status !== "backlog") {
      throw AppError.conflict(
        "project_driver_locked",
        "The project driver can only be removed while the project is in the backlog.",
        { projectId: id, currentStatus: project.status, requiredStatus: "backlog" },
      );
    }
    if (
      project.status !== "backlog" &&
      input.revisitAt !== undefined &&
      input.revisitAt !== null
    ) {
      throw AppError.conflict(
        "project_transition_invalid",
        "Project revisit dates are only valid while the project is in the backlog.",
        { projectId: id, currentStatus: project.status, requiredStatus: "backlog" },
      );
    }
    const patch: Partial<typeof schema.workItems.$inferInsert> = {};
    const changedFields: string[] = [];
    const title = input.title?.trim();
    if (title !== undefined && title !== project.title) {
      patch.title = title;
      changedFields.push("title");
    }
    if (input.notes !== undefined && input.notes !== project.notes) {
      patch.notes = input.notes;
      changedFields.push("notes");
    }
    if (
      input.discussionRequested !== undefined &&
      input.discussionRequested !== project.discussionRequested
    ) {
      patch.discussionRequested = input.discussionRequested;
      changedFields.push("discussionRequested");
    }
    if (
      input.ownerMemberId !== undefined &&
      input.ownerMemberId !== project.ownerMemberId
    ) {
      patch.ownerMemberId = input.ownerMemberId;
      changedFields.push("ownerMemberId");
    }
    if (input.dueDate !== undefined && input.dueDate !== project.dueDate) {
      patch.dueDate = input.dueDate;
      changedFields.push("dueDate");
    }
    if (
      input.revisitAt !== undefined &&
      input.revisitAt !== project.revisitAt
    ) {
      patch.revisitAt = input.revisitAt;
      changedFields.push("revisitAt");
    }
    if (input.position !== undefined && input.position !== project.position) {
      patch.position = input.position;
    }
    if (input.scope !== undefined && input.scope !== project.scope) {
      if (project.parentId !== null) {
        throw AppError.conflict(
          "scope_edit_root_only",
          "Only a root project's scope can be changed; it always cascades to the whole subtree.",
          { projectId: id },
        );
      }
      patch.scope = input.scope;
      changedFields.push("scope");
      if (input.scope === "household") {
        if (
          project.status === "backlog" &&
          project.ownerMemberId !== null &&
          input.ownerMemberId === undefined
        ) {
          patch.ownerMemberId = null;
          if (!changedFields.includes("ownerMemberId")) changedFields.push("ownerMemberId");
        }
      }
      // A "work" project is always owner-only; default the owner to the
      // acting member if converting to "work" leaves nobody owning it.
      if (
        input.scope === "work" &&
        (patch.ownerMemberId !== undefined
          ? patch.ownerMemberId
          : project.ownerMemberId) === null
      ) {
        patch.ownerMemberId = actor(context);
        if (!changedFields.includes("ownerMemberId")) {
          changedFields.push("ownerMemberId");
        }
      }
    }

    if (mayChangeEffectiveOwners) assertOwnerChangeVisible(txDb, id, patch, context);
    const existingTagIds = sortedIds(
      tx
        .select({ tagId: schema.workItemTags.tagId })
        .from(schema.workItemTags)
        .where(eq(schema.workItemTags.workItemId, id))
        .all()
        .map((row) => row.tagId),
    );
    const nextTagIds =
      input.tagIds === undefined ? existingTagIds : sortedIds(input.tagIds);
    const tagsChanged = !sameIds(existingTagIds, nextTagIds);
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

    if (mayChangeEffectiveOwners) assertTreePrivacy(txDb, id);
    if (tagsChanged) {
      tx.delete(schema.workItemTags)
        .where(eq(schema.workItemTags.workItemId, id))
        .run();
      for (const tagId of nextTagIds) {
        tx.insert(schema.workItemTags).values({ workItemId: id, tagId }).run();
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
    if (Object.keys(patch).length > 0 || tagsChanged || contextsChanged) {
      touchProject(txDb, id);
    }
    const updated = getProjectOrThrow(txDb, id, context);
    if (patch.ownerMemberId !== undefined && patch.ownerMemberId !== project.ownerMemberId) {
      closePendingResponsibilityHandoffs(txDb, "project", id, actor(context));
    }
    if (ownersBefore) {
      const ownerAfter = getEffectiveOwners(txDb);
      closePendingResponsibilityHandoffsForOwnerChanges(
        txDb, descendantTaskIds, ownersBefore, ownerAfter, actor(context),
      );
    }
    if (changedFields.length > 0) {
      const activityEventId = recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: "project_updated",
        entityType: "project",
        entityTitle: updated.title,
        projectId: id,
        metadata: {
          changedFields: [
            ...changedFields,
            ...(tagsChanged ? ["tags"] : []),
            ...(contextsChanged ? ["contexts"] : []),
          ],
          before: {
            ownerMemberId: project.ownerMemberId,
            dueDate: project.dueDate,
            revisitAt: project.revisitAt,
            projectId: id,
          },
          after: {
            ownerMemberId: updated.ownerMemberId,
            dueDate: updated.dueDate,
            revisitAt: updated.revisitAt,
            projectId: id,
          },
        },
      });
      if (project.ownerMemberId === null && updated.ownerMemberId !== null) {
        recordContribution(txDb, {
          activityEventId,
          actorMemberId: actor(context),
          category: "planning",
          reason: "project_driver_assigned",
          entityType: "project",
          entityId: id,
          personalEligible: true,
        });
      } else if (
        project.ownerMemberId !== null &&
        updated.ownerMemberId === null
      ) {
        neutralizeContribution(txDb, {
          activityEventId,
          reason: "project_driver_assigned",
          entityType: "project",
          entityId: id,
        });
      }
    } else if (tagsChanged || contextsChanged) {
      recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: contextsChanged
          ? "project_contexts_changed"
          : "project_tags_changed",
        entityType: "project",
        entityTitle: updated.title,
        projectId: id,
        metadata: {},
      });
    }
    if (contextsChanged || changedFields.some((field) =>
      ["ownerMemberId", "scope", "revisitAt"].includes(field))) {
      reconcileContextNotificationOpportunities(txDb, new Date());
    }
    return updated;
  });
}

export function appendProjectNotes(
  db: Db,
  id: number,
  content: string,
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id);
    const notes = appendNoteContent(project.notes, content);
    if (notes === project.notes) return project;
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
    const returned = {
      ...updated,
      status: projectStatusFromStored(updated.status, updated.archivedAt),
    };
    recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "project_updated",
      entityType: "project",
      entityTitle: returned.title,
      projectId: id,
      metadata: { changedFields: ["notesAppended"] },
    });
    return returned;
  });
}

/**
 * Permanently removes a project. By default it preserves the project's
 * tasks: the project's own `work_items` row is deleted while direct
 * children are first detached (`parentId = null`), leaving them as
 * standalone root tasks — `work_items.parentId` has `ON DELETE CASCADE`, so
 * without this detach step they would be removed along with the project.
 *
 * `options.deleteTasks` instead removes the whole task subtree together
 * with the project, mirroring `deleteTask`'s subtree-delete shape: gather
 * descendant ids, delete the whole `[id, ...descendantIds]` set together,
 * clean up their recurrence-occurrence rows, and neutralize contributions
 * per deleted task id so removed work doesn't silently keep contribution
 * credit.
 */
export function deleteProject(
  db: Db,
  id: number,
  options: { deleteTasks?: boolean } = {},
  context?: MutationContext,
) {
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const project = getProjectOrThrow(txDb, id, context);
    assertTreePrivacy(txDb, id);
    if (!options.deleteTasks) {
      const detachedIds = repoGetDescendantIds(txDb, id);
      const directIds = getDirectChildren(txDb, id).map(child => child.id);
      reconcileStalePendingResponsibilityHandoffs(txDb, directIds);
      const ownersBefore = getEffectiveOwners(txDb);
      const activityEventId = recordActivity(txDb, {
        actorMemberId: actor(context),
        kind: "project_deleted",
        entityType: "project",
        entityTitle: project.title,
        projectId: id,
        metadata: {
          scope: project.scope,
          affectedWorkItemId: id,
          affectedEntityType: "project",
          before: {
            status: projectStatusFromStored(project.status, project.archivedAt),
            ownerMemberId: project.ownerMemberId,
            projectId: id,
          },
        },
      });
      if (project.scope === "work") {
        tx.update(schema.workItems).set({
          ownerMemberId: project.ownerMemberId, ownerInheritanceMode: "explicit",
        }).where(and(eq(schema.workItems.parentId, id), eq(schema.workItems.role, "task"),
          eq(schema.workItems.ownerInheritanceMode, "inherit"))).run();
      }
      tx.update(schema.workItems)
        .set({
          parentId: null,
          revision: sql`${schema.workItems.revision} + 1`,
          updatedAt: nowIso(),
        })
        .where(eq(schema.workItems.parentId, id))
        .run();
      closePendingResponsibilityHandoffs(txDb, "project", id, actor(context));
      closePendingResponsibilityHandoffsForOwnerChanges(
        txDb, detachedIds, ownersBefore, getEffectiveOwners(txDb), actor(context),
      );
      // Carry only offers current before detachment whose owner did not change.
      tx.update(schema.responsibilityHandoffs)
        .set({ revisionAtRequest: sql`${schema.responsibilityHandoffs.revisionAtRequest} + 1` })
        .where(and(
          inArray(schema.responsibilityHandoffs.workItemId, directIds),
          eq(schema.responsibilityHandoffs.status, "pending"),
        )).run();
      tx.delete(schema.workItems).where(eq(schema.workItems.id, id)).run();
      neutralizeEntityContributions(txDb, {
        activityEventId,
        entityType: "project",
        entityId: id,
      });
      reconcileContextNotificationOpportunities(txDb, new Date());
      return;
    }

    const descendantIds = repoGetDescendantIds(txDb, id);
    const recurrenceOccurrenceIds = txDb
      .select({ id: schema.taskRecurrenceOccurrences.id })
      .from(schema.taskRecurrenceOccurrences)
      .where(inArray(schema.taskRecurrenceOccurrences.taskId, descendantIds))
      .all()
      .map((row) => row.id);
    const activityEventId = recordActivity(txDb, {
      actorMemberId: actor(context),
      kind: "project_deleted",
      entityType: "project",
      entityTitle: project.title,
      projectId: id,
      metadata: {
        scope: project.scope,
        affectedWorkItemId: id,
        affectedEntityType: "project",
        before: {
          status: projectStatusFromStored(project.status, project.archivedAt),
          ownerMemberId: project.ownerMemberId,
          projectId: id,
        },
        ...(descendantIds.length > 0
          ? { affectedCount: descendantIds.length + 1 }
          : {}),
      },
    });
    closePendingResponsibilityHandoffs(txDb, "project", [id, ...descendantIds].filter((workItemId) => {
      const row = txDb.select({ role: schema.workItems.role }).from(schema.workItems).where(eq(schema.workItems.id, workItemId)).get();
      return row?.role === "story";
    }), actor(context));
    closePendingResponsibilityHandoffs(txDb, "task", descendantIds.filter((workItemId) => {
      const row = txDb.select({ role: schema.workItems.role }).from(schema.workItems).where(eq(schema.workItems.id, workItemId)).get();
      return row?.role === "task";
    }), actor(context));
    tx.delete(schema.workItems)
      .where(inArray(schema.workItems.id, [id, ...descendantIds]))
      .run();
    neutralizeEntityContributions(txDb, {
      activityEventId,
      entityType: "project",
      entityId: id,
    });
    for (const taskId of descendantIds) {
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
    reconcileContextNotificationOpportunities(txDb, new Date());
  });
}
