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
  conflicted: boolean;
  saving: boolean;
};

export type TaskDetailEditReceipt = Readonly<{
  sessionId: symbol;
  taskId: number;
  openingId: number;
  expectedRevision: number;
  revision: number;
}>;

export type TaskDetailEditCommit<T> =
  | { kind: "committed"; value: T; receipt: TaskDetailEditReceipt }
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
  const [, setVersion] = useState(0);
  const update = useCallback(() => setVersion((version) => version + 1), []);
  const identity = taskId === null ? null : { taskId, openingId, memberId };
  let session = sessionRef.current;
  if (!identity || (session && !sameIdentity(session, identity))) {
    if (session) session.retired = true;
    sessionRef.current = null;
    session = null;
  }
  if (identity && session === null && readRevision !== null) {
    session = { ...identity, id: Symbol("task-detail-edit-session"), revision: readRevision,
      retired: false, conflicted: false, saving: false };
    sessionRef.current = session;
  }
  if (identity && session && readRevision === null) {
    session.retired = true;
  }

  const begin = useCallback((): { sessionId: symbol; revision: number } | null => {
    if (taskId === null || readRevision === null) return null;
    const current = sessionRef.current;
    if (current && !current.retired) {
      return { sessionId: current.id, revision: current.revision };
    }
    const next: Session = { taskId, openingId, memberId, id: Symbol("task-detail-edit-session"),
      revision: readRevision, retired: false, conflicted: false, saving: false };
    sessionRef.current = next;
    update();
    return { sessionId: next.id, revision: next.revision };
  }, [taskId, openingId, memberId, readRevision, update]);
  const rebaseToRead = useCallback((): boolean => {
    const current = sessionRef.current;
    if (!current || current.retired || readRevision === null || current.saving ||
      readRevision <= current.revision) return false;
    current.revision = readRevision;
    current.conflicted = false;
    update();
    return true;
  }, [readRevision]);
  const commit = useCallback(async <T extends { id: number; revision: number }>(
    write: (expectedRevision: number) => Promise<T | undefined>,
  ): Promise<TaskDetailEditCommit<T>> => {
    const current = sessionRef.current;
    if (!current || current.retired) return { kind: "retired" };
    if (current.saving || current.conflicted) return { kind: "unconfirmed" };
    const expectedRevision = current.revision;
    current.saving = true;
    update();
    try {
      const value = await write(expectedRevision);
      if (sessionRef.current !== current || current.retired) return { kind: "retired" };
      if (!value || value.id !== current.taskId || value.revision <= expectedRevision ||
        current.revision !== expectedRevision) return { kind: "unconfirmed" };
      current.revision = value.revision;
      current.conflicted = false;
      return {
        kind: "committed",
        value,
        receipt: Object.freeze({
          sessionId: current.id,
          taskId: current.taskId,
          openingId: current.openingId,
          expectedRevision,
          revision: value.revision,
        }),
      };
    } catch (cause) {
      if (sessionRef.current !== current || current.retired) return { kind: "retired" };
      if (isReadAccessError(cause)) {
        current.retired = true;
      } else if (isStaleWriteConflict(cause)) {
        current.conflicted = true;
      }
      throw cause;
    } finally {
      if (sessionRef.current === current) {
        current.saving = false;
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
    get conflicted() { return sessionRef.current?.conflicted ?? false; },
    begin,
    commit,
    rebaseToRead,
  };
}

export type TaskDetailEditingSession = ReturnType<typeof useTaskDetailEditingSession>;
