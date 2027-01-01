import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Task, TaskStatus } from "@machbar/shared";
import { api, type ExternalWaitFollowUpInput, type ExternalWaitInput, type UpdateTaskInput } from "./api";
import { toIsoCalendarDate } from "./naturalDate";
import { hasOpenDescendants, sameDecisionTree } from "./taskHelpers";
import { ownerAssignmentPatch, updateTask } from "./taskMutations";
import { useItemMutations, type ItemMutationRefreshOptions } from "./useItemMutations";
import { useStrings } from "./strings";
import { isReadAccessError, isStaleWriteConflict } from "./errorMessage";
import type { Query } from "@tanstack/react-query";
export { ownerAssignmentPatch, setOwnerInheritance } from "./taskMutations";

export type CompletionFeedbackOwner = symbol;
export type TaskFeedbackAction = "complete" | "cancel" | "reopen" | "captured" | "actionable" | "someday";
export type ChildPolicy = "leave_open" | "complete_children" | "cancel_children";
export type PendingAction = "complete" | "cancel";
export interface TaskCommandEligibility {
  id: symbol;
  active: boolean;
  feedbackActive?: boolean;
}
interface DecisionAttempt {
  task: Task;
  action: PendingAction;
  criteriaToCheck: number[] | undefined;
  inlineCompletion: boolean;
  commandEligibility: TaskCommandEligibility | undefined;
  completionFeedbackOwner: CompletionFeedbackOwner | undefined;
  decisionOwner: symbol | null;
  published: boolean;
  inFlight: boolean;
  superseded: boolean;
  feedbackRetired: boolean;
}
type WithoutExpectedRevision<T> = T extends unknown ? Omit<T, "expectedRevision"> : never;

function isDescendantsPolicyRequired(error: unknown, taskId: number, transition: PendingAction): boolean {
  if (!(error instanceof Error)) return false;
  const apiError = error as Error & {
    status?: unknown;
    code?: unknown;
    details?: Record<string, unknown> | undefined;
  };
  return apiError.status === 409 &&
    apiError.code === "descendants_policy_required" &&
    apiError.details?.taskId === taskId &&
    apiError.details?.transition === transition;
}

const CompletionFeedbackOwnerContext = createContext<CompletionFeedbackOwner | null>(null);
const TaskCommandEligibilityContext = createContext<TaskCommandEligibility | null>(null);
const ChildPolicyOwnerContext = createContext<symbol | null>(null);

export function ChildPolicyOwnerProvider({ owner, children }: { owner: symbol; children: ReactNode }) {
  const { retireOwnedDecision } = useTaskActions();
  useLayoutEffect(() => () => retireOwnedDecision(owner), [owner, retireOwnedDecision]);
  return <ChildPolicyOwnerContext.Provider value={owner}>{children}</ChildPolicyOwnerContext.Provider>;
}

export function useChildPolicyOwner() {
  return useContext(ChildPolicyOwnerContext);
}

export function useCompletionFeedbackOwner() {
  return useContext(CompletionFeedbackOwnerContext);
}

export function CompletionFeedbackOwnerProvider({
  owner,
  children,
}: {
  owner: CompletionFeedbackOwner | null;
  children: ReactNode;
}) {
  return (
    <CompletionFeedbackOwnerContext.Provider value={owner}>
      {children}
    </CompletionFeedbackOwnerContext.Provider>
  );
}

export function TaskCommandEligibilityProvider({
  scope,
  children,
}: {
  scope: TaskCommandEligibility | null;
  children: ReactNode;
}) {
  return (
    <TaskCommandEligibilityContext.Provider value={scope}>
      {children}
    </TaskCommandEligibilityContext.Provider>
  );
}

export function useTaskCommandEligibility() {
  return useContext(TaskCommandEligibilityContext);
}

interface CompletionFeedback {
  pendingMessage: string | ((action: TaskFeedbackAction) => string);
  refreshOptions?: (completion: CompletionCommit) => ItemMutationRefreshOptions | undefined;
  onCommitted: (completion: CompletionCommit) => void;
}
interface CompletionCommit {
  taskId: number;
  title: string;
  recurring: boolean;
  action: TaskFeedbackAction;
  inlineCompletion?: boolean;
  sourceQuery?: Query;
}

function useTaskActionsState() {
  const strings = useStrings();
  const [decisions, setDecisions] = useState<DecisionAttempt[]>([]);
  const attempts = useRef(new Set<DecisionAttempt>());
  const { run, ...feedback } = useItemMutations();
  const completionFeedback = useRef(new Map<CompletionFeedbackOwner, CompletionFeedback>());
  const registerCompletionFeedback = useCallback((owner: CompletionFeedbackOwner, observer: CompletionFeedback) => {
    const registration = { ...observer };
    completionFeedback.current.set(owner, registration);
    return () => {
      if (completionFeedback.current.get(owner) === registration) completionFeedback.current.delete(owner);
    };
  }, []);
  const runTransition = useCallback((task: Pick<Task, "id">, mutate: () => Promise<Task>, throwOnError = false) =>
    run({ id: task.id, mutate, throwOnError }), [run]);
  const retireAttempt = useCallback((attempt: DecisionAttempt, preserveFeedback = false) => {
    if (preserveFeedback && attempt.inFlight) {
      attempt.superseded = true;
      if (attempt.published) setDecisions(current => current.filter(item => item !== attempt));
      return;
    }
    attempt.feedbackRetired = true;
    if (attempts.current.delete(attempt) && attempt.published) {
      setDecisions(current => current.filter(item => item !== attempt));
    }
  }, []);
  const publishDecision = useCallback((decision: DecisionAttempt) => {
    // Set insertion order is request order. A successful independent write
    // never supersedes a held request; only a newer decision in this host does.
    for (const older of attempts.current) {
      if (older === decision) break;
      if (older.decisionOwner === decision.decisionOwner &&
        older.commandEligibility?.id === decision.commandEligibility?.id) {
        retireAttempt(older, older.task.id !== decision.task.id);
      }
    }
    feedback.clearError(decision.task.id);
    decision.published = true;
    setDecisions(current => [...current, decision]);
  }, [feedback.clearError, retireAttempt]);
  const runLifecycle = useCallback((
    task: Task, action: TaskFeedbackAction, mutate: () => Promise<Task>,
    completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
    throwOnError = false,
    inlineCompletion = false,
    onError?: (error: unknown) => boolean,
    feedbackEligible?: () => boolean,
  ) => {
    if (commandEligibility && !commandEligibility.active) {
      if (throwOnError) throw new Error(strings.taskCommandUnavailable);
      return Promise.resolve(undefined);
    }
    const observer = completionFeedbackOwner
      ? completionFeedback.current.get(completionFeedbackOwner)
      : undefined;
    let committedRefreshOptions: ItemMutationRefreshOptions | undefined;
    return run({
      id: task.id, mutate, throwOnError,
      pendingMessage: typeof observer?.pendingMessage === "function"
        ? observer.pendingMessage(action) : observer?.pendingMessage,
      refreshOptions: () => {
        committedRefreshOptions = feedbackEligible?.() !== false && observer && completionFeedbackOwner && inlineCompletion &&
          completionFeedback.current.get(completionFeedbackOwner) === observer
          ? observer.refreshOptions?.({
          taskId: task.id, title: task.title,
          recurring: action === "complete" && task.repeatAfterDays !== null,
          action, ...(inlineCompletion ? { inlineCompletion: true } : {}),
        })
          : undefined;
        return committedRefreshOptions;
      },
      ...(onError ? { onError } : {}),
      onCommitted: () => {
        if (feedbackEligible?.() === false) return;
        if (commandEligibility && !(commandEligibility.feedbackActive ?? commandEligibility.active) &&
          !committedRefreshOptions?.deferQuery) return;
        if (observer && completionFeedbackOwner &&
          completionFeedback.current.get(completionFeedbackOwner) === observer) {
          observer.onCommitted({
            taskId: task.id, title: task.title,
            recurring: action === "complete" && task.repeatAfterDays !== null,
            action, ...(inlineCompletion ? { inlineCompletion: true } : {}),
            ...(committedRefreshOptions?.deferQuery ? { sourceQuery: committedRefreshOptions.deferQuery } : {}),
          });
        }
      },
    });
  }, [run, strings]);

  const runTerminal = useCallback(async (
    attempt: DecisionAttempt, policy?: ChildPolicy, throwOnError = false,
  ) => {
    const { task, action, completionFeedbackOwner, commandEligibility, inlineCompletion, criteriaToCheck } = attempt;
    if (attempt.inFlight || attempt.superseded || (attempt.published && !attempts.current.has(attempt))) return;
    attempts.current.add(attempt);
    attempt.inFlight = true;
    const onError = (error: unknown) => {
      if (!attempts.current.has(attempt) || commandEligibility?.active === false) return true;
      if (isDescendantsPolicyRequired(error, task.id, action)) {
        if (policy === undefined && !attempt.superseded) publishDecision(attempt);
        if (policy === undefined || attempt.superseded) return true;
      }
      if (isReadAccessError(error) || isStaleWriteConflict(error)) retireAttempt(attempt);
      return false;
    };
    try {
      const result = await runLifecycle(task, action, () => action === "cancel"
        ? api.cancelTask(task.id, policy, task.revision)
        : api.completeTask(
            task.id, policy,
            task.repeatAfterDays !== null ? toIsoCalendarDate(new Date()) : undefined,
            task.revision, ...(criteriaToCheck !== undefined ? [criteriaToCheck] : []),
          ), completionFeedbackOwner, commandEligibility, throwOnError, inlineCompletion, onError,
      () => !attempt.feedbackRetired);
      if (result !== undefined) retireAttempt(attempt);
      return result;
    } finally {
      attempt.inFlight = false;
      if (!attempt.published || attempt.superseded || commandEligibility?.active === false) retireAttempt(attempt);
    }
  }, [publishDecision, retireAttempt, runLifecycle]);
  const reopen = useCallback((
    task: Task, completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
  ) => runLifecycle(task, "reopen", () => api.reopenTask(task.id, task.revision),
    completionFeedbackOwner, commandEligibility), [runLifecycle]);
  const transitionStatus = useCallback((
    task: Task, status: TaskStatus,
    completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
  ) => runLifecycle(task, status === "done" ? "complete" : status === "cancelled" ? "cancel" : status, () =>
    api.transitionTaskStatus(task.id, status, undefined, task.revision),
  completionFeedbackOwner, commandEligibility), [runLifecycle]);
  const setStatus = useCallback((
    task: Task, status: Extract<TaskStatus, "someday" | "actionable">,
    completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
  ) => runLifecycle(task, status, () => updateTask(task, { status }),
    completionFeedbackOwner, commandEligibility), [runLifecycle]);
  const clarify = useCallback((task: Task) =>
    runTransition(task, () => api.clarifyTask(task.id, task.revision)), [runTransition]);
  const deferClarification = useCallback((task: Task, date: string, throwOnError = false) =>
    runTransition(task, () => api.deferTaskClarification(task.id, date, task.revision), throwOnError), [runTransition]);
  const makeAction = useCallback((task: Task) =>
    runTransition(task, () => api.makeTaskAction(task.id, task.revision), true), [runTransition]);
  const move = useCallback((task: Pick<Task, "id">, input: Parameters<typeof api.moveTask>[1]) =>
    runTransition(task, () => api.moveTask(task.id, input), true), [runTransition]);
  const update = useCallback((task: Pick<Task, "id" | "revision">, patch: UpdateTaskInput, throwOnError = false) =>
    runTransition(task, () => updateTask(task, patch), throwOnError), [runTransition]);
  const appendNotes = useCallback((task: Task, content: string) =>
    runTransition(task, () => api.appendTaskNotes(task.id, content), true), [runTransition]);
  const assignOwner = useCallback((
    task: Task, ownerMemberId: number | null,
    ownerInheritanceMode: Task["ownerInheritanceMode"] = ownerMemberId === null ? "none" : "explicit",
    companionPatch: Pick<UpdateTaskInput, "title"> = {},
  ) => update(task, { ...ownerAssignmentPatch(ownerMemberId, ownerInheritanceMode), ...companionPatch }, true), [update]);
  const offerResponsibility = useCallback((task: Task, recipientMemberId: number) =>
    run({ id: task.id, throwOnError: true, mutate: () => api.offerResponsibility({ entityType: "task", workItemId: task.id, recipientMemberId, expectedRevision: task.revision }) }), [run]);
  const setContexts = useCallback((
    task: Task, contextInheritanceMode: Task["contextInheritanceMode"], contextIds: number[],
    companionPatch: Pick<UpdateTaskInput, "title"> = {},
  ) => update(task, { contextInheritanceMode, contextIds, ...companionPatch }, true), [update]);
  const acknowledgeReview = useCallback((task: Task) =>
    runTransition(task, () => api.acknowledgeTaskReview(task.id, task.revision)), [runTransition]);
  const setExternalWait = useCallback((
    task: Pick<Task, "id" | "revision">, input: Omit<ExternalWaitInput, "expectedRevision">,
    options: { throwOnError?: boolean } = {},
  ) => runTransition(task, () => api.setExternalWait(task.id, { ...input, expectedRevision: task.revision }), options.throwOnError), [runTransition]);
  const resolveExternalWait = useCallback((task: Pick<Task, "id" | "revision">) =>
    runTransition(task, () => api.resolveExternalWait(task.id, task.revision)), [runTransition]);
  const followUpExternalWait = useCallback((
    task: Task, input: WithoutExpectedRevision<ExternalWaitFollowUpInput>, options: { throwOnError?: boolean } = {},
  ) => runTransition(task, () => api.followUpExternalWait(task.id, { ...input, expectedRevision: task.revision }), options.throwOnError), [runTransition]);

  const requestTerminal = useCallback((attempt: DecisionAttempt) => {
    const { task, action, commandEligibility, completionFeedbackOwner } = attempt;
    if (commandEligibility?.active === false) return;
    if (action === "complete" && (task.status === "done" || task.status === "cancelled")) {
      void reopen(task, completionFeedbackOwner, commandEligibility);
    } else if (task.status !== "cancelled") {
      if (hasOpenDescendants(task)) {
        attempts.current.add(attempt);
        publishDecision(attempt);
      } else {
        void runTerminal(attempt);
      }
    }
  }, [publishDecision, reopen, runTerminal]);
  const retireMatching = useCallback((matches: (attempt: DecisionAttempt) => boolean, preserveFeedback = false) => {
    for (const attempt of attempts.current) {
      if (matches(attempt)) retireAttempt(attempt, preserveFeedback);
    }
  }, [retireAttempt]);
  const retirePendingDecisions = useCallback((
    commandEligibility: TaskCommandEligibility,
    taskId?: number,
  ) => retireMatching(attempt => attempt.commandEligibility?.id === commandEligibility.id &&
    (taskId === undefined || attempt.task.id === taskId),
  taskId === undefined && !commandEligibility.active && commandEligibility.feedbackActive !== undefined), [retireMatching]);
  const retireOwnedDecision = useCallback((owner: symbol) =>
    retireMatching(attempt => attempt.decisionOwner === owner), [retireMatching]);

  return {
    ...feedback,
    decisions, retireAttempt, retireMatching, requestTerminal, runTerminal,
    setStatus, clarify, deferClarification, makeAction,
    update, appendNotes, assignOwner, offerResponsibility, setContexts, acknowledgeReview, setExternalWait,
    resolveExternalWait, followUpExternalWait,
    reopen, transitionStatus, move, registerCompletionFeedback, retirePendingDecisions, retireOwnedDecision,
  };
}

type TaskActionsValue = ReturnType<typeof useTaskActionsState>;
const TaskActionsContext = createContext<TaskActionsValue | null>(null);
export function TaskActionsProvider({ children }: { children: ReactNode }) {
  const value = useTaskActionsState();
  return <TaskActionsContext.Provider value={value}>{children}</TaskActionsContext.Provider>;
}
export function useTaskActions() {
  const context = useContext(TaskActionsContext);
  if (!context) throw new Error("useTaskActions must be used within a TaskActionsProvider");
  const completionFeedbackOwner = useCompletionFeedbackOwner();
  const commandEligibility = useTaskCommandEligibility();
  const decisionOwner = useContext(ChildPolicyOwnerContext);
  const { decisions, retireAttempt, retireMatching, requestTerminal, runTerminal, ...actions } = context;
  const owns = useCallback((attempt: DecisionAttempt) => attempt.decisionOwner === decisionOwner &&
    attempt.commandEligibility?.id === commandEligibility?.id, [commandEligibility, decisionOwner]);
  const pending = decisions.find(owns);
  const reconcileDecisions = useCallback((lookup: (id: number) => Task | undefined) =>
    retireMatching(attempt => {
      if (!owns(attempt)) return false;
      const current = lookup(attempt.task.id);
      if (!current && attempt.commandEligibility?.active === false && attempt.commandEligibility.feedbackActive === true) return false;
      return !current || !sameDecisionTree(attempt.task, current);
    }), [owns, retireMatching]);
  const intent = useCallback((task: Task, action: PendingAction, criteriaToCheck?: number[]): DecisionAttempt => ({
    task, action, criteriaToCheck: criteriaToCheck?.slice(), decisionOwner, inlineCompletion: false, published: false,
    inFlight: false, superseded: false, feedbackRetired: false,
    commandEligibility: commandEligibility ?? undefined, completionFeedbackOwner: completionFeedbackOwner ?? undefined,
  }), [commandEligibility, completionFeedbackOwner, decisionOwner]);
  const requestToggle = useCallback(
    (task: Task, inlineCompletion = false) =>
      requestTerminal({ ...intent(task, "complete"), inlineCompletion }),
    [intent, requestTerminal],
  );
  const requestCancel = useCallback(
    (task: Task) => requestTerminal(intent(task, "cancel")),
    [intent, requestTerminal],
  );
  const complete = useCallback((
    task: Task,
    policy?: ChildPolicy,
    criteriaToCheck?: number[],
    throwOnError = false,
  ) => runTerminal(intent(task, "complete", criteriaToCheck), policy, throwOnError), [intent, runTerminal]);
  const cancel = useCallback(
    (task: Task, policy?: ChildPolicy) => runTerminal(intent(task, "cancel"), policy),
    [intent, runTerminal],
  );
  const reopen = useCallback(
    (task: Task) => context.reopen(task, completionFeedbackOwner ?? undefined, commandEligibility ?? undefined),
    [commandEligibility, completionFeedbackOwner, context],
  );
  const transitionStatus = useCallback(
    (task: Task, status: TaskStatus) =>
      context.transitionStatus(task, status, completionFeedbackOwner ?? undefined, commandEligibility ?? undefined),
    [commandEligibility, completionFeedbackOwner, context],
  );
  const setStatus = useCallback(
    (task: Task, status: Extract<TaskStatus, "someday" | "actionable">) =>
      context.setStatus(task, status, completionFeedbackOwner ?? undefined, commandEligibility ?? undefined),
    [commandEligibility, completionFeedbackOwner, context],
  );
  const resolvePolicy = useCallback(
    async (policy: ChildPolicy) => {
      if (pending) return runTerminal(pending, policy, pending.criteriaToCheck !== undefined);
    },
    [pending, runTerminal],
  );
  const cancelPrompt = useCallback(
    () => { if (pending) retireAttempt(pending); },
    [pending, retireAttempt],
  );
  return {
    ...actions,
    pendingTask: pending?.task ?? null,
    pendingAction: pending?.action ?? null,
    pendingCommandEligibilityId: pending?.commandEligibility?.id ?? null,
    pendingDecisionOwner: pending?.decisionOwner ?? null,
    reconcileDecisions,
    requestToggle,
    requestCancel,
    complete,
    cancel,
    reopen,
    transitionStatus,
    setStatus,
    resolvePolicy,
    cancelPrompt,
  };
}
