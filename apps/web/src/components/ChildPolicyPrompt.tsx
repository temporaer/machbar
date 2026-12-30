import { useStrings } from "../lib/strings";
import { BottomSheet } from "./BottomSheet";
import type { ChildPolicy, PendingAction } from "../lib/useTaskActions";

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
