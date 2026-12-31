import { inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { workItems } from "../db/schema.js";
import { AppError } from "../errors.js";
import { getEffectiveOwners } from "../repo/effectiveRepo.js";
import { getAncestorIds, getDescendantIds, getDirectChildren } from "../repo/treeRepo.js";
import { workItemVisibleToViewer } from "./workItemVisibility.js";

/** Compare actual visibility boundaries, not stored task assignments. SQLite
 * may have propagated durable privacy after INSERT/UPDATE ... RETURNING. */
export function hasMixedPrivacy(db: Db, rootId?: number): boolean {
  const rows = db.select({
    id: workItems.id, parentId: workItems.parentId, role: workItems.role,
    scope: workItems.scope, owner: workItems.ownerMemberId, privacy: workItems.privacyOwnerMemberId,
  }).from(workItems).where(rootId === undefined ? undefined
    : inArray(workItems.id, [rootId, ...getDescendantIds(db, rootId)])).all();
  const owners = rows.some(row => row.scope === "work" || row.privacy !== null)
    ? getEffectiveOwners(db) : null;
  const byId = new Map(rows.map(row => [row.id, row]));
  const owner = (row: typeof rows[number]) =>
    row.role === "task" ? owners?.get(row.id)?.ownerId ?? null : row.owner;
  return rows.some(row => {
    const responsible = owner(row);
    if (row.scope === "work" && responsible === null) return true;
    if (row.privacy !== null && responsible !== null && responsible !== row.privacy) return true;
    if (row.parentId === null) return false;
    const parent = byId.get(row.parentId);
    return !parent || parent.scope !== row.scope || parent.privacy !== row.privacy ||
      (row.scope === "work" && responsible !== owner(parent));
  });
}

export function assertTreePrivacy(db: Db, id: number): void {
  const root = getAncestorIds(db, id).at(-1) ?? id;
  if (hasMixedPrivacy(db, root)) {
    throw AppError.conflict("scope_mismatch", "A hierarchy must be shared or belong to one private owner.");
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
