import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { isReadAccessError, isStaleWriteConflict } from "./errorMessage";

type SessionIdentity = {
  taskId: number;
  openingId: number;
  memberId: number | null;
};

type TextField = "title" | "notes";
type OneShot = "checklist" | "attachment";
type DraftOwner = TextField | OneShot;
type Draft = { revision: number; baseline?: string | undefined };

type Session = SessionIdentity & {
  id: symbol;
  revision: number;
  retired: boolean;
  drafts: Partial<Record<DraftOwner, Draft>>;
  conflictedDrafts: Set<DraftOwner>;
  savingDrafts: Set<DraftOwner>;
  lastReceipts: Partial<Record<DraftOwner, TaskDetailEditReceipt>>;
};

export type TaskDetailEditReceipt = Readonly<{
  sessionId: symbol;
  taskId: number;
  openingId: number;
  expectedRevision: number;
  revision: number;
}>;

export type TaskDetailEditCommit<T> =
  | { kind: "committed" | "unchanged"; value: T; receipt: TaskDetailEditReceipt }
  | { kind: "unconfirmed" }
  | { kind: "retired" };

function sameIdentity(left: SessionIdentity, right: SessionIdentity): boolean {
  return left.taskId === right.taskId &&
    left.openingId === right.openingId &&
    left.memberId === right.memberId;
}

export function useTaskDetailEditingSession({
  taskId,
  openingId,
  memberId,
  readRevision,
  recoveredSessionId,
}: {
  taskId: number | null;
  openingId: number;
  memberId: number | null;
  readRevision: number | null;
  recoveredSessionId?: symbol | null;
}) {
  const sessionRef = useRef<Session | null>(null);
  const [, setVersion] = useState(0);
  const update = useCallback(() => setVersion((version) => version + 1), []);
  const identity = taskId === null ? null : { taskId, openingId, memberId };
  let session = sessionRef.current;
  if (!identity || (session && !sameIdentity(session, identity))) {
    if (session) session.retired = true;
    sessionRef.current = null;
    session = null;
  }
  if (session?.retired && session.id === recoveredSessionId && readRevision !== null) {
    sessionRef.current = null;
    session = null;
  }
  if (identity && session === null && readRevision !== null) {
    session = { ...identity, id: Symbol("task-detail-edit-session"), revision: readRevision,
      retired: false, drafts: {},
      conflictedDrafts: new Set(), savingDrafts: new Set(),
      lastReceipts: {} };
    sessionRef.current = session;
  }
  if (identity && session && readRevision !== null && Object.keys(session.drafts).length === 0 &&
    !session.retired && session.conflictedDrafts.size === 0 && session.savingDrafts.size === 0 &&
    readRevision > session.revision) {
    session.revision = readRevision;
  }

  const begin = useCallback((draftOwner?: DraftOwner, baseline?: string): { sessionId: symbol; revision: number } | null => {
    if (taskId === null || readRevision === null) return null;
    const current = sessionRef.current;
    if (current?.retired) return null;
    if (current && !current.retired) {
      if (draftOwner) {
        const existingRevision = current.drafts[draftOwner]?.revision;
        if (existingRevision !== undefined) {
          update();
          return { sessionId: current.id, revision: existingRevision };
        }
        if (readRevision > current.revision) current.revision = readRevision;
        current.drafts[draftOwner] = { revision: current.revision, baseline };
      }
      update();
      return { sessionId: current.id, revision: Math.max(current.revision, readRevision) };
    }
    const next: Session = { taskId, openingId, memberId, id: Symbol("task-detail-edit-session"),
      revision: readRevision, retired: false,
      drafts: draftOwner ? { [draftOwner]: { revision: readRevision, baseline } } : {},
      conflictedDrafts: new Set(), savingDrafts: new Set(), lastReceipts: {} };
    sessionRef.current = next;
    update();
    return { sessionId: next.id, revision: next.revision };
  }, [taskId, openingId, memberId, readRevision, update]);
  const endDraft = useCallback((draftOwner: DraftOwner): void => {
    const current = sessionRef.current;
    if (!current || current.retired || !current.drafts[draftOwner]) return;
    delete current.drafts[draftOwner];
    current.conflictedDrafts.delete(draftOwner);
    current.savingDrafts.delete(draftOwner);
    if (Object.keys(current.drafts).length === 0 && current.conflictedDrafts.size === 0 &&
      current.savingDrafts.size === 0 && readRevision !== null &&
      readRevision > current.revision) {
      current.revision = readRevision;
    }
    update();
  }, [readRevision, update]);
  const retire = useCallback((sessionId: symbol): void => {
    const current = sessionRef.current;
    if (!current || current.id !== sessionId || current.retired) return;
    current.retired = true;
    update();
  }, [update]);
  const rebaseDraftToRead = useCallback((draftOwner: TextField, baseline?: string): boolean => {
    const current = sessionRef.current;
    if (!current || current.retired || readRevision === null || current.savingDrafts.has(draftOwner) ||
      readRevision <= (current.drafts[draftOwner]?.revision ?? current.revision)) return false;
    current.drafts[draftOwner] = {
      revision: readRevision, baseline: baseline ?? current.drafts[draftOwner]?.baseline,
    };
    current.conflictedDrafts.delete(draftOwner);
    if (Object.keys(current.drafts).length === 1) current.revision = readRevision;
    update();
    return true;
  }, [readRevision]);
  const commit = useCallback(async <T extends { id: number; revision: number; title: string; notes: string }>(
    draftOwner: DraftOwner,
    write: (expectedRevision: number) => Promise<T | undefined>,
    isUnchanged?: (value: T) => boolean,
    explicitRevision?: number,
  ): Promise<TaskDetailEditCommit<T>> => {
    const current = sessionRef.current;
    if (!current || current.retired) return { kind: "retired" };
    if (current.savingDrafts.has(draftOwner) || current.conflictedDrafts.has(draftOwner)) return { kind: "unconfirmed" };
    const capturedRevision = current.drafts[draftOwner]?.revision ?? current.revision;
    const expectedRevision = explicitRevision !== undefined &&
      explicitRevision >= capturedRevision ? explicitRevision : capturedRevision;
    current.savingDrafts.add(draftOwner);
    current.drafts[draftOwner] = { ...current.drafts[draftOwner], revision: expectedRevision };
    update();
    try {
      const value = await write(expectedRevision);
      if (sessionRef.current !== current || current.retired) return { kind: "retired" };
      if (!value || value.id !== current.taskId || !Number.isSafeInteger(value.revision) ||
        value.revision < expectedRevision ||
        (value.revision === expectedRevision && !isUnchanged?.(value))) return { kind: "unconfirmed" };
      if (value.revision >= current.revision) current.revision = value.revision;
      current.conflictedDrafts.delete(draftOwner);
      for (const field of ["title", "notes"] as const) {
        const sibling = current.drafts[field];
        if (field !== draftOwner && (draftOwner !== "attachment" || field === "title") &&
          sibling?.revision === expectedRevision &&
          !current.conflictedDrafts.has(field) &&
          sibling.baseline !== undefined && sibling.baseline === value[field]) {
          sibling.revision = value.revision;
        }
      }
      const receipt = Object.freeze({
        sessionId: current.id,
        taskId: current.taskId,
        openingId: current.openingId,
        expectedRevision,
        revision: value.revision,
      });
      current.lastReceipts[draftOwner] = receipt;
      return {
        kind: value.revision === expectedRevision ? "unchanged" : "committed",
        value,
        receipt,
      };
    } catch (cause) {
      if (sessionRef.current !== current || current.retired) return { kind: "retired" };
      if (isReadAccessError(cause)) {
        current.retired = true;
      } else if (isStaleWriteConflict(cause)) {
        current.conflictedDrafts.add(draftOwner);
      }
      throw cause;
    } finally {
      if (sessionRef.current === current) {
        current.savingDrafts.delete(draftOwner);
        update();
      }
    }
  }, [update]);

  useLayoutEffect(() => () => {
    if (sessionRef.current === session && session) session.retired = true;
  }, [session]);

  return {
    get sessionId() { return sessionRef.current?.id ?? null; },
    get revision() {
      const current = sessionRef.current;
      return current && !current.retired ? current.revision : null;
    },
    get retired() { return sessionRef.current?.retired ?? false; },
    get conflicted() { return (sessionRef.current?.conflictedDrafts.size ?? 0) > 0; },
    revisionForDraft: (draftOwner: DraftOwner) =>
      sessionRef.current?.drafts[draftOwner]?.revision ??
      sessionRef.current?.revision ??
      null,
    isDraftConflicted: (draftOwner: DraftOwner) =>
      sessionRef.current?.conflictedDrafts.has(draftOwner) ?? false,
    isDraftSaving: (draftOwner: DraftOwner) =>
      sessionRef.current?.savingDrafts.has(draftOwner) ?? false,
    lastReceipt: (draftOwner: DraftOwner) =>
      sessionRef.current?.lastReceipts[draftOwner],
    begin,
    commit,
    retire,
    rebaseDraftToRead,
    endDraft,
  };
}

export type TaskDetailEditingSession = ReturnType<typeof useTaskDetailEditingSession>;
