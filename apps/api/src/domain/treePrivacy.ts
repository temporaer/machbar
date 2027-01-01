import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { workItems } from "../db/schema.js";
import { AppError } from "../errors.js";
import { getEffectiveOwners } from "../repo/effectiveRepo.js";
import { getAncestorIds, getDescendantIds, getDirectChildren } from "../repo/treeRepo.js";
import { workItemVisibleToViewer } from "./workItemVisibility.js";
import type { MutationContext } from "./workItemShared.js";

export function privateOwnerMismatch(
  scope: string, owner: number | null, privacy: number | null, parentOwner?: number | null,
): boolean {
  return (scope === "work" && (owner === null || (parentOwner !== undefined && owner !== parentOwner)))
    || (privacy !== null && owner !== null && owner !== privacy);
}

/** Compare actual visibility boundaries, not stored task assignments. SQLite
 * may have propagated durable privacy after INSERT/UPDATE ... RETURNING. */
export function hasMixedPrivacy(db: Db, rootId?: number): boolean {
  const rows = db.select({
    id: workItems.id, parentId: workItems.parentId, role: workItems.role,
    scope: workItems.scope, owner: workItems.ownerMemberId, privacy: workItems.privacyOwnerMemberId,
  }).from(workItems).where(rootId === undefined ? undefined
    : inArray(workItems.id, [rootId, ...getDescendantIds(db, rootId)])).all();
  const owners = rows.some(row => row.scope === "work" || row.privacy !== null)
    ? getEffectiveOwners(db, [], rootId) : null;
  const byId = new Map(rows.map(row => [row.id, row]));
  const owner = (row: typeof rows[number]) =>
    row.role === "task" ? owners?.get(row.id)?.ownerId ?? null : row.owner;
  return rows.some(row => {
    const responsible = owner(row);
    if (privateOwnerMismatch(row.scope, responsible, row.privacy)) return true;
    if (row.parentId === null) return false;
    const parent = byId.get(row.parentId);
    return !parent || parent.scope !== row.scope || parent.privacy !== row.privacy ||
      privateOwnerMismatch(row.scope, responsible, row.privacy, owner(parent));
  });
}

export function assertTreePrivacy(db: Db, id: number): void {
  const root = getAncestorIds(db, id).at(-1) ?? id;
  if (hasMixedPrivacy(db, root)) {
    throw AppError.conflict("scope_mismatch", "A hierarchy must be shared or belong to one private owner.");
  }
}

export function assertOwnerChangeVisible(
  db: Db,
  id: number,
  patch: Partial<typeof workItems.$inferInsert>,
  context?: MutationContext,
): void {
  if (!context || (!("viewerMemberId" in context) && context.viewerScope === undefined)) return;
  const row = db.select().from(workItems).where(eq(workItems.id, id)).get();
  if (!row || (row.scope !== "work" && row.privacyOwnerMemberId === null)) return;
  const next = { ...row, ...patch };
  let owner = next.ownerMemberId;
  if (next.role === "task") {
    if (next.ownerInheritanceMode === "none") owner = null;
    if (next.ownerInheritanceMode === "inherit") {
      const parent = next.parentId === null ? undefined
        : db.select().from(workItems).where(eq(workItems.id, next.parentId)).get();
      owner = parent?.role === "task"
        ? getEffectiveOwners(db).get(parent.id)?.ownerId ?? null
        : parent?.ownerMemberId ?? null;
    }
  }
  if (!workItemVisibleToViewer(next, context.viewerMemberId ?? undefined, owner)) {
    throw AppError.conflict("scope_mismatch", "A private item cannot be assigned away from its current viewer.");
  }
}

/** Null-parent sibling groups span unrelated trees. Reordering or inserting
 * a successor must not touch another owner's top-level positions/revisions. */
export function taskSiblings(db: Db, parentId: number | null, task: {
  id: number; scope: string; privacyOwnerMemberId?: number | null; effectiveOwnerId: number | null;
}) {
  const siblings = getDirectChildren(db, parentId).filter(item => item.id !== task.id);
  if (parentId !== null) return siblings;
  const viewer = task.privacyOwnerMemberId ?? task.effectiveOwnerId ?? undefined;
  return siblings.filter(item => item.scope === task.scope &&
    item.privacyOwnerMemberId === (task.privacyOwnerMemberId ?? null) &&
    workItemVisibleToViewer(item, viewer, item.ownerInheritanceMode === "explicit" ? item.ownerMemberId : null));
}
