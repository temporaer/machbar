import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { EffectiveOwner } from "./effectiveRepo.js";
import { getEffectiveOwners } from "./effectiveRepo.js";
import { getDescendantIds } from "./treeRepo.js";

/** Acceptance changes only the offered owner. Projects never inherit a driver. */
export function canTransferOwnership(db: Db, item: { id: number; parentId: number | null; scope: string }): boolean {
  if (item.scope !== "work") return true;
  if (item.parentId !== null) return false;
  const items = schema.workItems;
  return !db.select({ id: items.id }).from(items).where(and(
    inArray(items.id, getDescendantIds(db, item.id)),
    or(eq(items.role, "story"), ne(items.ownerInheritanceMode, "inherit")),
  )).get();
}

/** Close offers after an item is directly reassigned, retired, or completed. */
export function closePendingResponsibilityHandoffs(
  db: Db,
  entityType: "task" | "project",
  workItemIds: number | readonly number[],
  resolvedByMemberId: number | null,
  status: "stale" | "superseded" = "stale",
): void {
  const ids = typeof workItemIds === "number" ? [workItemIds] : workItemIds;
  for (const id of ids) {
    db.update(schema.responsibilityHandoffs)
      .set({ status, resolvedAt: new Date().toISOString(), resolvedByMemberId })
      .where(and(
        eq(schema.responsibilityHandoffs.entityType, entityType),
        eq(schema.responsibilityHandoffs.workItemId, id),
        eq(schema.responsibilityHandoffs.status, "pending"),
      )).run();
    db.update(schema.responsibilityHandoffs)
      .set({ attentionAcknowledgedAt: new Date().toISOString() })
      .where(and(
        eq(schema.responsibilityHandoffs.entityType, entityType),
        eq(schema.responsibilityHandoffs.workItemId, id),
        eq(schema.responsibilityHandoffs.status, "declined"),
        isNull(schema.responsibilityHandoffs.attentionAcknowledgedAt),
      )).run();
  }
}

export function closePendingResponsibilityHandoffsForOwnerChanges(
  db: Db,
  taskIds: readonly number[],
  ownersBefore: ReadonlyMap<number, EffectiveOwner>,
  ownersAfter: ReadonlyMap<number, EffectiveOwner>,
  resolvedByMemberId: number | null,
): void {
  const changedTaskIds = taskIds.filter((id) =>
    (ownersBefore.get(id)?.ownerId ?? null) !== (ownersAfter.get(id)?.ownerId ?? null));
  closePendingResponsibilityHandoffs(db, "task", changedTaskIds, resolvedByMemberId);
}

export function reconcileStalePendingResponsibilityHandoffs(db: Db, workItemIds?: number[]): void {
  const pending = db.select().from(schema.responsibilityHandoffs)
    .where(and(
      eq(schema.responsibilityHandoffs.status, "pending"),
      workItemIds && inArray(schema.responsibilityHandoffs.workItemId, workItemIds),
    )).all();
  if (pending.length === 0) return;
  const items = db.select({
    id: schema.workItems.id,
    parentId: schema.workItems.parentId,
    scope: schema.workItems.scope,
    archivedAt: schema.workItems.archivedAt,
    role: schema.workItems.role,
    status: schema.workItems.status,
    revision: schema.workItems.revision,
    ownerMemberId: schema.workItems.ownerMemberId,
    privacyOwnerMemberId: schema.workItems.privacyOwnerMemberId,
    taskKind: schema.workItems.taskKind,
  }).from(schema.workItems)
    .where(inArray(schema.workItems.id, [...new Set(pending.map((row) => row.workItemId))])).all();
  const itemsById = new Map(items.map((item) => [item.id, item]));
  const owners = getEffectiveOwners(db);
  const staleIds = pending.filter((handoff) => {
    const item = itemsById.get(handoff.workItemId);
    if (!item || item.role !== (handoff.entityType === "task" ? "task" : "story") ||
      item.revision !== handoff.revisionAtRequest || !canTransferOwnership(db, item)) return true;
    if (item.privacyOwnerMemberId !== null && item.privacyOwnerMemberId !== handoff.recipientMemberId) return true;
    if (handoff.entityType === "task") {
      return item.taskKind === "reference" || item.status === "done" || item.status === "cancelled" ||
        (owners.get(item.id)?.ownerId ?? null) !== handoff.requesterMemberId;
    }
    return item.status === "done" || item.archivedAt !== null ||
      item.ownerMemberId !== handoff.requesterMemberId;
  }).map((handoff) => handoff.id);
  if (staleIds.length === 0) return;
  db.update(schema.responsibilityHandoffs)
    .set({ status: "stale", resolvedAt: new Date().toISOString(), resolvedByMemberId: null })
    .where(and(
      inArray(schema.responsibilityHandoffs.id, staleIds),
      eq(schema.responsibilityHandoffs.status, "pending"),
    )).run();
}
