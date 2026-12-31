import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChildPolicyPrompt } from "../components/ChildPolicyPrompt";
import { ViewCompletionNotice } from "../components/ViewCompletionNotice";
import { makeTask } from "../test/fixtures";
import { LocaleProvider } from "./locale";
import { RefreshProvider } from "./refresh";
import {
  CompletionFeedbackOwnerProvider,
  TaskActionsProvider,
  TaskCommandEligibilityProvider,
  useTaskActions,
  useTaskCommandEligibility,
  type TaskCommandEligibility,
} from "./useTaskActions";
import { api, ApiError } from "./api";

vi.mock("./api", async importOriginal => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, api: { ...actual.api, completeTask: vi.fn(), cancelTask: vi.fn() } };
});

const mockedApi = vi.mocked(api, true);
const parent = makeTask({
  id: 1,
  status: "actionable",
  children: [makeTask({ id: 11, parentTaskId: 1, status: "actionable" })],
});
const recoverableTask = makeTask({
  id: 20,
  title: "Recovered task",
  status: "actionable",
  children: [],
});
const accessResource = { type: "view" as const, key: "completion-recovery" };
const initialEligibilityResource = { type: "view" as const, key: "initial-command-loading" };

let actionsByScope = new Map<symbol, ReturnType<typeof useTaskActions>>();
const unscopedActions = { current: null as ReturnType<typeof useTaskActions> | null };
const accessRecoveryScopes: {
  initial: TaskCommandEligibility | null;
  latest: TaskCommandEligibility | null;
} = { initial: null, latest: null };
function getAccessRecoveryScope(which: "initial" | "latest") {
  return accessRecoveryScopes[which] as TaskCommandEligibility | null;
}
function getUnscopedActions() {
  return unscopedActions.current as ReturnType<typeof useTaskActions> | null;
}

function TestWrapper({ children }: { children: ReactNode }) {
  return (
    <LocaleProvider initialLocale="de">
      <RefreshProvider>
        <TaskActionsProvider>{children}</TaskActionsProvider>
      </RefreshProvider>
    </LocaleProvider>
  );
}

function DecisionHarness({
  scope,
  request,
  prunedTask = false,
}: {
  scope: TaskCommandEligibility;
  request: "complete" | "cancel";
  prunedTask?: boolean;
}) {
  const actions = useTaskActions();
  actionsByScope.set(scope.id, actions);
  const commandTask = prunedTask ? { ...parent, children: [] } : parent;
  return (
    <>
      <button
        type="button"
        onClick={() => request === "complete" ? actions.requestToggle(commandTask) : actions.requestCancel(commandTask)}
      >
        Request {request}
      </button>
      {actions.pendingTask &&
      actions.pendingCommandEligibilityId === scope.id ? (
        <ChildPolicyPrompt
          taskTitle={actions.pendingTask.title}
          action={actions.pendingAction ?? "complete"}
          onChoose={actions.resolvePolicy}
          onClose={actions.cancelPrompt}
        />
      ) : null}
    </>
  );
}

function Scope({
  scope,
  owner,
  request = "complete",
  prunedTask,
}: {
  scope: TaskCommandEligibility;
  owner: symbol;
  request?: "complete" | "cancel";
  prunedTask?: boolean;
}) {
  return (
    <CompletionFeedbackOwnerProvider owner={owner}>
      <TaskCommandEligibilityProvider scope={scope}>
        <DecisionHarness scope={scope} request={request} {...(prunedTask ? { prunedTask } : {})} />
      </TaskCommandEligibilityProvider>
    </CompletionFeedbackOwnerProvider>
  );
}

function renderScopes(scopes: Array<{
  scope: TaskCommandEligibility;
  owner: symbol;
  request?: "complete" | "cancel";
  prunedTask?: boolean;
}>) {
  actionsByScope = new Map();
  return render(scopes.map(({ scope, owner, request, prunedTask }, index) => (
    <Scope key={index} scope={scope} owner={owner}
      {...(request ? { request } : {})}
      {...(prunedTask ? { prunedTask } : {})} />
  )), {
    wrapper: TestWrapper,
  });
}

function AccessRecoveryControls({
  readState,
  denyAccess,
  retryAccess,
}: {
  readState: "loading" | "unavailable" | "available";
  denyAccess: () => void;
  retryAccess: () => void;
}) {
  const actions = useTaskActions();
  const commandEligibility = useTaskCommandEligibility();
  if (commandEligibility) {
    accessRecoveryScopes.initial ??= commandEligibility;
    accessRecoveryScopes.latest = commandEligibility;
  }
  return (
    <>
      <output>{readState}</output>
      <output>{commandEligibility?.active ? "commands-enabled" : "commands-disabled"}</output>
      <button type="button" onClick={denyAccess}>Deny access</button>
      <button type="button" onClick={retryAccess}>Retry access</button>
      <button type="button" onClick={() => actions.requestToggle(recoverableTask)}>
        Complete recovered task
      </button>
    </>
  );
}

function AccessRecoveryHarness() {
  const failNextRead = useRef(false);
  const read = useQuery({
    queryKey: ["read", "completion-recovery"],
    meta: { accessResource },
    queryFn: async () => {
      if (failNextRead.current) {
        failNextRead.current = false;
        throw new ApiError(403, "Access denied");
      }
      return true;
    },
  });
  return (
    <ViewCompletionNotice
      accessResource={accessResource}
      enabled
      readUnavailable={read.isError}
    >
      <AccessRecoveryControls
        readState={read.isError ? "unavailable" : read.isSuccess ? "available" : "loading"}
        denyAccess={() => {
          failNextRead.current = true;
          void read.refetch();
        }}
        retryAccess={() => void read.refetch()}
      />
    </ViewCompletionNotice>
  );
}

function EligibilityControls() {
  const actions = useTaskActions();
  const commandEligibility = useTaskCommandEligibility();
  return (
    <>
      <output>{commandEligibility?.active ? "commands-enabled" : "commands-disabled"}</output>
      <button type="button" onClick={() => actions.requestToggle(recoverableTask)}>
        Request initial completion
      </button>
    </>
  );
}

function EligibilityHarness({ enabled }: { enabled: boolean }) {
  return (
    <ViewCompletionNotice
      accessResource={initialEligibilityResource}
      enabled={enabled}
      readUnavailable={false}
    >
      <EligibilityControls />
    </ViewCompletionNotice>
  );
}

function SharedFeedbackHarness({ interactionKey }: { interactionKey: string }) {
  return (
    <ViewCompletionNotice accessResource={accessResource} enabled readUnavailable={false}
      interactionKey={interactionKey} sharedAcrossInteractions>
      <SharedFeedbackControls />
    </ViewCompletionNotice>
  );
}

function SharedFeedbackControls() {
  const actions = useTaskActions();
  return <button onClick={() => actions.requestCancel(recoverableTask)}>Cancel task</button>;
}

function FailedReadHarness() {
  const failing = useRef(false);
  const read = useQuery({
    queryKey: ["read", "completion-recovery"],
    meta: { accessResource },
    queryFn: async () => {
      if (failing.current) throw new Error("Read unavailable");
      return true;
    },
  });
  return (
    <ViewCompletionNotice accessResource={accessResource} enabled={read.data === true}
      readUnavailable={read.isError} interactionKey="same" sharedAcrossInteractions>
      <FailedReadControls
        readState={read.isError ? "unavailable" : read.isSuccess ? "available" : "loading"}
        failRead={() => { failing.current = true; void read.refetch(); }}
        retryRead={() => { failing.current = false; void read.refetch(); }}
      />
    </ViewCompletionNotice>
  );
}

function FailedReadControls({ readState, failRead, retryRead }: {
  readState: string;
  failRead: () => void;
  retryRead: () => void;
}) {
  const actions = useTaskActions();
  const eligibility = useTaskCommandEligibility();
  return (
    <>
      <output>{readState}</output>
      <output>{eligibility?.active ? "commands-enabled" : "commands-disabled"}</output>
      <button onClick={() => actions.requestCancel(recoverableTask)}>Cancel task</button>
      <button onClick={failRead}>Fail read</button>
      <button onClick={retryRead}>Retry read</button>
    </>
  );
}

function UnscopedResolver() {
  const actions = useTaskActions();
  unscopedActions.current = actions;
  return (
    <button type="button" onClick={() => actions.resolvePolicy("complete_children")}>
      Resolve without view capability
    </button>
  );
}
describe("child-policy command eligibility", () => {
  afterEach(() => vi.clearAllMocks());

  it("continues a server-required cancellation with the original decision owner and revision", async () => {
    const scope = { id: Symbol("scope"), active: true };
    mockedApi.cancelTask
      .mockRejectedValueOnce(new ApiError(409, "Policy required", "descendants_policy_required", {
        taskId: parent.id,
        transition: "cancel",
      }))
      .mockResolvedValueOnce({ ...parent, status: "cancelled" });
    renderScopes([{ scope, owner: Symbol("owner"), request: "cancel", prunedTask: true }]);

    await userEvent.click(screen.getByRole("button", { name: "Request cancel" }));
    expect(await screen.findByText("Diese Aufgabe hat offene Teilaufgaben.")).toBeInTheDocument();
    expect(mockedApi.cancelTask).toHaveBeenCalledWith(parent.id, undefined, parent.revision);

    await userEvent.click(screen.getByRole("button", { name: "Teilaufgaben verwerfen" }));
    await waitFor(() => expect(mockedApi.cancelTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.cancelTask).toHaveBeenLastCalledWith(
      parent.id,
      "cancel_children",
      parent.revision,
    );
    expect(actionsByScope.get(scope.id)?.pendingTask).toBeNull();
  });

  it("retires a server-required decision when its read capability is revoked", async () => {
    const scope = { id: Symbol("scope"), active: true };
    mockedApi.cancelTask.mockRejectedValueOnce(new ApiError(
      409,
      "Policy required",
      "descendants_policy_required",
      { taskId: parent.id, transition: "cancel" },
    ));
    renderScopes([{ scope, owner: Symbol("owner"), request: "cancel", prunedTask: true }]);

    await userEvent.click(screen.getByRole("button", { name: "Request cancel" }));
    expect(await screen.findByText("Diese Aufgabe hat offene Teilaufgaben.")).toBeInTheDocument();
    const actions = actionsByScope.get(scope.id)!;
    act(() => {
      scope.active = false;
      actions.retirePendingDecisions(scope);
    });

    expect(screen.queryByText("Diese Aufgabe hat offene Teilaufgaben.")).not.toBeInTheDocument();
    await act(async () => actions.resolvePolicy("cancel_children"));
    expect(mockedApi.cancelTask).toHaveBeenCalledOnce();
    expect(actionsByScope.get(scope.id)?.pendingTask).toBeNull();
  });

  it("confirms a pending cancellation after an ordinary same-scope read failure", async () => {
    let commit!: (task: typeof recoverableTask) => void;
    mockedApi.cancelTask.mockImplementation(() => new Promise(resolve => { commit = resolve; }));
    render(<FailedReadHarness />, { wrapper: TestWrapper });
    await screen.findByText("commands-enabled");
    await userEvent.click(screen.getByRole("button", { name: "Cancel task" }));
    expect(mockedApi.cancelTask).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Fail read" }));
    await screen.findByText("unavailable");
    expect(screen.getByText("commands-disabled")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel task" }));
    expect(mockedApi.cancelTask).toHaveBeenCalledOnce();
    await act(async () => { commit({ ...recoverableTask, status: "cancelled" }); });
    expect(await screen.findByText("„Recovered task“ verworfen.")).toBeVisible();
    expect(screen.getByText("unavailable")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry read" }));
    await screen.findByText("commands-enabled");
    expect(mockedApi.cancelTask).toHaveBeenCalledOnce();
  });

  it("retires an ordinary notice on a shared-read scope change", async () => {
    mockedApi.cancelTask.mockResolvedValue({ ...recoverableTask, status: "cancelled" });
    const rendered = render(<SharedFeedbackHarness interactionKey="one" />, { wrapper: TestWrapper });
    await userEvent.click(screen.getByRole("button", { name: "Cancel task" }));
    expect(await screen.findByText("„Recovered task“ verworfen.")).toBeVisible();
    rendered.rerender(<SharedFeedbackHarness interactionKey="two" />);
    expect(screen.queryByText("„Recovered task“ verworfen.")).not.toBeInTheDocument();
  });

  it("does not deliver an ordinary late result to a replacement shared-read scope", async () => {
    let commit!: (task: typeof recoverableTask) => void;
    mockedApi.cancelTask.mockImplementation(() => new Promise(resolve => { commit = resolve; }));
    const rendered = render(<SharedFeedbackHarness interactionKey="one" />, { wrapper: TestWrapper });
    await userEvent.click(screen.getByRole("button", { name: "Cancel task" }));
    rendered.rerender(<SharedFeedbackHarness interactionKey="two" />);
    await act(async () => { commit({ ...recoverableTask, status: "cancelled" }); });
    expect(screen.queryByText("„Recovered task“ verworfen.")).not.toBeInTheDocument();
    expect(mockedApi.cancelTask).toHaveBeenCalledOnce();
  });

  it("keeps commands ineligible until the view has authoritative data", async () => {
    mockedApi.completeTask.mockResolvedValue(recoverableTask);
    const rendered = render(<EligibilityHarness enabled={false} />, { wrapper: TestWrapper });

    expect(await screen.findByText("commands-disabled")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Request initial completion" }));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();

    rendered.rerender(<EligibilityHarness enabled />);
    expect(await screen.findByText("commands-enabled")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Request initial completion" }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
  });

  it("retires the old owner and registers fresh feedback after view access recovers", async () => {
    accessRecoveryScopes.initial = null;
    accessRecoveryScopes.latest = null;
    let commitFirstCompletion!: (task: typeof recoverableTask) => void;
    mockedApi.completeTask
      .mockImplementationOnce(() => new Promise(resolve => {
        commitFirstCompletion = resolve;
      }))
      .mockResolvedValueOnce(recoverableTask);
    function Wrapper({ children }: { children: ReactNode }) {
      return (
        <LocaleProvider initialLocale="de">
          <RefreshProvider>
            <TaskActionsProvider>{children}</TaskActionsProvider>
          </RefreshProvider>
        </LocaleProvider>
      );
    }

    render(<AccessRecoveryHarness />, { wrapper: Wrapper });
    await screen.findByText("available");
    await screen.findByText("commands-enabled");
    await userEvent.click(screen.getByRole("button", { name: "Complete recovered task" }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());

    await userEvent.click(await screen.findByRole("button", { name: "Deny access" }));
    await screen.findByText("unavailable");
    await screen.findByText("commands-disabled");
    await userEvent.click(screen.getByRole("button", { name: "Retry access" }));
    await screen.findByText("available");

    await act(async () => {
      commitFirstCompletion(recoverableTask);
    });
    expect(screen.queryByText("„Recovered task“ erledigt.")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Complete recovered task" }));

    expect(mockedApi.completeTask).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("„Recovered task“ erledigt.")).toBeVisible();
    expect(getAccessRecoveryScope("initial")?.active).toBe(false);
    expect(getAccessRecoveryScope("latest")?.id).not.toBe(getAccessRecoveryScope("initial")?.id);
    expect(getAccessRecoveryScope("latest")?.active).toBe(true);
  });

  it("clears committed feedback when the originating view loses access", async () => {
    mockedApi.completeTask.mockResolvedValue(recoverableTask);
    render(<AccessRecoveryHarness />, { wrapper: TestWrapper });

    await screen.findByText("available");
    await userEvent.click(screen.getByRole("button", { name: "Complete recovered task" }));
    expect(await screen.findByText("„Recovered task“ erledigt.")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Deny access" }));
    await screen.findByText("unavailable");
    expect(screen.queryByText("„Recovered task“ erledigt.")).not.toBeInTheDocument();
  });

  it.each([
    ["complete", "complete_children"],
    ["cancel", "cancel_children"],
  ] as const)("rejects a portalled %s decision if its read becomes unavailable", async (action, policy) => {
    const scope = { id: Symbol("view"), active: true };
    renderScopes([{ scope, owner: Symbol("feedback"), request: action }]);
    await userEvent.click(screen.getByRole("button", { name: `Request ${action}` }));
    expect(await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeVisible();

    act(() => { scope.active = false; });
    await userEvent.click(screen.getByRole("button", {
      name: action === "complete" ? /Teilaufgaben ebenfalls erledigen/ : /Teilaufgaben verwerfen/,
    }));

    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.cancelTask).not.toHaveBeenCalled();
    expect(actionsByScope.get(scope.id)?.pendingTask).toBeNull();
  });

  it("confirms a child-policy cancellation only to the initiating view owner", async () => {
    const first = { id: Symbol("initiating-view"), active: true };
    const second = { id: Symbol("other-view"), active: true };
    const firstOwner = Symbol("initiating-feedback");
    const secondOwner = Symbol("other-feedback");
    renderScopes([
      { scope: first, owner: firstOwner, request: "cancel" },
      { scope: second, owner: secondOwner, request: "cancel" },
    ]);
    const initiating = { pendingMessage: vi.fn(() => "Wird verworfen …"), onCommitted: vi.fn() };
    const other = { pendingMessage: vi.fn(() => "Other pending"), onCommitted: vi.fn() };
    actionsByScope.get(first.id)?.registerCompletionFeedback(firstOwner, initiating);
    actionsByScope.get(second.id)?.registerCompletionFeedback(secondOwner, other);
    mockedApi.cancelTask.mockResolvedValue({ ...parent, status: "cancelled" });

    await userEvent.click(screen.getAllByRole("button", { name: "Request cancel" })[0]!);
    expect(await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeVisible();
    expect(mockedApi.cancelTask).not.toHaveBeenCalled();
    expect(initiating.pendingMessage).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /Teilaufgaben verwerfen/ }));

    await waitFor(() => expect(mockedApi.cancelTask).toHaveBeenCalledExactlyOnceWith(
      parent.id, "cancel_children", parent.revision,
    ));
    expect(initiating.pendingMessage).toHaveBeenCalledExactlyOnceWith("cancel");
    expect(initiating.onCommitted).toHaveBeenCalledExactlyOnceWith({
      taskId: parent.id, title: parent.title, recurring: false, action: "cancel",
    });
    expect(other.pendingMessage).not.toHaveBeenCalled();
    expect(other.onCommitted).not.toHaveBeenCalled();
  });

  it("keeps a held request eligible when an independent view publishes and dismisses its decision", async () => {
    const first = { id: Symbol("first-view"), active: true };
    const second = { id: Symbol("second-view"), active: true };
    renderScopes([
      { scope: first, owner: Symbol("first-feedback") },
      { scope: second, owner: Symbol("second-feedback") },
    ]);
    let reject!: (cause: Error) => void;
    mockedApi.cancelTask.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    act(() => actionsByScope.get(first.id)!.requestCancel(recoverableTask));
    act(() => actionsByScope.get(second.id)!.requestToggle(parent));
    act(() => actionsByScope.get(second.id)!.cancelPrompt());
    await act(async () => reject(new ApiError(409, "Policy required", "descendants_policy_required", {
      taskId: recoverableTask.id, transition: "cancel", openChildrenCount: 1,
    })));
    expect(actionsByScope.get(first.id)?.pendingTask).toBe(recoverableTask);
    expect(actionsByScope.get(second.id)?.pendingTask).toBeNull();
  });

  it("does not let one view retire or resolve another view's decision", async () => {
    const first = { id: Symbol("first-view"), active: true };
    const second = { id: Symbol("second-view"), active: true };
    renderScopes([
      { scope: first, owner: Symbol("first-feedback") },
      { scope: second, owner: Symbol("second-feedback") },
    ]);

    await userEvent.click(screen.getAllByRole("button", { name: "Request complete" })[0]!);
    act(() => {
      second.active = false;
      actionsByScope.get(second.id)?.retirePendingDecisions(second);
      actionsByScope.get(second.id)?.resolvePolicy("complete_children");
    });

    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(actionsByScope.get(first.id)?.pendingTask).toBe(parent);
    await act(async () => actionsByScope.get(first.id)?.resolvePolicy("complete_children"));
    expect(mockedApi.completeTask).toHaveBeenCalledTimes(1);
    expect(actionsByScope.get(first.id)?.pendingTask).toBeNull();
  });

  it("does not resolve a scoped pending decision through a null capability", async () => {
    const scope = { id: Symbol("origin-view"), active: true };
    actionsByScope = new Map();
    unscopedActions.current = null;
    render(
      <>
        <Scope scope={scope} owner={Symbol("origin-feedback")} />
        <UnscopedResolver />
      </>,
      { wrapper: TestWrapper },
    );

    await userEvent.click(screen.getByRole("button", { name: "Request complete" }));
    await userEvent.click(screen.getByRole("button", { name: "Resolve without view capability" }));

    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(actionsByScope.get(scope.id)?.pendingTask).toBe(parent);

    await act(async () => actionsByScope.get(scope.id)?.resolvePolicy("complete_children"));
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
    expect(getUnscopedActions()?.pendingTask).toBeNull();
  });

  it("rejects completion requests made after the originating view becomes unavailable", async () => {
    const scope = { id: Symbol("view"), active: false };
    renderScopes([{ scope, owner: Symbol("feedback") }]);

    act(() => actionsByScope.get(scope.id)?.requestToggle(parent));
    await expect(
      actionsByScope.get(scope.id)!.complete(parent, undefined, undefined, true),
    ).rejects.toThrow("Bitte aktualisiere die Ansicht, bevor du diese Aufgabe abschließt.");

    expect(actionsByScope.get(scope.id)?.pendingTask).toBeNull();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });
});
