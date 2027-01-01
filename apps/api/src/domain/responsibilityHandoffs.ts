import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { AppError } from "../errors.js";
import { Graph } from "./graph.js";
import { assertWorkItemAccessible, effectiveOwnerId, nowIso, type MutationContext } from "./workItemShared.js";
import { recordActivity } from "../repo/activityRepo.js";
import { updateTask } from "./taskCrud.js";
import { getProjectOrThrow, updateProject } from "./storyCrud.js";
import { canTransferOwnership, reconcileStalePendingResponsibilityHandoffs } from "../repo/responsibilityHandoffRepo.js";

type EntityType = "task" | "project";

function requireActor(context?: MutationContext): number {
  if (context?.actorMemberId == null) throw AppError.unauthorized("member_required", "A signed-in member is required.");
  return context.actorMemberId;
}

function readWorkItem(db: Db, type: EntityType, id: number) {
  if (type === "task") {
    const item = Graph.load(db).tasksById.get(id);
    if (!item) throw AppError.notFound("task_not_found", "The requested task was not found.");
    return item;
  }
  return getProjectOrThrow(db, id);
}

export function offerResponsibility(
  db: Db,
  type: EntityType,
  id: number,
  recipientMemberId: number,
  expectedRevision: number,
  context?: MutationContext,
) {
  const requesterMemberId = requireActor(context);
  if (recipientMemberId === requesterMemberId) throw AppError.badRequest("handoff_recipient_invalid", "Choose another member.");
  return db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    assertWorkItemAccessible(txDb, id, requesterMemberId);
    const item = readWorkItem(txDb, type, id);
    if (item.revision !== expectedRevision) throw AppError.conflict("stale_write_conflict", "This item changed. Reload before offering it.");
    const ownerId = type === "task" ? effectiveOwnerId(txDb, id) : (item as ReturnType<typeof getProjectOrThrow>).ownerMemberId;
    if (ownerId !== requesterMemberId) throw AppError.forbidden("handoff_owner_required", "Only the current responsible member can offer a handoff.");
    if ((type === "task" && ((item as { kind?: string }).kind === "reference" || item.status === "done" || item.status === "cancelled")) ||
      (type === "project" && (item.status === "completed" || item.status === "archived"))) {
      throw AppError.conflict("handoff_not_actionable", "Only open actionable work can be handed off.");
    }
    const privacy = tx.select({
      id: schema.workItems.id, parentId: schema.workItems.parentId, scope: schema.workItems.scope,
      privacyOwnerMemberId: schema.workItems.privacyOwnerMemberId,
    })
      .from(schema.workItems).where(eq(schema.workItems.id, id)).get();
    if (!privacy || (privacy.privacyOwnerMemberId != null && privacy.privacyOwnerMemberId !== recipientMemberId)) {
      throw AppError.notFound(type === "task" ? "task_not_found" : "project_not_found", "The requested work item was not found.");
    }
    if (!canTransferOwnership(txDb, privacy)) {
      throw AppError.conflict("handoff_not_actionable", "Work can only transfer as a whole tree with inherited ownership.");
    }
    if (!tx.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.id, recipientMemberId)).get()) {
      throw AppError.notFound("member_not_found", "The selected member was not found.");
    }
    const pending = tx.select().from(schema.responsibilityHandoffs).where(and(
      eq(schema.responsibilityHandoffs.workItemId, id),
      eq(schema.responsibilityHandoffs.status, "pending"),
    )).get();
    if (pending) {
      if (pending.entityType === type && pending.revisionAtRequest === item.revision &&
        pending.requesterMemberId === requesterMemberId && pending.recipientMemberId === recipientMemberId) return pending;
      tx.update(schema.responsibilityHandoffs).set({ status: "superseded", resolvedAt: nowIso(), resolvedByMemberId: requesterMemberId }).where(eq(schema.responsibilityHandoffs.id, pending.id)).run();
      recordHandoffActivity(txDb, type, id, item.title, requesterMemberId, "superseded");
    }
    const offer = tx.insert(schema.responsibilityHandoffs).values({
      workItemId: id,
      entityType: type,
      requesterMemberId,
      recipientMemberId,
      status: "pending",
      requestedAt: nowIso(),
      revisionAtRequest: item.revision,
    }).returning().get();
    recordHandoffActivity(txDb, type, id, item.title, requesterMemberId, "offered");
    return offer;
  });
}

function recordHandoffActivity(
  db: Db,
  type: EntityType,
  id: number,
  title: string,
  actorMemberId: number,
  transition: "offered" | "accepted" | "declined" | "withdrawn" | "superseded" | "stale",
  handoffId?: number,
): void {
  recordActivity(db, {
    actorMemberId,
    kind: type === "task" ? "task_updated" : "project_updated",
    entityType: type,
    entityTitle: title,
    ...(type === "task" ? { taskId: id } : { projectId: id }),
    metadata: { changedFields: [`responsibility_handoff_${transition}`], ...(handoffId === undefined ? {} : { responsibilityHandoffId: handoffId }) },
  });
}

export function listResponsibilityHandoffs(db: Db, context?: MutationContext) {
  const memberId = requireActor(context);
  reconcileStalePendingResponsibilityHandoffs(db);
  const participant = or(eq(schema.responsibilityHandoffs.requesterMemberId, memberId), eq(schema.responsibilityHandoffs.recipientMemberId, memberId));
  const pendingRows = db.select().from(schema.responsibilityHandoffs)
    .where(and(participant, eq(schema.responsibilityHandoffs.status, "pending")))
    .orderBy(desc(schema.responsibilityHandoffs.requestedAt)).all();
  const historyRows = db.select().from(schema.responsibilityHandoffs)
    .where(and(participant, ne(schema.responsibilityHandoffs.status, "pending")))
    .orderBy(desc(schema.responsibilityHandoffs.requestedAt), desc(schema.responsibilityHandoffs.id)).limit(100).all();
  const latestDeclinedRows = db.select().from(schema.responsibilityHandoffs)
    .where(and(
      eq(schema.responsibilityHandoffs.requesterMemberId, memberId),
      eq(schema.responsibilityHandoffs.status, "declined"),
      isNull(schema.responsibilityHandoffs.attentionAcknowledgedAt),
      sql`NOT EXISTS (
        SELECT 1 FROM responsibility_handoffs AS newer
        WHERE newer.work_item_id = ${schema.responsibilityHandoffs.workItemId}
          AND (
            newer.requested_at > ${schema.responsibilityHandoffs.requestedAt}
            OR (newer.requested_at = ${schema.responsibilityHandoffs.requestedAt}
              AND newer.id > ${schema.responsibilityHandoffs.id})
          )
      )`,
    )).all();
  const graph = Graph.load(db, undefined, memberId);
  const outstandingDeclines = latestDeclinedRows.filter((row) => {
    const item = row.entityType === "task"
      ? graph.tasksById.get(row.workItemId)
      : graph.projectWithComputed(row.workItemId);
    if (!item) return false;
    if (row.entityType === "task") {
      return item.status !== "done" && item.status !== "cancelled" &&
        "effectiveOwnerId" in item && item.effectiveOwnerId === memberId;
    }
    return item.status !== "completed" && item.status !== "archived" &&
      item.ownerMemberId === memberId;
  });
  const outstandingDeclineIds = new Set(outstandingDeclines.map((row) => row.id));
  const uniqueRows = new Map([...pendingRows, ...historyRows, ...outstandingDeclines].map((row) => [row.id, row]));
  const rows = [...uniqueRows.values()].sort((a, b) =>
    b.requestedAt.localeCompare(a.requestedAt) || b.id - a.id);
  type OwnershipTree = { ownerInheritanceMode: string; children: OwnershipTree[] };
  const inheritedBelowTask = (task: OwnershipTree): number => {
    let count = 0;
    for (const child of task.children) {
      if (child.ownerInheritanceMode !== "inherit") continue;
      count += 1 + inheritedBelowTask(child);
    }
    return count;
  };
  return rows.map((row) => {
    const visible = row.entityType === "task"
      ? graph.tasksById.get(row.workItemId)
      : graph.projectWithComputed(row.workItemId);
    return {
      id: row.id,
      entityType: row.entityType,
      workItemId: row.workItemId,
      requesterMemberId: row.requesterMemberId,
      recipientMemberId: row.recipientMemberId,
      requestedAt: row.requestedAt,
      resolvedAt: row.resolvedAt,
      attentionAcknowledgedAt: row.attentionAcknowledgedAt,
      status: row.status,
      revisionAtRequest: row.revisionAtRequest,
      direction: row.recipientMemberId === memberId ? "incoming" as const : "outgoing" as const,
      needsAttention: outstandingDeclineIds.has(row.id),
      // Work-scope details stay hidden until the accepted owner can see them.
      item: visible ? {
        title: visible.title,
        status: visible.status,
        dueDate: visible.dueDate,
        scheduledDate: visible.scheduledDate,
        revisitAt: visible.revisitAt,
        currentOwnerMemberId: row.entityType === "task" ? ("effectiveOwnerId" in visible ? visible.effectiveOwnerId : null) : visible.ownerMemberId,
        inheritedTaskCount: row.entityType === "task"
          ? inheritedBelowTask(visible as Parameters<typeof inheritedBelowTask>[0])
          : (graph.rootsByProject.get(row.workItemId) ?? []).reduce((count, child) =>
              child.ownerInheritanceMode === "inherit" ? count + 1 + inheritedBelowTask(child) : count, 0),
      } : null,
    };
  });
}

export function resolveResponsibilityHandoff(
  db: Db,
  handoffId: number,
  decision: "accept" | "decline" | "withdraw" | "retain",
  context?: MutationContext,
) {
  const memberId = requireActor(context);
  const result = db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const handoff = tx.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, handoffId)).get();
    if (!handoff) throw AppError.notFound("handoff_not_found", "The handoff request was not found.");
    const allowed = decision === "withdraw" || decision === "retain"
      ? handoff.requesterMemberId === memberId
      : handoff.recipientMemberId === memberId;
    if (!allowed) throw AppError.forbidden("handoff_participant_required", "Only a participant can resolve this request.");
    if (decision === "retain") {
      if (handoff.status !== "declined") throw AppError.conflict("handoff_already_resolved", "Only a declined request can be acknowledged.");
      if (handoff.attentionAcknowledgedAt !== null) return handoff;
      const acknowledgedAt = nowIso();
      tx.update(schema.responsibilityHandoffs)
        .set({ attentionAcknowledgedAt: acknowledgedAt })
        .where(and(
          eq(schema.responsibilityHandoffs.id, handoffId),
          eq(schema.responsibilityHandoffs.status, "declined"),
        )).run();
      return { ...handoff, attentionAcknowledgedAt: acknowledgedAt };
    }
    if (handoff.status !== "pending") throw AppError.conflict("handoff_already_resolved", "This handoff request is no longer pending.");
    const current = tx.select({
      id: schema.workItems.id, parentId: schema.workItems.parentId, role: schema.workItems.role,
      scope: schema.workItems.scope, privacyOwnerMemberId: schema.workItems.privacyOwnerMemberId,
    })
      .from(schema.workItems).where(eq(schema.workItems.id, handoff.workItemId)).get();
    if (!current || current.role !== (handoff.entityType === "task" ? "task" : "story") ||
      (current.privacyOwnerMemberId != null && current.privacyOwnerMemberId !== memberId)) {
      const staleAt = nowIso();
      tx.update(schema.responsibilityHandoffs).set({ status: "stale", resolvedAt: staleAt, resolvedByMemberId: memberId }).where(eq(schema.responsibilityHandoffs.id, handoffId)).run();
      return { ...handoff, status: "stale" as const, resolvedAt: staleAt, resolvedByMemberId: memberId };
    }
    const item = readWorkItem(txDb, handoff.entityType, handoff.workItemId);
    const currentOwner = handoff.entityType === "task" ? effectiveOwnerId(txDb, handoff.workItemId) : (item as ReturnType<typeof getProjectOrThrow>).ownerMemberId;
    if (item.revision !== handoff.revisionAtRequest || currentOwner !== handoff.requesterMemberId ||
      !canTransferOwnership(txDb, current)) {
      const staleAt = nowIso();
      tx.update(schema.responsibilityHandoffs).set({ status: "stale", resolvedAt: staleAt, resolvedByMemberId: memberId }).where(eq(schema.responsibilityHandoffs.id, handoffId)).run();
      recordHandoffActivity(txDb, handoff.entityType, handoff.workItemId, item.title, memberId, "stale");
      return { ...handoff, status: "stale" as const, resolvedAt: staleAt, resolvedByMemberId: memberId };
    }
    if (decision === "accept") {
      // The checked offer authorizes this transfer. The recipient cannot
      // read the sender's work before accepting it.
      const transfer = { actorMemberId: memberId };
      if (handoff.entityType === "task") {
        updateTask(txDb, handoff.workItemId, { ownerMemberId: memberId, ownerInheritanceMode: "explicit", expectedRevision: item.revision }, transfer);
      } else {
        updateProject(txDb, handoff.workItemId, { ownerMemberId: memberId, expectedRevision: item.revision }, transfer);
      }
    }
    const status = decision === "accept" ? "accepted" : decision === "decline" ? "declined" : "withdrawn";
    tx.update(schema.responsibilityHandoffs).set({ status, resolvedAt: nowIso(), resolvedByMemberId: memberId }).where(eq(schema.responsibilityHandoffs.id, handoffId)).run();
    recordHandoffActivity(txDb, handoff.entityType, handoff.workItemId, item.title, memberId, status, status === "accepted" && current.scope === "work" ? handoff.id : undefined);
    return { ...handoff, status, resolvedAt: nowIso(), resolvedByMemberId: memberId };
  });
  return result;
}
