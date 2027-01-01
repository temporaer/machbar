import { asc, eq } from "drizzle-orm";
import type { IntakeDraft, IntakeRecord } from "@machbar/shared";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { workItemVisibleToViewer } from "../domain/workItemVisibility.js";
import { privateOwnerMismatch } from "../domain/treePrivacy.js";
import { AppError } from "../errors.js";
import { getEffectiveOwners } from "../repo/effectiveRepo.js";

export const INTAKE_PROJECT_INDEX_MAX_BYTES = 16 * 1024;

export function intakeExistingProjects(db: Db, scope: string, viewerMemberId: number | null) {
  return db.select({
    id: schema.workItems.id, title: schema.workItems.title, status: schema.workItems.status,
    revision: schema.workItems.revision, role: schema.workItems.role, scope: schema.workItems.scope,
    ownerMemberId: schema.workItems.ownerMemberId, privacyOwnerMemberId: schema.workItems.privacyOwnerMemberId,
    archivedAt: schema.workItems.archivedAt,
  }).from(schema.workItems).where(eq(schema.workItems.role, "story"))
    .orderBy(asc(schema.workItems.id)).all()
    .filter((row) => row.scope === scope && row.archivedAt === null &&
      (row.status === "active" || row.status === "backlog") &&
      workItemVisibleToViewer(row, viewerMemberId ?? undefined))
    .map(({ id, title, status, revision }) => ({
      id, title, status: status as "active" | "backlog", revision,
    }));
}

/** UTF-8 bound covers the complete serialized envelope, not characters or rows. */
export function intakeProjectIndex(projects: NonNullable<IntakeRecord["existingProjects"]>) {
  const index = { complete: true, projects: projects.map(({ id, title, status }) => ({ id, title, status })) };
  const serialized = JSON.stringify(index);
  return Buffer.byteLength(serialized, "utf8") <= INTAKE_PROJECT_INDEX_MAX_BYTES
    ? serialized
    : JSON.stringify({ complete: false, projects: [] });
}

export function assertIntakeDestinations(
  db: Db,
  draft: IntakeDraft,
  scope: string,
  viewerMemberId: number | null,
  committedKeys: ReadonlySet<string> = new Set(),
  committedIds: ReadonlyMap<string, number> = new Map(),
  actorMemberId: number | null = viewerMemberId,
  hasRetainedSource = false,
): void {
  const eligible = new Map(intakeExistingProjects(db, scope, viewerMemberId).map((project) => [project.id, project]));
  const issues = draft.workItems.flatMap((item, index) => {
    if (!item.enabled || item.existingProjectId == null || committedKeys.has(item.key)) return [];
    const project = eligible.get(item.existingProjectId);
    if (item.kind === "action" && item.parentKey === null && project &&
      item.existingProjectRevision === project.revision) return [];
    return [{
      path: ["workItems", index, "existingProjectId"],
      code: "invalid_parent",
      message: "The destination is unavailable or has changed. Choose a destination again or remove the association.",
    }];
  });
  if (issues.length) throw AppError.badRequest("intake_draft_invalid", "Review the project destinations.", { issues });

  const enabled = new Map(draft.workItems.filter(item => item.enabled).map(item => [item.key, item]));
  let owners: ReturnType<typeof getEffectiveOwners> | undefined;
  const resolved = new Map<string, { owner: number | null; privacy: number | null }>();
  const requiredKeys = new Set([...enabled.values()]
    .filter(item => !committedKeys.has(item.key) && item.parentKey !== null && committedKeys.has(item.parentKey))
    .map(item => item.parentKey!));
  if (draft.retainSourceInPaperless && hasRetainedSource) {
    const firstRoot = [...enabled.values()].find(item => item.parentKey === null);
    if (firstRoot && committedKeys.has(firstRoot.key)) requiredKeys.add(firstRoot.key);
  }
  for (const key of requiredKeys) {
    const item = enabled.get(key);
    const id = committedIds.get(key);
    const row = id === undefined ? undefined : db.select({
      id: schema.workItems.id, role: schema.workItems.role, taskKind: schema.workItems.taskKind,
      scope: schema.workItems.scope, ownerMemberId: schema.workItems.ownerMemberId,
      privacyOwnerMemberId: schema.workItems.privacyOwnerMemberId,
    }).from(schema.workItems).where(eq(schema.workItems.id, id)).get();
    const owner = row?.role === "task" && row.scope === "work"
      ? (owners ??= getEffectiveOwners(db)).get(row.id)?.ownerId ?? null : null;
    if (!item || !row || row.scope !== scope || (item.kind === "project" ? row.role !== "story"
      : row.role !== "task" || row.taskKind !== item.kind)
      || !workItemVisibleToViewer(row, viewerMemberId ?? undefined, owner)) {
      throw AppError.badRequest("intake_draft_invalid", "The destination is unavailable or has changed.");
    }
  }
  const resolve = (key: string): { owner: number | null; privacy: number | null } => {
    const cached = resolved.get(key);
    if (cached) return cached;
    const item = enabled.get(key)!;
    const committedId = committedIds.get(key);
    const committed = committedId === undefined ? undefined
      : db.select().from(schema.workItems).where(eq(schema.workItems.id, committedId)).get();
    if (committed) {
      const state = {
        owner: committed.role === "task" ? (owners ??= getEffectiveOwners(db)).get(committed.id)?.ownerId ?? null : committed.ownerMemberId,
        privacy: committed.privacyOwnerMemberId,
      };
      resolved.set(key, state);
      return state;
    }
    const destination = item.existingProjectId == null || !eligible.has(item.existingProjectId) ? undefined
      : db.select().from(schema.workItems).where(eq(schema.workItems.id, item.existingProjectId)).get();
    const parent = item.parentKey !== null ? resolve(item.parentKey)
      : destination ? { owner: destination.ownerMemberId, privacy: destination.privacyOwnerMemberId }
      : undefined;
    const explicit = item.kind === "reference" || (item.kind === "project" && scope !== "work")
      ? null : item.ownerMemberId;
    const owner = item.kind === "project" && scope !== "work" ? null
      : explicit ?? parent?.owner ?? (scope === "work" ? (item.kind === "project" ? actorMemberId : viewerMemberId) : null);
    const state = { owner, privacy: parent?.privacy ?? null };
    if (!committedKeys.has(key) && privateOwnerMismatch(scope, owner, state.privacy, parent?.owner)) {
      throw AppError.conflict("scope_mismatch", "Private work must belong to the same owner.");
    }
    resolved.set(key, state);
    return state;
  };
  for (const key of enabled.keys()) if (!committedKeys.has(key)) resolve(key);
}
