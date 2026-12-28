import { useState } from "react";
import type { Task } from "@machbar/shared";
import { useStrings } from "../lib/strings";
import { useTaskActions } from "../lib/useTaskActions";
import { localizedErrorMessage } from "../lib/errorMessage";
import { BottomSheet } from "./BottomSheet";
import { PriorityChoiceGroup } from "./PriorityChoiceGroup";

/** Focused `task.priority` editor — the canonical destination regardless of rail/keyboard/detail invocation. */
export function TaskPrioritySheet({ task, onClose, onFailure }: { task: Task; onClose: () => void; onFailure?: (cause: unknown) => void }) {
  const strings = useStrings();
  const taskActions = useTaskActions();
  const [saveError, setSaveError] = useState<string | null>(null);
  const saving = taskActions.isPending(task.id);

  const choose = async (priority: number | null) => {
    setSaveError(null);
    try {
      await taskActions.update(task, { priority }, true);
      onClose();
    } catch (cause) {
      onFailure?.(cause);
      setSaveError(localizedErrorMessage(cause, strings));
    }
  };

  return (
    <BottomSheet
      title={`${strings.priority}: ${task.title}`}
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <div className="stack">
        <PriorityChoiceGroup value={task.priority} disabled={saving} onChange={choose} />
        {saveError ? (
          <div className="task-row-error" role="alert">
            {saveError}
          </div>
        ) : null}
        <button type="button" className="btn" disabled={saving} onClick={onClose}>
          {strings.cancel}
        </button>
      </div>
    </BottomSheet>
  );
}
