import type { ActivityEventMetadata } from "@machbar/shared";
import { eq, inArray, and } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

type HandoffActivity = {
  entityId: number | null;
  entityType: "task" | "project";
  metadata: unknown;
};

export function isWorkHandoffAcceptance(event: HandoffActivity): boolean {
  const metadata = (event.metadata ?? {}) as ActivityEventMetadata;
  return metadata.scope === "work" && metadata.changedFields?.includes("responsibility_handoff_accepted") === true;
}

export function isProtectedHandoffActivity(event: HandoffActivity, currentPrivacyOwner: number | null | undefined): boolean {
  const metadata = (event.metadata ?? {}) as ActivityEventMetadata;
  return metadata.changedFields?.some(field => field.startsWith("responsibility_handoff_")) === true &&
    (metadata.scope === "work" || currentPrivacyOwner != null ||
      metadata.before?.privacyOwnerMemberId != null || metadata.after?.privacyOwnerMemberId != null);
}

export function loadHandoffAcceptanceParticipants(db: Db, events: HandoffActivity[]) {
  const ids = events.filter(isWorkHandoffAcceptance)
    .map(event => (event.metadata as ActivityEventMetadata).responsibilityHandoffId)
    .filter((id): id is number => id !== undefined);
  if (ids.length === 0) return new Map<number, typeof schema.responsibilityHandoffs.$inferSelect>();
  const rows = db.select().from(schema.responsibilityHandoffs).where(and(
    inArray(schema.responsibilityHandoffs.id, ids),
    eq(schema.responsibilityHandoffs.status, "accepted"),
  )).all();
  return new Map(rows.map(row => [row.id, row]));
}

export function canSeeHandoffAcceptance(
  event: HandoffActivity,
  viewerMemberId: number | null,
  handoffs: ReturnType<typeof loadHandoffAcceptanceParticipants>,
): boolean {
  const metadata = (event.metadata ?? {}) as ActivityEventMetadata;
  const handoff = metadata.responsibilityHandoffId === undefined ? undefined : handoffs.get(metadata.responsibilityHandoffId);
  return handoff !== undefined && handoff.entityType === event.entityType &&
    handoff.workItemId === (event.entityId ?? metadata.affectedWorkItemId) &&
    (viewerMemberId === handoff.requesterMemberId || viewerMemberId === handoff.recipientMemberId);
}
