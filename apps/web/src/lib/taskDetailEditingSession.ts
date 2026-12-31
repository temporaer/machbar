import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { isReadAccessError, isStaleWriteConflict } from "./errorMessage";

type SessionIdentity = {
  taskId: number;
  openingId: number;
  memberId: number | null;
};

type Session = SessionIdentity & {
  id: symbol;
  revision: number;
  retired: boolean;
  draftRevisions: Map<string, number>;
  draftBaselines: Map<string, unknown>;
  conflictedDrafts: Set<string>;
  savingDrafts: Set<string>;
  lastReceipts: Map<string, TaskDetailEditReceipt>;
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
}: {
  taskId: number | null;
  openingId: number;
  memberId: number | null;
  readRevision: number | null;
}) {
  const sessionRef = useRef<Session | null>(null);
  const missingRetiredReadRef = useRef(false);
  const [, setVersion] = useState(0);
  const update = useCallback(() => setVersion((version) => version + 1), []);
  const identity = taskId === null ? null : { taskId, openingId, memberId };
  let session = sessionRef.current;
  if (!identity || (session && !sameIdentity(session, identity))) {
    if (session) session.retired = true;
    sessionRef.current = null;
    session = null;
    missingRetiredReadRef.current = false;
  }
  if (session?.retired && readRevision === null) {
    missingRetiredReadRef.current = true;
  } else if (session?.retired && missingRetiredReadRef.current && readRevision !== null) {
    sessionRef.current = null;
    session = null;
    missingRetiredReadRef.current = false;
  }
  if (identity && session === null && readRevision !== null) {
    session = { ...identity, id: Symbol("task-detail-edit-session"), revision: readRevision,
      retired: false, draftRevisions: new Map(), draftBaselines: new Map(),
      conflictedDrafts: new Set(), savingDrafts: new Set(),
      lastReceipts: new Map() };
    sessionRef.current = session;
  }
  if (identity && session && readRevision !== null && session.draftRevisions.size === 0 &&
    !session.retired && session.conflictedDrafts.size === 0 && session.savingDrafts.size === 0 &&
    readRevision > session.revision) {
    session.revision = readRevision;
  }

  const begin = useCallback((draftOwner?: string, baseline?: unknown): { sessionId: symbol; revision: number } | null => {
    if (taskId === null || readRevision === null) return null;
    const current = sessionRef.current;
    if (current && !current.retired) {
      if (draftOwner) {
        const existingRevision = current.draftRevisions.get(draftOwner);
        if (existingRevision !== undefined) {
          update();
          return { sessionId: current.id, revision: existingRevision };
        }
        if (readRevision > current.revision) current.revision = readRevision;
        current.draftRevisions.set(draftOwner, current.revision);
        if (baseline !== undefined) current.draftBaselines.set(draftOwner, baseline);
      }
      update();
      return { sessionId: current.id, revision: Math.max(current.revision, readRevision) };
    }
    const next: Session = { taskId, openingId, memberId, id: Symbol("task-detail-edit-session"),
      revision: readRevision, retired: false,
      draftRevisions: new Map(draftOwner ? [[draftOwner, readRevision]] : []),
      draftBaselines: new Map(draftOwner && baseline !== undefined ? [[draftOwner, baseline]] : []),
      conflictedDrafts: new Set(), savingDrafts: new Set(), lastReceipts: new Map() };
    sessionRef.current = next;
    update();
    return { sessionId: next.id, revision: next.revision };
  }, [taskId, openingId, memberId, readRevision, update]);
  const endDraft = useCallback((draftOwner: string): void => {
    const current = sessionRef.current;
    if (!current || current.retired || !current.draftRevisions.delete(draftOwner)) return;
    current.draftBaselines.delete(draftOwner);
    current.conflictedDrafts.delete(draftOwner);
    current.savingDrafts.delete(draftOwner);
    if (current.draftRevisions.size === 0 && current.conflictedDrafts.size === 0 &&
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
  const rebaseDraftToRead = useCallback((draftOwner: string, baseline?: unknown): boolean => {
    const current = sessionRef.current;
    if (!current || current.retired || readRevision === null || current.savingDrafts.has(draftOwner) ||
      readRevision <= (current.draftRevisions.get(draftOwner) ?? current.revision)) return false;
    current.draftRevisions.set(draftOwner, readRevision);
    if (baseline !== undefined) current.draftBaselines.set(draftOwner, baseline);
    current.conflictedDrafts.delete(draftOwner);
    if (current.draftRevisions.size === 1) current.revision = readRevision;
    update();
    return true;
  }, [readRevision]);
  const commit = useCallback(async <T extends { id: number; revision: number }>(
    draftOwner: string,
    write: (expectedRevision: number) => Promise<T | undefined>,
    isUnchanged?: (value: T) => boolean,
    explicitRevision?: number,
    advanceSibling?: (owner: string, baseline: unknown, value: T) => boolean,
  ): Promise<TaskDetailEditCommit<T>> => {
    const current = sessionRef.current;
    if (!current || current.retired) return { kind: "retired" };
    if (current.savingDrafts.has(draftOwner) || current.conflictedDrafts.has(draftOwner)) return { kind: "unconfirmed" };
    const capturedRevision = current.draftRevisions.get(draftOwner) ?? current.revision;
    const expectedRevision = explicitRevision !== undefined &&
      explicitRevision >= capturedRevision ? explicitRevision : capturedRevision;
    current.savingDrafts.add(draftOwner);
    current.draftRevisions.set(draftOwner, expectedRevision);
    update();
    try {
      const value = await write(expectedRevision);
      if (sessionRef.current !== current || current.retired) return { kind: "retired" };
      if (!value || value.id !== current.taskId || !Number.isSafeInteger(value.revision) ||
        value.revision < expectedRevision ||
        (value.revision === expectedRevision && !isUnchanged?.(value))) return { kind: "unconfirmed" };
      if (value.revision >= current.revision) current.revision = value.revision;
      current.conflictedDrafts.delete(draftOwner);
      for (const owner of current.draftRevisions.keys()) {
        if (owner !== draftOwner &&
          !current.conflictedDrafts.has(owner) &&
          advanceSibling?.(owner, current.draftBaselines.get(owner), value)) {
          current.draftRevisions.set(owner, value.revision);
        }
      }
      const receipt = Object.freeze({
        sessionId: current.id,
        taskId: current.taskId,
        openingId: current.openingId,
        expectedRevision,
        revision: value.revision,
      });
      current.lastReceipts.set(draftOwner, receipt);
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
    revisionForDraft: (draftOwner: string) =>
      sessionRef.current?.draftRevisions.get(draftOwner) ??
      sessionRef.current?.revision ??
      null,
    isDraftConflicted: (draftOwner: string) =>
      sessionRef.current?.conflictedDrafts.has(draftOwner) ?? false,
    isDraftSaving: (draftOwner: string) =>
      sessionRef.current?.savingDrafts.has(draftOwner) ?? false,
    lastReceipt: (draftOwner: string) =>
      sessionRef.current?.lastReceipts.get(draftOwner),
    begin,
    commit,
    retire,
    rebaseDraftToRead,
    endDraft,
  };
}

export type TaskDetailEditingSession = ReturnType<typeof useTaskDetailEditingSession>;
