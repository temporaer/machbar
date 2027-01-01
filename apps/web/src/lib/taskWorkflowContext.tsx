import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useBeforeUnload, useBlocker } from "react-router-dom";
import type { TaskDetailHandoff } from "./taskDetailContext";
import type { TaskPlanningTarget } from "./commands";
import {
  useCompletionFeedbackOwner,
  useTaskCommandEligibility,
  type CompletionFeedbackOwner,
  type TaskCommandEligibility,
} from "./useTaskActions";

export type TaskWorkflowKind =
  | "plan"
  | "availability"
  | "deferClarification"
  | "structure"
  | "waitingLifecycle"
  | "split"
  | "refinement"
  | "assignOwner"
  | "changeProject"
  | "priority"
  | "tags"
  | "contexts"
  | "convertToProject"
  | "completeWithCriteria";

export interface TaskWorkflowState {
  kind: TaskWorkflowKind;
  taskId: number;
  planningTarget?: TaskPlanningTarget;
  originDetail?: TaskDetailHandoff | null;
  completionFeedbackOwner?: CompletionFeedbackOwner;
  commandEligibility?: TaskCommandEligibility;
  conversionRevision?: number;
}

interface TaskWorkflowOrigin {
  completionFeedbackOwner?: CompletionFeedbackOwner;
  commandEligibility?: TaskCommandEligibility;
}

type NavigationOwner = "detail" | "planning";
type NavigationGuard = {
  blocked: boolean;
  requestExit: (proceed: (revision?: number) => void, cancel: () => void, preserveText?: boolean, conversionTaskId?: number) => void;
};
type NavigationGuards = Partial<Record<NavigationOwner, NavigationGuard>>;

function TaskNavigationBlocker({ guards }: { guards: NavigationGuards }) {
  const blocked = Boolean(guards.detail?.blocked || guards.planning?.blocked);
  const blocker = useBlocker(blocked);
  const attempt = useRef<{ guards: NavigationGuards; cancel: () => void } | null>(null);
  useBeforeUnload(event => { if (blocked) event.preventDefault(); });
  useLayoutEffect(() => () => attempt.current?.cancel(), []);
  useEffect(() => {
    if (blocker.state !== "blocked") {
      attempt.current = null;
      return;
    }
    if (attempt.current) {
      if (attempt.current.guards.detail?.requestExit !== guards.detail?.requestExit ||
        attempt.current.guards.planning?.requestExit !== guards.planning?.requestExit) {
        attempt.current.cancel();
      }
      return;
    }
    let active = true;
    const current = {
      guards,
      cancel: () => {
        if (attempt.current !== current || !active) return;
        active = false;
        blocker.reset();
      },
    };
    attempt.current = current;
    const proceed = () => {
      if (attempt.current !== current || !active) return;
      active = false;
      blocker.proceed();
    };
    const exitDetail = () => {
      if (attempt.current !== current || !active) return;
      if (guards.detail?.blocked) guards.detail.requestExit(proceed, current.cancel);
      else proceed();
    };
    if (guards.planning?.blocked) guards.planning.requestExit(exitDetail, current.cancel);
    else exitDetail();
  }, [blocker, guards]);
  return null;
}

type WorkflowState = {
  current: TaskWorkflowState | null;
  currentOpeningId: number | null;
  detail: TaskDetailHandoff | null;
  detailOpeningId: number | null;
  detailMode: "normal" | "prerequisite" | null;
  nextOpeningId: number;
};

type WorkflowEvent =
  | { type: "OPEN"; workflow: TaskWorkflowState }
  | { type: "DETAIL_OPEN"; handoff: TaskDetailHandoff; mode: "normal" | "prerequisite" }
  | { type: "DETAIL_ADVANCE_QUEUE" }
  | { type: "DETAIL_CLEAR_FOCUS" }
  | { type: "DETAIL_CLOSE" }
  | { type: "PROJECT_NAVIGATE" }
  | { type: "CLOSE" }
  | { type: "CLOSE_DETAIL" };

const initialState: WorkflowState = {
  current: null,
  currentOpeningId: null,
  detail: null,
  detailOpeningId: null,
  detailMode: null,
  nextOpeningId: 1,
};

function workflowReducer(state: WorkflowState, event: WorkflowEvent): WorkflowState {
  switch (event.type) {
    case "OPEN": {
      const openingId = state.nextOpeningId;
      return {
        ...state,
        current: event.workflow,
        currentOpeningId: openingId,
        nextOpeningId: openingId + 1,
      };
    }
    case "DETAIL_OPEN": {
      const openingId = state.nextOpeningId;
      return {
        ...state,
        detail: { ...event.handoff, openingId },
        detailOpeningId: openingId,
        detailMode: event.mode,
        nextOpeningId: openingId + 1,
      };
    }
    case "DETAIL_ADVANCE_QUEUE": {
      if (!state.detail) return state;
      const [next, ...rest] = state.detail.queueTaskIds;
      return {
        ...state,
        detail: next === undefined
          ? null
          : { ...state.detail, taskId: next, queueTaskIds: rest, focusField: null },
        detailOpeningId: next === undefined ? null : state.detailOpeningId,
        detailMode: next === undefined ? null : state.detailMode,
      };
    }
    case "DETAIL_CLEAR_FOCUS":
      return state.detail
        ? { ...state, detail: { ...state.detail, focusField: null } }
        : state;
    case "DETAIL_CLOSE":
    case "CLOSE_DETAIL":
      return { ...state, detail: null, detailOpeningId: null, detailMode: null };
    case "PROJECT_NAVIGATE":
      return {
        ...state,
        current: null,
        currentOpeningId: null,
        detail: null,
        detailOpeningId: null,
        detailMode: null,
      };
    case "CLOSE": {
      const restored = state.current?.originDetail ?? null;
      return {
        ...state,
        current: null,
        currentOpeningId: null,
        detail: restored,
        detailOpeningId: restored?.openingId ?? null,
        detailMode: restored ? "normal" : null,
      };
    }
  }
}

interface TaskWorkflowContextValue {
  current: TaskWorkflowState | null;
  currentOpeningId: number | null;
  open: (
    kind: TaskWorkflowKind,
    taskId: number,
    planningTarget?: TaskPlanningTarget,
    originDetail?: TaskDetailHandoff | null,
    origin?: TaskWorkflowOrigin,
  ) => void;
  close: () => void;
  closeDetail: () => void;
  detail: TaskDetailHandoff | null;
  detailOpeningId: number | null;
  detailMode: "normal" | "prerequisite" | null;
  openDetail: (handoff: TaskDetailHandoff) => void;
  inspectDetail: (handoff: TaskDetailHandoff) => void;
  advanceDetailQueue: () => void;
  closeDetailDirectly: () => void;
  clearDetailFocus: () => void;
  getDetailHandoff: () => TaskDetailHandoff | null;
  detailVisible: boolean;
  navigateProject: () => void;
  historyChanged: () => void;
  requestDetailExit: (continuation: () => void) => void;
  registerNavigationGuard: (owner: NavigationOwner, guard: NavigationGuard) => () => void;
}

type TaskWorkflowActions = Omit<TaskWorkflowContextValue, "open"> & {
  open: (
    kind: TaskWorkflowKind,
    taskId: number,
    planningTarget?: TaskPlanningTarget,
    originDetail?: TaskDetailHandoff | null,
  ) => void;
};

const TaskWorkflowContext = createContext<TaskWorkflowContextValue | null>(null);

export function TaskWorkflowProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(workflowReducer, initialState);
  const navigationGuards = useRef<NavigationGuards>({});
  const [, updateGuards] = useState(0);
  const registerNavigationGuard = useCallback((owner: NavigationOwner, guard: NavigationGuard) => {
    navigationGuards.current = { ...navigationGuards.current, [owner]: guard };
    updateGuards(version => version + 1);
    return () => {
      if (navigationGuards.current[owner] !== guard) return;
      const { [owner]: _, ...remaining } = navigationGuards.current;
      navigationGuards.current = remaining;
      updateGuards(version => version + 1);
    };
  }, []);
  const requestDetailExit = useCallback((continuation: (revision?: number) => void, preserveText = false, conversionTaskId?: number) => {
    const guard = navigationGuards.current.detail;
    if (guard) guard.requestExit(continuation, () => {}, preserveText, conversionTaskId);
    else continuation();
  }, []);
  const detailVisible = state.detail !== null;
  const value = useMemo<TaskWorkflowContextValue>(
    () => ({
      current: state.current,
      currentOpeningId: state.currentOpeningId,
      detail: state.detail,
      detailOpeningId: state.detailOpeningId,
      detailMode: state.detailMode,
      detailVisible,
      open: (kind, taskId, planningTarget, originDetail, origin) => requestDetailExit((revision) => dispatch({
        type: "OPEN",
        workflow: {
          kind,
          taskId,
          ...(revision !== undefined ? { conversionRevision: revision } : {}),
          ...(planningTarget ? { planningTarget } : {}),
          ...(originDetail !== undefined ? { originDetail } : {}),
          ...(origin?.completionFeedbackOwner
            ? { completionFeedbackOwner: origin.completionFeedbackOwner }
            : {}),
          ...(origin?.commandEligibility
            ? { commandEligibility: origin.commandEligibility }
            : {}),
        },
      }), state.detail?.taskId === taskId && originDetail?.openingId === state.detailOpeningId &&
        ["plan", "availability", "waitingLifecycle", "priority", "tags", "contexts"].includes(kind),
        kind === "convertToProject" && state.detail?.taskId === taskId &&
          originDetail?.openingId === state.detailOpeningId ? taskId : undefined),
      close: () => dispatch({ type: "CLOSE" }),
      closeDetail: () => requestDetailExit(() => dispatch({ type: "CLOSE_DETAIL" })),
      openDetail: (handoff) => requestDetailExit(() => dispatch({ type: "DETAIL_OPEN", handoff, mode: "normal" })),
      inspectDetail: (handoff) => requestDetailExit(() => dispatch({ type: "DETAIL_OPEN", handoff, mode: "prerequisite" })),
      advanceDetailQueue: () => requestDetailExit(() => dispatch({ type: "DETAIL_ADVANCE_QUEUE" })),
      closeDetailDirectly: () => requestDetailExit(() => dispatch({ type: "DETAIL_CLOSE" })),
      clearDetailFocus: () => dispatch({ type: "DETAIL_CLEAR_FOCUS" }),
      getDetailHandoff: () => state.detail,
      navigateProject: () => requestDetailExit(() => dispatch({ type: "PROJECT_NAVIGATE" })),
      historyChanged: () => dispatch({ type: "PROJECT_NAVIGATE" }),
      requestDetailExit,
      registerNavigationGuard,
    }),
    [detailVisible, state, requestDetailExit, registerNavigationGuard],
  );
  return <TaskWorkflowContext.Provider value={value}>
    {children}
    {navigationGuards.current.detail || navigationGuards.current.planning
      ? <TaskNavigationBlocker guards={navigationGuards.current} />
      : null}
  </TaskWorkflowContext.Provider>;
}

export function useTaskWorkflowNavigationGuard(
  owner: NavigationOwner,
  blocked: boolean,
  requestExit: NavigationGuard["requestExit"],
  enabled = true,
  opening?: string,
) {
  const { registerNavigationGuard } = useTaskWorkflow();
  const latest = useRef(requestExit);
  useLayoutEffect(() => { latest.current = requestExit; });
  const request = useCallback<NavigationGuard["requestExit"]>((proceed, cancel, preserveText, conversionTaskId) => latest.current(proceed, cancel, preserveText, conversionTaskId), [opening]);
  useLayoutEffect(() => enabled ? registerNavigationGuard(owner, { blocked, requestExit: request }) : undefined,
    [registerNavigationGuard, owner, blocked, request, enabled]);
}

export function useTaskWorkflow(): TaskWorkflowActions {
  const ctx = useContext(TaskWorkflowContext);
  if (!ctx) throw new Error("useTaskWorkflow must be used within a TaskWorkflowProvider");
  const completionFeedbackOwner = useCompletionFeedbackOwner();
  const commandEligibility = useTaskCommandEligibility();
  return useMemo<TaskWorkflowActions>(() => ({
    ...ctx,
    open: (
      kind: TaskWorkflowKind,
      taskId: number,
      planningTarget?: TaskPlanningTarget,
      originDetail?: TaskDetailHandoff | null,
    ) => {
      const origin = commandEligibility || completionFeedbackOwner
        ? {
            ...(completionFeedbackOwner ? { completionFeedbackOwner } : {}),
            ...(commandEligibility ? { commandEligibility } : {}),
          }
        : {
            ...(originDetail?.completionFeedbackOwner
              ? { completionFeedbackOwner: originDetail.completionFeedbackOwner }
              : {}),
            ...(originDetail?.commandEligibility
              ? { commandEligibility: originDetail.commandEligibility }
              : {}),
          };
      ctx.open(kind, taskId, planningTarget, originDetail, origin);
    },
  }), [commandEligibility, completionFeedbackOwner, ctx]);
}

export function useOptionalTaskWorkflow(): TaskWorkflowContextValue | null {
  return useContext(TaskWorkflowContext);
}
