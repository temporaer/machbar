import { api, type CreateTaskInput, type CreationIntent } from "./api";
import type { resolvedCaptureMetadata } from "./captureSyntax";
import { ownerAssignmentPatch } from "./taskMutations";
import type { SepaTransfer } from "@machbar/shared";

export type CaptureReadiness = "captured" | "actionable";

export function suggestedCaptureReadiness({
  dueDate, scheduledDate, owner, priority, context, size,
}: {
  dueDate: boolean;
  scheduledDate: boolean;
  owner: boolean;
  priority: boolean;
  context: boolean;
  size: boolean;
}): CaptureReadiness {
  return dueDate || scheduledDate || owner || [priority, context, size].filter(Boolean).length >= 2
    ? "actionable"
    : "captured";
}

type CaptureDraft = {
  title: string;
  currentMemberId: number | null;
} & (
  | { mode: "thought" }
  | {
      mode: "standard";
      notes: string;
      projectId: number | null;
      parentTaskId: number | null;
      scope: "work" | undefined;
      dueDate: string | null;
      priority: number | null;
      readiness: CaptureReadiness;
      metadata: ReturnType<typeof resolvedCaptureMetadata>;
      sepaTransfer?: SepaTransfer | null;
    }
);

function taskInput(draft: CaptureDraft): CreateTaskInput {
  const { title, currentMemberId } = draft;
  if (draft.mode === "thought") {
    return { title, createdByMemberId: currentMemberId, status: "captured", ...ownerAssignmentPatch(null) };
  }
  const { projectId, parentTaskId, notes, scope, priority, metadata, readiness } = draft;
  return {
    title,
    ...(notes ? { notes } : {}),
    ...(draft.sepaTransfer ? { sepaTransfer: draft.sepaTransfer } : {}),
    projectId,
    parentTaskId,
    createdByMemberId: currentMemberId,
    status: projectId === null && parentTaskId === null ? readiness : "actionable",
    ...(scope ? { scope } : {}),
    dueDate: metadata.dueDate ?? draft.dueDate,
    scheduledDate: metadata.scheduledDate ?? null,
    ...(priority !== null ? { priority } : {}),
    ...(metadata.size !== undefined ? { size: metadata.size } : {}),
    ...(metadata.tagIds.length ? { tagIds: metadata.tagIds } : {}),
    ...(metadata.contextIds.length
      ? { contextIds: metadata.contextIds, contextInheritanceMode: "explicit" }
      : {}),
    ...(metadata.ownerMemberId !== undefined
      ? ownerAssignmentPatch(metadata.ownerMemberId)
      : currentMemberId === null ? {} : ownerAssignmentPatch(currentMemberId)),
  };
}

export async function createCapturedTask(draft: CaptureDraft, intent: CreationIntent) {
  const input = taskInput(draft);
  const task = await api.createTask(input, intent);
  return { kind: "task" as const, task, needsClarification: input.status === "captured" };
}
