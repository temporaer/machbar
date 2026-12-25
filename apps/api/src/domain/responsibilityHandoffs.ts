import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { AppError } from "../errors.js";
import { Graph } from "./graph.js";
import { effectiveOwnerId, nowIso, type MutationContext } from "./workItemShared.js";
import { updateTask } from "./taskCrud.js";
import { getProjectOrThrow, updateProject } from "./storyCrud.js";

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
    const item = readWorkItem(txDb, type, id);
    if (item.revision !== expectedRevision) throw AppError.conflict("stale_write_conflict", "This item changed. Reload before offering it.");
    const ownerId = type === "task" ? effectiveOwnerId(txDb, id) : (item as ReturnType<typeof getProjectOrThrow>).ownerMemberId;
    if (ownerId !== requesterMemberId) throw AppError.forbidden("handoff_owner_required", "Only the current responsible member can offer a handoff.");
    if (type === "task" && (item as { kind?: string }).kind === "reference") throw AppError.conflict("handoff_not_actionable", "Reference items cannot be handed off.");
    if (!tx.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.id, recipientMemberId)).get()) {
      throw AppError.notFound("member_not_found", "The selected member was not found.");
    }
    const pending = tx.select().from(schema.responsibilityHandoffs).where(and(
      eq(schema.responsibilityHandoffs.workItemId, id),
      eq(schema.responsibilityHandoffs.status, "pending"),
    )).get();
    if (pending) {
      if (pending.requesterMemberId === requesterMemberId && pending.recipientMemberId === recipientMemberId) return pending;
      tx.update(schema.responsibilityHandoffs).set({ status: "superseded", resolvedAt: nowIso(), resolvedByMemberId: requesterMemberId }).where(eq(schema.responsibilityHandoffs.id, pending.id)).run();
    }
    return tx.insert(schema.responsibilityHandoffs).values({
      workItemId: id,
      entityType: type,
      requesterMemberId,
      recipientMemberId,
      status: "pending",
      requestedAt: nowIso(),
      revisionAtRequest: item.revision,
    }).returning().get();
  });
}

export function listResponsibilityHandoffs(db: Db, context?: MutationContext) {
  const memberId = requireActor(context);
  const rows = db.select().from(schema.responsibilityHandoffs).orderBy(desc(schema.responsibilityHandoffs.requestedAt)).all().filter((row) => row.requesterMemberId === memberId || row.recipientMemberId === memberId).slice(0, 100);
  const graph = Graph.load(db, undefined, memberId);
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
      status: row.status,
      revisionAtRequest: row.revisionAtRequest,
      direction: row.recipientMemberId === memberId ? "incoming" as const : "outgoing" as const,
      // Work-scope details stay hidden until the accepted owner can see them.
      item: visible ? { title: visible.title, status: visible.status } : null,
    };
  });
}

export function resolveResponsibilityHandoff(
  db: Db,
  handoffId: number,
  decision: "accept" | "decline" | "withdraw",
  context?: MutationContext,
) {
  const memberId = requireActor(context);
  const result = db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const handoff = tx.select().from(schema.responsibilityHandoffs).where(eq(schema.responsibilityHandoffs.id, handoffId)).get();
    if (!handoff) throw AppError.notFound("handoff_not_found", "The handoff request was not found.");
    const allowed = decision === "withdraw" ? handoff.requesterMemberId === memberId : handoff.recipientMemberId === memberId;
    if (!allowed) throw AppError.forbidden("handoff_participant_required", "Only a participant can resolve this request.");
    if (handoff.status !== "pending") throw AppError.conflict("handoff_already_resolved", "This handoff request is no longer pending.");
    const item = readWorkItem(txDb, handoff.entityType, handoff.workItemId);
    const currentOwner = handoff.entityType === "task" ? effectiveOwnerId(txDb, handoff.workItemId) : (item as ReturnType<typeof getProjectOrThrow>).ownerMemberId;
    if (item.revision !== handoff.revisionAtRequest || currentOwner !== handoff.requesterMemberId) {
      tx.update(schema.responsibilityHandoffs).set({ status: "stale", resolvedAt: nowIso(), resolvedByMemberId: memberId }).where(eq(schema.responsibilityHandoffs.id, handoffId)).run();
      return { ...handoff, status: "stale" as const };
    }
    if (decision === "accept") {
      if (handoff.entityType === "task") {
        updateTask(txDb, handoff.workItemId, { ownerMemberId: memberId, ownerInheritanceMode: "explicit", expectedRevision: item.revision }, { actorMemberId: memberId, viewerMemberId: handoff.requesterMemberId });
      } else {
        updateProject(txDb, handoff.workItemId, { ownerMemberId: memberId, expectedRevision: item.revision }, { actorMemberId: memberId, viewerMemberId: handoff.requesterMemberId });
      }
    }
    const status = decision === "accept" ? "accepted" : decision === "decline" ? "declined" : "withdrawn";
    tx.update(schema.responsibilityHandoffs).set({ status, resolvedAt: nowIso(), resolvedByMemberId: memberId }).where(eq(schema.responsibilityHandoffs.id, handoffId)).run();
    return { ...handoff, status, resolvedAt: nowIso(), resolvedByMemberId: memberId };
  });
  if (result.status === "stale") throw AppError.conflict("handoff_stale", "The work changed after this request. Ask for a new handoff.");
  return result;
}
