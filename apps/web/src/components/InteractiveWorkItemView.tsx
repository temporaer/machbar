import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { Task } from "@machbar/shared";
import { flattenTasks, sameDecisionTree } from "../lib/taskHelpers";
import {
  ChildPolicyPrompt,
} from "./ChildPolicyPrompt";
import {
  useChildPolicyOwner,
  useTaskActions,
  useTaskCommandEligibility,
} from "../lib/useTaskActions";
import type { ReadAccessResource } from "../lib/useAsync";
import { InteractionScopeProvider } from "../lib/interactionScope";
import { ViewCompletionNotice } from "./ViewCompletionNotice";
import { WorkItemKeyboardNavMount } from "./WorkItemKeyboardNavMount";

const ViewChildPolicyHostContext = createContext<{
  commandTasks: ReadonlyMap<number, Task>;
} | null>(null);

export function useViewChildPolicyHost() {
  return useViewChildPolicyHostContext() !== null;
}

export function useViewCommandTasks() {
  return useViewChildPolicyHostContext()?.commandTasks;
}

function useViewChildPolicyHostContext() {
  return useContext(ViewChildPolicyHostContext);
}

function ViewChildPolicyHost({
  visibleTasks,
  commandTasks,
  children,
}: {
  visibleTasks: readonly Task[];
  commandTasks: ReadonlyMap<number, Task>;
  children: ReactNode;
}) {
  const actions = useTaskActions();
  const eligibility = useTaskCommandEligibility();
  const decisionOwner = useChildPolicyOwner();
  const visibleTaskIds = useMemo(
    () => new Set(flattenTasks([...visibleTasks]).map(task => task.id)),
    [visibleTasks],
  );
  const previousVisibleTaskIds = useRef(visibleTaskIds);
  useLayoutEffect(() => {
    if (eligibility) {
      for (const id of previousVisibleTaskIds.current) {
        if (!visibleTaskIds.has(id)) actions.retirePendingDecisions(eligibility, id, decisionOwner);
      }
    }
    previousVisibleTaskIds.current = visibleTaskIds;
  }, [actions.retirePendingDecisions, decisionOwner, eligibility, visibleTaskIds]);
  const pendingId = actions.pendingTask?.id;
  const currentTask = pendingId === undefined ? undefined : commandTasks.get(pendingId);
  const ownsDecision = actions.pendingDecisionOwner === decisionOwner &&
    actions.pendingCommandEligibilityId === (eligibility?.id ?? null);
  const isVisible = pendingId !== undefined && visibleTaskIds.has(pendingId);
  const isCurrent = !!currentTask && !!actions.pendingTask &&
    sameDecisionTree(actions.pendingTask, currentTask);

  useLayoutEffect(() => {
    if (eligibility && ownsDecision && pendingId !== undefined &&
      (!eligibility.active || !isVisible || !isCurrent)) {
      actions.retirePendingDecisions(eligibility, pendingId, decisionOwner);
    }
  }, [
    actions.retirePendingDecisions,
    decisionOwner,
    eligibility,
    isCurrent,
    isVisible,
    ownsDecision,
    pendingId,
  ]);

  const prompt = eligibility?.active && ownsDecision && isVisible && isCurrent &&
    actions.pendingTask && actions.pendingAction ? (
      <ChildPolicyPrompt
        taskTitle={actions.pendingTask.title}
        action={actions.pendingAction}
        busy={actions.pendingIds.has(actions.pendingTask.id)}
        {...(actions.errors[actions.pendingTask.id] ? { error: actions.errors[actions.pendingTask.id] } : {})}
        onChoose={actions.resolvePolicy}
        onClose={actions.cancelPrompt}
      />
    ) : null;

  return (
    <ViewChildPolicyHostContext.Provider value={{ commandTasks }}>
      {children}
      {prompt}
    </ViewChildPolicyHostContext.Provider>
  );
}

export function InteractiveWorkItemView({
  accessResource,
  enabled,
  readUnavailable,
  interactionKey,
  sharedAcrossInteractions,
  visibleTasks,
  commandTasks,
  children,
}: {
  accessResource: ReadAccessResource;
  enabled: boolean;
  readUnavailable: boolean;
  interactionKey?: unknown;
  sharedAcrossInteractions?: boolean;
  visibleTasks: readonly Task[];
  commandTasks: ReadonlyMap<number, Task>;
  children: ReactNode;
}) {
  return (
    <ViewCompletionNotice
      accessResource={accessResource}
      enabled={enabled}
      readUnavailable={readUnavailable}
      interactionKey={interactionKey}
      {...(sharedAcrossInteractions !== undefined ? { sharedAcrossInteractions } : {})}
    >
      <InteractionScopeProvider>
        <WorkItemKeyboardNavMount />
        <ViewChildPolicyHost visibleTasks={visibleTasks} commandTasks={commandTasks}>
          {children}
        </ViewChildPolicyHost>
      </InteractionScopeProvider>
    </ViewCompletionNotice>
  );
}
