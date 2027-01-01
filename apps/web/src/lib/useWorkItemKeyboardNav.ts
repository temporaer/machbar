import { useContext, useEffect } from "react";
import { useInteractionScope } from "./interactionScope";
import { IntakeSourceSuspended } from "./intakeSource";
import { useWorkItemCommands } from "./useWorkItemCommands";
import { shouldSuppressGlobalShortcuts } from "./keyboardShortcuts";
import type { StructuralMoveDirection } from "./interactionScope";
import type { WorkItemCommand } from "./commands";

/**
 * Every `TaskRow` currently rendered by this scope's outline(s), in
 * visible DOM order. Read live at each keypress rather than kept as
 * reactive state: closed disclosure sections remain mounted for native
 * disclosure behavior, and refresh failures disable stale views, so
 * explicitly exclude rows inside either. This spans however many
 * `TaskOutline` sections a page renders (e.g. Today's up to five) without a
 * manual cross-outline registry.
 */
function visibleWorkItemIds(): number[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-workitem-id]"))
    .filter((element) => !element.closest("details:not([open])") && !element.closest("[inert], fieldset:disabled"))
    .map((element) => Number(element.dataset.workitemId))
    .filter((id) => Number.isFinite(id));
}

function focusRow(workItemId: number) {
  const row = document.querySelector<HTMLElement>(`[data-workitem-id="${workItemId}"]`);
  row?.querySelector<HTMLElement>(".task-row-main, .story-row-main, .week-card-main")?.focus();
}

function workItemRole(workItemId: number): "task" | "story" | null {
  const row = document.querySelector<HTMLElement>(`[data-workitem-id="${workItemId}"]`);
  const role = row?.dataset.workitemRole;
  return role === "task" || role === "story" ? role : null;
}

function activeTaskRow(workItemId: number): boolean {
  const row = document.querySelector<HTMLElement>(`[data-workitem-id="${workItemId}"]`);
  return Boolean(row?.querySelector(".task-row-main"));
}

const ALT_DIRECTIONS: Record<string, StructuralMoveDirection> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "outdent",
  ArrowRight: "indent",
};

const TASK_COMMAND_KEYS: Record<string, (taskId: number) => WorkItemCommand> = {
  s: (taskId) => ({ type: "task.plan", taskId }),
  w: (taskId) => ({ type: "task.waitingLifecycle", taskId }),
  a: (taskId) => ({ type: "task.assignOwner", taskId }),
  m: (taskId) => ({ type: "task.open", taskId }),
};

/**
 * `j/k/h/l/Alt+arrows` for the WorkItem rows visible in this page's
 * interaction scope. Mounted once per page alongside that page's
 * `InteractionScopeProvider` (Today/Inbox/All/ProjectDetail/Waiting).
 * `Enter` is deliberately not handled here: `j/k` move DOM focus onto the
 * row's own primary button (`.task-row-main`, already wired to dispatch
 * `task.open` on click), so native browser Enter-activates-focused-button
 * behavior opens it without a second, redundant implementation.
 *
 * Task rows, story rows, and week cards all participate by exposing
 * `data-workitem-id` plus role metadata and a focusable main control.
 */
export function useWorkItemKeyboardNav() {
  const scope = useInteractionScope();
  const dispatch = useWorkItemCommands();
  const suspended = useContext(IntakeSourceSuspended);

  useEffect(() => {
    if (suspended) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey) return;
      if (shouldSuppressGlobalShortcuts(event.target)) return;

      const ids = visibleWorkItemIds();
      const activeId = scope.activeId !== null && ids.includes(scope.activeId) ? scope.activeId : null;
      if (event.altKey) {
        const direction = ALT_DIRECTIONS[event.key];
        if (!direction || activeId === null || !scope.moveBy) return;
        const focusedRow = document.activeElement?.closest<HTMLElement>("[data-workitem-id]");
        if (focusedRow && (focusedRow.dataset.workitemId !== String(activeId) || focusedRow.closest("details:not([open])"))) return;
        const matchingRows = focusedRow ? [focusedRow] :
          Array.from(document.querySelectorAll<HTMLElement>("[data-workitem-id]"))
            .filter((element) => element.dataset.workitemId === String(activeId) && !element.closest("details:not([open])"));
        const row = matchingRows.length === 1 ? matchingRows[0] : null;
        if (!row) return;
        if (scope.moveBy(activeId, direction, row)) event.preventDefault();
        return;
      }

      switch (event.key) {
        case "j":
        case "k": {
          if (ids.length === 0) return;
          event.preventDefault();
          const currentIndex = activeId === null ? -1 : ids.indexOf(activeId);
          let nextIndex: number;
          if (event.key === "j") {
            nextIndex = currentIndex === -1 ? 0 : Math.min(currentIndex + 1, ids.length - 1);
          } else {
            nextIndex = currentIndex === -1 ? ids.length - 1 : Math.max(currentIndex - 1, 0);
          }
          const nextId = ids[nextIndex];
          if (nextId === undefined) return;
          scope.setActive(nextId, workItemRole(nextId));
          focusRow(nextId);
          return;
        }
        case "h":
          if (activeId === null) return;
          event.preventDefault();
          dispatch({ type: "outline.collapse", workItemId: activeId });
          return;
        case "l":
          if (activeId === null) return;
          event.preventDefault();
          dispatch({ type: "outline.expand", workItemId: activeId });
          return;
        case "c":
          if (!scope.captureOpen) return;
          event.preventDefault();
          dispatch({ type: "capture.open" });
          return;
        case "?":
          if (!scope.helpOpen) return;
          event.preventDefault();
          scope.helpOpen();
          return;
        default:
          if (activeId !== null) {
            const commandFactory = TASK_COMMAND_KEYS[event.key];
            if (commandFactory && activeTaskRow(activeId)) {
              event.preventDefault();
              dispatch(commandFactory(activeId));
            }
          }
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [scope, dispatch, suspended]);
}
