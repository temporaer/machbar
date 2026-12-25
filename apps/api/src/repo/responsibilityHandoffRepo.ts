import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { EffectiveOwner } from "./effectiveRepo.js";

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
