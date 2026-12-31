import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Task, TaskStatus } from "@machbar/shared";
import { api, type ExternalWaitFollowUpInput, type ExternalWaitInput, type UpdateTaskInput } from "./api";
import { toIsoCalendarDate } from "./naturalDate";
import { hasOpenDescendants } from "./taskHelpers";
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
  id: symbol;
  sequence: number;
  taskId: number;
  commandEligibilityId: symbol | null;
  decisionOwner: symbol | null;
  active: boolean;
  published: boolean;
  retiredBy?: "scope" | "owner" | "dismissed" | "superseded" | "settled";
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
  useEffect(() => () => retireOwnedDecision(owner), [owner, retireOwnedDecision]);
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
  const [pending, setPending] = useState<{
    task: Task;
    action: PendingAction;
    inlineCompletion?: boolean;
    criteriaToCheck?: number[];
    completionFeedbackOwner?: CompletionFeedbackOwner;
    commandEligibility?: TaskCommandEligibility;
    decisionOwner: symbol | null;
    attempt: DecisionAttempt;
  } | null>(null);
  const attempts = useRef(new Map<symbol, DecisionAttempt>());
  const nextAttemptSequence = useRef(0);
  const latestPublishedAttempt = useRef<DecisionAttempt | null>(null);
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
  const retireAttempt = useCallback((
    attempt: DecisionAttempt,
    reason: NonNullable<DecisionAttempt["retiredBy"]> = "settled",
  ) => {
    attempt.active = false;
    attempt.retiredBy = reason;
    attempts.current.delete(attempt.id);
  }, []);
  const publishDecision = useCallback((decision: {
    task: Task;
    action: PendingAction;
    attempt: DecisionAttempt;
    inlineCompletion?: boolean;
    criteriaToCheck?: number[];
    completionFeedbackOwner?: CompletionFeedbackOwner;
    commandEligibility?: TaskCommandEligibility;
    decisionOwner: symbol | null;
  }) => {
    const current = latestPublishedAttempt.current;
    if (current?.active && current.sequence > decision.attempt.sequence) return false;
    if (current && current !== decision.attempt) {
      retireAttempt(current, "superseded");
    }
    for (const attempt of attempts.current.values()) {
      if (attempt !== decision.attempt && attempt.sequence < decision.attempt.sequence) {
        retireAttempt(attempt, "superseded");
      }
    }
    decision.attempt.published = true;
    latestPublishedAttempt.current = decision.attempt;
    setPending(decision);
    return true;
  }, [retireAttempt]);
  const beginDecisionAttempt = useCallback((
    task: Task,
    commandEligibility?: TaskCommandEligibility,
    decisionOwner: symbol | null = null,
  ) => {
    const attempt: DecisionAttempt = {
      id: Symbol("task-policy-attempt"),
      sequence: nextAttemptSequence.current++,
      taskId: task.id,
      commandEligibilityId: commandEligibility?.id ?? null,
      decisionOwner,
      active: true,
      published: false,
    };
    attempts.current.set(attempt.id, attempt);
    return attempt;
  }, []);
  const runLifecycle = useCallback((
    task: Task, action: TaskFeedbackAction, mutate: () => Promise<Task>,
    completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
    throwOnError = false,
    inlineCompletion = false,
    onError?: (error: unknown) => boolean,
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
        committedRefreshOptions = observer && completionFeedbackOwner && inlineCompletion &&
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

  const complete = useCallback(async (
    task: Task,
    policy?: ChildPolicy,
    criteriaToCheck?: number[],
    throwOnError = false,
    completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
    inlineCompletion = false,
    decisionOwner: symbol | null = null,
    continuationError?: (error: unknown) => boolean,
  ) => {
    const attempt = policy === undefined
      ? beginDecisionAttempt(task, commandEligibility, decisionOwner)
      : undefined;
    const onError = attempt ? (error: unknown) => {
      if (!isDescendantsPolicyRequired(error, task.id, "complete")) return false;
      if (!attempt.active || (commandEligibility && !commandEligibility.active)) {
        if (attempt.active) retireAttempt(attempt, "scope");
        return attempt.retiredBy !== "superseded";
      }
      return publishDecision({
        task,
        action: "complete",
        decisionOwner,
        attempt,
        ...(criteriaToCheck !== undefined ? { criteriaToCheck: [...criteriaToCheck] } : {}),
        ...(inlineCompletion ? { inlineCompletion: true } : {}),
        ...(completionFeedbackOwner ? { completionFeedbackOwner } : {}),
        ...(commandEligibility ? { commandEligibility } : {}),
      });
    } : continuationError;
    try {
      return await runLifecycle(task, "complete", () => api.completeTask(
          task.id, policy,
          task.repeatAfterDays !== null ? toIsoCalendarDate(new Date()) : undefined,
          task.revision, ...(criteriaToCheck !== undefined ? [criteriaToCheck] : []),
        ), completionFeedbackOwner, commandEligibility, throwOnError, inlineCompletion, onError);
    } finally {
      if (attempt && !attempt.published) retireAttempt(attempt, "settled");
    }
  }, [beginDecisionAttempt, publishDecision, retireAttempt, runLifecycle]);
  const cancel = useCallback(async (
    task: Task, policy?: ChildPolicy,
    completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
    decisionOwner: symbol | null = null,
    continuationError?: (error: unknown) => boolean,
  ) => {
    const attempt = policy === undefined
      ? beginDecisionAttempt(task, commandEligibility, decisionOwner)
      : undefined;
    const onError = attempt ? (error: unknown) => {
      if (!isDescendantsPolicyRequired(error, task.id, "cancel")) return false;
      if (!attempt.active || (commandEligibility && !commandEligibility.active)) {
        if (attempt.active) retireAttempt(attempt, "scope");
        return attempt.retiredBy !== "superseded";
      }
      return publishDecision({
        task,
        action: "cancel",
        decisionOwner,
        attempt,
        ...(completionFeedbackOwner ? { completionFeedbackOwner } : {}),
        ...(commandEligibility ? { commandEligibility } : {}),
      });
    } : continuationError;
    try {
      return await runLifecycle(task, "cancel", () =>
        api.cancelTask(task.id, policy, task.revision),
      completionFeedbackOwner, commandEligibility, false, false, onError);
    } finally {
      if (attempt && !attempt.published) retireAttempt(attempt, "settled");
    }
  }, [beginDecisionAttempt, publishDecision, retireAttempt, runLifecycle]);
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

  const requestToggle = useCallback((
    task: Task,
    completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
    inlineCompletion = false,
    decisionOwner: symbol | null = null,
  ) => {
    if (commandEligibility && !commandEligibility.active) return;
    if (task.status === "done" || task.status === "cancelled") {
      void reopen(task, completionFeedbackOwner, commandEligibility); return;
    }
    if (hasOpenDescendants(task)) {
      const attempt = beginDecisionAttempt(task, commandEligibility, decisionOwner);
      publishDecision({
        task,
        action: "complete",
        decisionOwner,
        attempt,
        ...(inlineCompletion ? { inlineCompletion: true } : {}),
        ...(completionFeedbackOwner ? { completionFeedbackOwner } : {}),
        ...(commandEligibility ? { commandEligibility } : {}),
      });
      return;
    }
    void complete(task, undefined, undefined, false, completionFeedbackOwner, commandEligibility, inlineCompletion, decisionOwner);
  }, [beginDecisionAttempt, complete, publishDecision, reopen]);
  const requestCancel = useCallback((
    task: Task,
    completionFeedbackOwner?: CompletionFeedbackOwner,
    commandEligibility?: TaskCommandEligibility,
    decisionOwner: symbol | null = null,
  ) => {
    if (commandEligibility && !commandEligibility.active) return;
    if (task.status === "cancelled") return;
    if (hasOpenDescendants(task)) {
      const attempt = beginDecisionAttempt(task, commandEligibility, decisionOwner);
      publishDecision({
        task,
        action: "cancel",
        decisionOwner,
        attempt,
        ...(completionFeedbackOwner ? { completionFeedbackOwner } : {}),
        ...(commandEligibility ? { commandEligibility } : {}),
      });
      return;
    }
    void cancel(task, undefined, completionFeedbackOwner, commandEligibility, decisionOwner);
  }, [beginDecisionAttempt, cancel, publishDecision]);
  const resolvePolicy = useCallback(async (policy: ChildPolicy, commandEligibility?: TaskCommandEligibility, decisionOwner: symbol | null = null) => {
    if (!pending) return;
    if (pending.decisionOwner !== decisionOwner) return;
    if (!pending.attempt.active) return;
    if (pending.commandEligibility && (
      !pending.commandEligibility.active ||
      pending.commandEligibility.id !== commandEligibility?.id
    )) {
      if (!pending.commandEligibility.active) {
        retireAttempt(pending.attempt, "scope");
        if (latestPublishedAttempt.current === pending.attempt) latestPublishedAttempt.current = null;
        setPending(current => current === pending ? null : current);
      }
      return;
    }
    const onError = (error: unknown) => {
      if (!pending.attempt.active) return true;
      if (isReadAccessError(error) || isStaleWriteConflict(error)) {
        retireAttempt(pending.attempt);
        if (latestPublishedAttempt.current === pending.attempt) latestPublishedAttempt.current = null;
        setPending(current => current === pending ? null : current);
      }
      return false;
    };
    const result = pending.action === "complete"
      ? await complete(
        pending.task,
        policy,
        pending.criteriaToCheck,
        pending.criteriaToCheck !== undefined,
        pending.completionFeedbackOwner,
        pending.commandEligibility,
        pending.inlineCompletion ?? false,
        pending.decisionOwner,
        onError,
      )
      : await cancel(
        pending.task,
        policy,
        pending.completionFeedbackOwner,
        pending.commandEligibility,
        pending.decisionOwner,
        onError,
      );
    if (result !== undefined) {
      retireAttempt(pending.attempt);
      if (latestPublishedAttempt.current === pending.attempt) latestPublishedAttempt.current = null;
      setPending(current => current === pending ? null : current);
    }
    return result;
  }, [pending, complete, cancel, retireAttempt]);
  const cancelPrompt = useCallback((commandEligibility?: TaskCommandEligibility, decisionOwner: symbol | null = null) => {
    if (pending && pending.decisionOwner !== decisionOwner) return;
    if (pending?.commandEligibility &&
      pending.commandEligibility.id !== commandEligibility?.id) return;
    if (pending) {
      retireAttempt(pending.attempt, "dismissed");
      if (latestPublishedAttempt.current === pending.attempt) latestPublishedAttempt.current = null;
    }
    setPending(null);
  }, [pending, retireAttempt]);
  const retirePendingDecisions = useCallback((
    commandEligibility: TaskCommandEligibility,
    taskId?: number,
    decisionOwner?: symbol | null,
  ) => {
    for (const attempt of attempts.current.values()) {
      if (attempt.commandEligibilityId === commandEligibility.id &&
        (taskId === undefined || attempt.taskId === taskId) &&
        (decisionOwner === undefined || attempt.decisionOwner === decisionOwner)) {
        retireAttempt(attempt, "scope");
        if (latestPublishedAttempt.current === attempt) latestPublishedAttempt.current = null;
      }
    }
    const currentAttempt = latestPublishedAttempt.current;
    if (currentAttempt?.commandEligibilityId === commandEligibility.id &&
      (taskId === undefined || currentAttempt.taskId === taskId) &&
      (decisionOwner === undefined || currentAttempt.decisionOwner === decisionOwner)) {
      retireAttempt(currentAttempt, "scope");
      latestPublishedAttempt.current = null;
    }
    setPending(current => current?.commandEligibility?.id === commandEligibility.id &&
      (taskId === undefined || current.task.id === taskId) &&
      (decisionOwner === undefined || current.decisionOwner === decisionOwner) ? null : current);
  }, [retireAttempt]);
  const retireOwnedDecision = useCallback((owner: symbol) => {
    for (const attempt of attempts.current.values()) {
      if (attempt.decisionOwner === owner) {
        retireAttempt(attempt, "owner");
        if (latestPublishedAttempt.current === attempt) latestPublishedAttempt.current = null;
      }
    }
    const currentAttempt = latestPublishedAttempt.current;
    if (currentAttempt?.decisionOwner === owner) {
      retireAttempt(currentAttempt, "owner");
      latestPublishedAttempt.current = null;
    }
    setPending(current => current?.decisionOwner === owner ? null : current);
  }, [retireAttempt]);

  return {
    ...feedback,
    pendingTask: pending?.task ?? null,
    pendingAction: pending?.action ?? null,
    pendingCommandEligibilityId: pending?.commandEligibility?.id ?? null,
    pendingDecisionOwner: pending?.decisionOwner ?? null,
    requestToggle, requestCancel, setStatus, clarify, deferClarification, makeAction,
    update, appendNotes, assignOwner, offerResponsibility, setContexts, acknowledgeReview, setExternalWait,
    resolveExternalWait, followUpExternalWait, resolvePolicy, cancelPrompt, complete,
    cancel, reopen, transitionStatus, move, registerCompletionFeedback, retirePendingDecisions, retireOwnedDecision,
  };
}

type TaskActionsValue = ReturnType<typeof useTaskActionsState>;
const TaskActionsContext = createContext<TaskActionsValue | null>(null);
export function TaskActionsProvider({ children }: { children: ReactNode }) {
  const value = useTaskActionsState();
  return <TaskActionsContext.Provider value={value}>{children}</TaskActionsContext.Provider>;
}
export function useTaskActions(): TaskActionsValue {
  const context = useContext(TaskActionsContext);
  if (!context) throw new Error("useTaskActions must be used within a TaskActionsProvider");
  const completionFeedbackOwner = useCompletionFeedbackOwner();
  const commandEligibility = useTaskCommandEligibility();
  const decisionOwner = useContext(ChildPolicyOwnerContext);
  const requestToggle = useCallback(
    (task: Task, owner?: CompletionFeedbackOwner, eligibility?: TaskCommandEligibility, inlineCompletion = false) =>
      context.requestToggle(task, owner ?? completionFeedbackOwner ?? undefined, eligibility ?? commandEligibility ?? undefined, inlineCompletion, decisionOwner),
    [commandEligibility, completionFeedbackOwner, context, decisionOwner],
  );
  const requestCancel = useCallback(
    (task: Task) => context.requestCancel(task, completionFeedbackOwner ?? undefined, commandEligibility ?? undefined, decisionOwner),
    [commandEligibility, completionFeedbackOwner, context, decisionOwner],
  );
  const complete = useCallback((
    task: Task,
    policy?: ChildPolicy,
    criteriaToCheck?: number[],
    throwOnError = false,
  ) => context.complete(
    task,
    policy,
    criteriaToCheck,
    throwOnError,
    completionFeedbackOwner ?? undefined,
    commandEligibility ?? undefined,
    false,
    decisionOwner,
  ), [commandEligibility, completionFeedbackOwner, context, decisionOwner]);
  const cancel = useCallback(
    (task: Task, policy?: ChildPolicy) => context.cancel(
      task,
      policy,
      completionFeedbackOwner ?? undefined,
      commandEligibility ?? undefined,
      decisionOwner,
    ),
    [commandEligibility, completionFeedbackOwner, context, decisionOwner],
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
    (policy: ChildPolicy) => context.resolvePolicy(policy, commandEligibility ?? undefined, decisionOwner),
    [commandEligibility, context, decisionOwner],
  );
  const cancelPrompt = useCallback(
    () => context.cancelPrompt(commandEligibility ?? undefined, decisionOwner),
    [commandEligibility, context, decisionOwner],
  );
  return {
    ...context,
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
