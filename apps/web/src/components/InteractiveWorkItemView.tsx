import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { Task } from "@machbar/shared";
import { flattenTasks } from "../lib/taskHelpers";
import type { ReadAccessResource } from "../lib/useAsync";
import { InteractionScopeProvider } from "../lib/interactionScope";
import { ChildPolicyHost } from "./ChildPolicyPrompt";
import { ViewCompletionNotice } from "./ViewCompletionNotice";
import { WorkItemKeyboardNavMount } from "./WorkItemKeyboardNavMount";

const ViewCommandTasks = createContext<ReadonlyMap<number, Task> | undefined>(undefined);

export function useViewCommandTasks() {
  return useContext(ViewCommandTasks);
}

export function InteractiveWorkItemView({
  visibleTasks,
  commandTasks,
  children,
  ...notice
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
  const visibleIds = useMemo(
    () => new Set(flattenTasks([...visibleTasks]).map(task => task.id)), [visibleTasks],
  );
  return (
    <ViewCompletionNotice {...notice}>
      <InteractionScopeProvider>
        <WorkItemKeyboardNavMount />
        <ViewCommandTasks.Provider value={commandTasks}>
          {children}
          <ChildPolicyHost currentTask={id => visibleIds.has(id) ? commandTasks.get(id) : undefined} />
        </ViewCommandTasks.Provider>
      </InteractionScopeProvider>
    </ViewCompletionNotice>
  );
}
