import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { isReadAccessError, isStaleWriteConflict } from "./errorMessage";

type SessionIdentity = {
  taskId: number;
  openingId: number;
  memberId: number | null;
};

type TextField = "title" | "notes";
type OneShot = "checklist" | "attachment";
type Operation = TextField | OneShot;
type Draft = { revision: number; baseline?: string | undefined; conflict?: symbol };
type ConflictRead = Record<TextField, symbol | undefined>;

type Session = SessionIdentity & {
  id: symbol;
  revision: number;
  retired: boolean;
  drafts: Partial<Record<TextField, Draft>>;
  savingDrafts: Set<TextField>;
  lastReceipts: Partial<Record<TextField, TaskDetailEditReceipt>>;
};

export type TaskDetailEditReceipt = Readonly<{
  sessionId: symbol;
  taskId: number;
  openingId: number;
  expectedRevision: number;
  revision: number;
}>;

type TaskDetailEditCommit<T> =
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
      savingDrafts: new Set(), lastReceipts: {} };
    sessionRef.current = session;
  }
  // Open drafts keep their own revisions. Only new operations start from the
  // latest read or a confirmed write whose refresh hasn't arrived yet.
  if (session && !session.retired && readRevision !== null) {
    session.revision = Math.max(session.revision, readRevision);
  }

  const begin = useCallback((field?: Operation, baseline?: string) => {
    const current = sessionRef.current;
    if (!current || current.retired || readRevision === null) return null;
    if (field !== "title" && field !== "notes") return { sessionId: current.id, revision: current.revision };
    const draft = current.drafts[field] ??= { revision: current.revision, baseline };
    return { sessionId: current.id, revision: draft.revision };
  }, [readRevision]);
  const endDraft = useCallback((draftOwner: Operation): void => {
    const current = sessionRef.current;
    if (draftOwner !== "title" && draftOwner !== "notes") return;
    if (!current || current.retired || !current.drafts[draftOwner]) return;
    delete current.drafts[draftOwner];
    current.savingDrafts.delete(draftOwner);
    update();
  }, [update]);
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
    update();
    return true;
  }, [readRevision, update]);
  const conflictState = (field: TextField, read: ConflictRead | undefined,
    revision: number | undefined, value: string | undefined) => {
    const draft = sessionRef.current?.drafts[field];
    if (!draft?.conflict) return null;
    if (read?.[field] !== draft.conflict || revision === undefined || revision <= draft.revision) return "unavailable";
    return value === draft.baseline ? "compatible" : "changed";
  };
  const commit = useCallback(async <T extends { id: number; revision: number; title: string; notes: string }>(
    operation: Operation,
    write: (expectedRevision: number) => Promise<T | undefined>,
    isUnchanged?: (value: T) => boolean,
  ): Promise<TaskDetailEditCommit<T>> => {
    const current = sessionRef.current;
    if (!current || current.retired) return { kind: "retired" };
    const textField = operation === "title" || operation === "notes" ? operation : null;
    if (textField && (current.savingDrafts.has(textField) || current.drafts[textField]?.conflict)) return { kind: "unconfirmed" };
    const expectedRevision = (textField ? current.drafts[textField]?.revision : undefined) ?? current.revision;
    if (textField) {
      current.savingDrafts.add(textField);
      current.drafts[textField] = { ...current.drafts[textField], revision: expectedRevision };
    }
    update();
    try {
      const value = await write(expectedRevision);
      if (sessionRef.current !== current || current.retired) return { kind: "retired" };
      if (!value || value.id !== current.taskId || !Number.isSafeInteger(value.revision) ||
        value.revision < expectedRevision ||
        (value.revision === expectedRevision && !isUnchanged?.(value))) return { kind: "unconfirmed" };
      if (value.revision >= current.revision) current.revision = value.revision;
      for (const field of ["title", "notes"] as const) {
        const sibling = current.drafts[field];
        if (value.revision <= expectedRevision + 1 &&
          field !== operation && (textField !== null || field === "title") &&
          sibling?.revision === expectedRevision &&
          !sibling.conflict &&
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
      if (textField) current.lastReceipts[textField] = receipt;
      return {
        kind: value.revision === expectedRevision ? "unchanged" : "committed",
        value,
        receipt,
      };
    } catch (cause) {
      if (sessionRef.current !== current || current.retired) return { kind: "retired" };
      if (isReadAccessError(cause)) {
        current.retired = true;
      } else if (textField && isStaleWriteConflict(cause)) {
        const draft = current.drafts[textField];
        if (draft) draft.conflict = Symbol("text-conflict");
      }
      throw cause;
    } finally {
      if (sessionRef.current === current) {
        if (textField) current.savingDrafts.delete(textField);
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
    lastReceipt: (draftOwner: TextField) => sessionRef.current?.lastReceipts[draftOwner],
    revisionForDraft: (draftOwner: TextField) =>
      sessionRef.current?.drafts[draftOwner]?.revision ??
      sessionRef.current?.revision ??
      null,
    conflictRead: () => ({
      title: sessionRef.current?.drafts.title?.conflict,
      notes: sessionRef.current?.drafts.notes?.conflict,
    }),
    conflictState,
    refreshCleanDraft: (field: TextField, value: string, baseline: string) => {
      const draft = sessionRef.current?.drafts[field];
      if (!draft || draft.conflict || draft.baseline !== value) return false;
      return rebaseDraftToRead(field, baseline);
    },
    begin,
    commit,
    retire,
    recoverDraft: (field: TextField, read: ConflictRead | undefined,
      revision: number | undefined, value: string | undefined) =>
      conflictState(field, read, revision, value) === "compatible" && rebaseDraftToRead(field),
    endDraft,
  };
}
