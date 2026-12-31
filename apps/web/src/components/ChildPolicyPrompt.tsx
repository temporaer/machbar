import { useLayoutEffect } from "react";
import type { Task } from "@machbar/shared";
import { useStrings } from "../lib/strings";
import { BottomSheet } from "./BottomSheet";
import { useTaskActions, type ChildPolicy, type PendingAction } from "../lib/useTaskActions";

export function ChildPolicyHost({ currentTask, onChoose }: {
  currentTask: (id: number) => Task | undefined;
  onChoose?: (policy: ChildPolicy) => unknown;
}) {
  const actions = useTaskActions();
  const { pendingTask, pendingAction, reconcileDecisions } = actions;
  // Check held requests too: returning to the original tree must not revive them.
  useLayoutEffect(() => reconcileDecisions(currentTask), [currentTask, reconcileDecisions]);
  if (!pendingTask || !pendingAction) return null;
  const error = actions.errors[pendingTask.id];
  return <ChildPolicyPrompt
    taskTitle={pendingTask.title}
    action={pendingAction}
    busy={actions.pendingIds.has(pendingTask.id)}
    {...(error ? { error } : {})}
    onChoose={onChoose ?? actions.resolvePolicy}
    onClose={actions.cancelPrompt}
  />;
}

/**
 * Shown whenever a task with open descendants is marked done/cancelled.
 * The parent's fate must not silently decide the children's fate, so we
 * always ask explicitly which of the three documented policies to apply.
 */
export function ChildPolicyPrompt({
  taskTitle,
  action,
  busy = false,
  error,
  onChoose,
  onClose,
}: {
  taskTitle: string;
  action: PendingAction;
  busy?: boolean;
  error?: string;
  onChoose: (policy: ChildPolicy) => unknown;
  onClose: () => void;
}) {
  const strings = useStrings();
  const primaryLabel = action === "complete" ? strings.onlyThisTask : strings.onlyThisTaskCancel;
  return (
    <BottomSheet
      title={strings.taskHasOpenChildren}
      onClose={() => { if (!busy) onClose(); }}
      labelledBy="child-policy-title"
      closeDisabled={busy}
    >
      <p className="text-muted">{taskTitle}</p>
      <p>{strings.openChildrenPrompt}</p>
      {error ? <p role="alert" className="capture-error">{error}</p> : null}
      <div className="stack">
        <button type="button" className="btn btn-block btn-primary" disabled={busy} onClick={() => void Promise.resolve(onChoose("leave_open")).catch(() => undefined)}>
          {primaryLabel}
          <span className="text-muted"> – {strings.leaveChildrenOpen}</span>
        </button>
        <button type="button" className="btn btn-block" disabled={busy} onClick={() => void Promise.resolve(onChoose("complete_children")).catch(() => undefined)}>
          {strings.completeChildren}
        </button>
        <button type="button" className="btn btn-block btn-danger" disabled={busy} onClick={() => void Promise.resolve(onChoose("cancel_children")).catch(() => undefined)}>
          {strings.cancelChildren}
        </button>
        <button type="button" className="btn btn-ghost btn-block" disabled={busy} onClick={onClose}>
          {strings.cancel}
        </button>
      </div>
    </BottomSheet>
  );
}
