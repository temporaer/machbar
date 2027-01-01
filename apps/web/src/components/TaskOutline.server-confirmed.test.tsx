import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "../test/testUtils";
import { TaskOutline } from "./TaskOutline";
import { InteractiveWorkItemView } from "./InteractiveWorkItemView";
import { api } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { makeTask } from "../test/fixtures";
import {
  ChildPolicyOwnerProvider, TaskCommandEligibilityProvider, useChildPolicyOwner,
  useTaskActions, useTaskCommandEligibility,
} from "../lib/useTaskActions";
import type { Task } from "@machbar/shared";
import { useState } from "react";

vi.mock("../lib/api", () => ({ api: {
  getMembers: vi.fn().mockResolvedValue([]), getTags: vi.fn().mockResolvedValue([]),
  searchTasks: vi.fn(), completeTask: vi.fn(),
} }));
const mockedApi = vi.mocked(api, true);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function CompiledSection() {
  const { data } = useAsync(() => api.searchTasks({}), []);
  return <TaskOutline tasks={data ?? []} emptyMessage="Empty server view" />;
}

function BorrowedScope() {
  const scope = useTaskCommandEligibility();
  const [open, setOpen] = useState(true);
  return <>
    <button onClick={() => setOpen(false)}>Close borrowed workflow</button>
    {open && <TaskCommandEligibilityProvider scope={scope}><span>Borrowed workflow</span></TaskCommandEligibilityProvider>}
  </>;
}

function BorrowedDecision({ task }: { task: Task }) {
  const actions = useTaskActions();
  const owner = useChildPolicyOwner();
  return <>
    <button onClick={() => void actions.complete(task)}>Request borrowed decision</button>
    {actions.pendingDecisionOwner === owner && actions.pendingTask && <span>Borrowed decision ready</span>}
  </>;
}

describe("server-confirmed compiled task rows", () => {
  beforeEach(() => { vi.clearAllMocks(); window.localStorage.clear(); });
  it("keeps server content pending, then removes a completed row on refetch without a timer", async () => {
    const task = makeTask({ title: "Server row" });
    mockedApi.searchTasks.mockResolvedValueOnce([task]).mockResolvedValue([]);
    let confirm!: (value: typeof task) => void;
    mockedApi.completeTask.mockImplementation(() => new Promise(resolve => { confirm = resolve; }));
    renderWithProviders(<CompiledSection />);
    await screen.findByText(task.title);
    fireEvent.click(screen.getByRole("button", { name: "Erledigt" }));
    expect(screen.getByText(task.title)).not.toHaveClass("done");
    expect(screen.getByRole("button", { name: "Erledigt" })).toBeDisabled();
    await act(async () => { confirm({ ...task, status: "done", revision: 2 }); });
    await screen.findByText("Empty server view");
    expect(screen.queryByText(task.title)).not.toBeInTheDocument();
  });
  it("keeps the authoritative row and shows the rejection without refetching on network failure", async () => {
    const task = makeTask({ title: "Unchanged server row" });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.completeTask.mockRejectedValue(new Error("Network failed"));
    renderWithProviders(<CompiledSection />);
    await screen.findByText(task.title);
    fireEvent.click(screen.getByRole("button", { name: "Erledigt" }));
    await screen.findByText("Network failed");
    expect(screen.getByText(task.title)).not.toHaveClass("done");
    await waitFor(() => expect(screen.getByRole("button", { name: "Erledigt" })).toBeEnabled());
    expect(mockedApi.searchTasks).toHaveBeenCalledTimes(1);
  });

  it("uses the authorized command tree when the visible outline is pruned", async () => {
    const child = makeTask({ id: 9202, title: "Hidden open child", parentTaskId: 9201 });
    const parent = makeTask({
      id: 9201,
      title: "Visible parent",
      children: [child],
    });
    const visibleParent = { ...parent, children: [] };
    const commandTasks = new Map([[parent.id, parent]]);

    renderWithProviders(
      <InteractiveWorkItemView
        accessResource={{ type: "view", key: "pruned-outline" }}
        enabled
        readUnavailable={false}
        visibleTasks={[visibleParent]}
        commandTasks={commandTasks}
      >
        <TaskOutline
          tasks={[visibleParent]}
          emptyMessage="Empty server view"
        />
      </InteractiveWorkItemView>,
    );
    const row = (await screen.findByText(parent.title)).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);

    expect(await screen.findByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    })).toBeVisible();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("retires a server-required decision when the authorized task revision changes", async () => {
    const parent = makeTask({ id: 9211, title: "Pruned decision parent" });
    const accessResource = { type: "view" as const, key: "revision-bound-pruned-outline" };
    mockedApi.completeTask.mockRejectedValueOnce(Object.assign(
      new Error("Policy required"),
      {
        status: 409,
        code: "descendants_policy_required",
        details: { taskId: parent.id, transition: "complete", openChildrenCount: 1 },
      },
    ));
    const renderView = (task: typeof parent) => (
      <InteractiveWorkItemView
        accessResource={accessResource}
        enabled
        readUnavailable={false}
        visibleTasks={[task]}
        commandTasks={new Map([[task.id, task]])}
      >
        <TaskOutline tasks={[task]} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>
    );
    const view = renderWithProviders(renderView(parent));
    const row = (await screen.findByText(parent.title)).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);

    expect(await screen.findByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    })).toBeVisible();
    expect(mockedApi.completeTask).toHaveBeenCalledWith(
      parent.id,
      undefined,
      undefined,
      parent.revision,
    );

    view.rerender(renderView({ ...parent, revision: parent.revision + 1 }));
    await waitFor(() => expect(screen.queryByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    })).not.toBeInTheDocument());
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
  });

  it("does not let a late conflict replace the newer decision in the mounted view", async () => {
    const first = makeTask({ id: 9221, title: "First parent", children: [
      makeTask({ id: 9222, title: "First child", parentTaskId: 9221 }),
    ] });
    const second = makeTask({ id: 9231, title: "Second parent", children: [
      makeTask({ id: 9232, title: "Second child", parentTaskId: 9231 }),
    ] });
    const firstWrite = deferred<typeof first>();
    const secondWrite = deferred<typeof second>();
    mockedApi.completeTask.mockImplementation((id) =>
      id === first.id ? firstWrite.promise : secondWrite.promise,
    );
    const visible = [first, second].map(task => ({ ...task, children: [] }));
    renderWithProviders(
      <InteractiveWorkItemView
        accessResource={{ type: "view", key: "late-conflict-view" }}
        enabled
        readUnavailable={false}
        visibleTasks={visible}
        commandTasks={new Map([[first.id, visible[0]!], [second.id, visible[1]!]])}
      >
        <TaskOutline tasks={visible} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>,
    );
    const firstRow = screen.getByText(first.title).closest("li")!;
    const secondRow = screen.getByText(second.title).closest("li")!;
    fireEvent.click(firstRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    fireEvent.click(secondRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(2));

    await act(async () => secondWrite.reject(Object.assign(new Error("Policy required"), {
      status: 409,
      code: "descendants_policy_required",
      details: { taskId: second.id, transition: "complete", openChildrenCount: 1 },
    })));
    const dialog = await screen.findByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    });
    expect(within(dialog).getByText(second.title)).toBeVisible();
    await act(async () => firstWrite.reject(Object.assign(new Error("Policy required"), {
      status: 409,
      code: "descendants_policy_required",
      details: { taskId: first.id, transition: "complete", openChildrenCount: 1 },
    })));

    expect(within(dialog).getByText(second.title)).toBeVisible();
    expect(within(dialog).queryByText(first.title)).not.toBeInTheDocument();
    expect(within(firstRow).queryByText("Policy required")).not.toBeInTheDocument();
    expect(mockedApi.completeTask).toHaveBeenCalledTimes(2);
  });

  it("keeps an unrelated in-flight decision eligible when another task completes", async () => {
    const firstWithChild = makeTask({ id: 9235, title: "Delayed parent", children: [
      makeTask({ id: 9237, title: "Hidden delayed child", parentTaskId: 9235 }),
    ] });
    const first = { ...firstWithChild, children: [] };
    const second = makeTask({ id: 9236, title: "Independent task" });
    const firstWrite = deferred<typeof first>();
    mockedApi.completeTask.mockImplementation((id) =>
      id === first.id ? firstWrite.promise : Promise.resolve({ ...second, status: "done", revision: 2 }),
    );
    const visible = [first, second];
    renderWithProviders(
      <InteractiveWorkItemView
        accessResource={{ type: "view", key: "independent-commands-view" }}
        enabled
        readUnavailable={false}
        visibleTasks={visible}
        commandTasks={new Map(visible.map(task => [task.id, task]))}
      >
        <TaskOutline tasks={visible} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>,
    );
    const firstRow = (await screen.findByText(first.title)).closest("li")!;
    const secondRow = screen.getByText(second.title).closest("li")!;
    fireEvent.click(firstRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    fireEvent.click(secondRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(2));
    await act(async () => firstWrite.reject(Object.assign(new Error("Policy required"), {
      status: 409,
      code: "descendants_policy_required",
      details: { taskId: first.id, transition: "complete", openChildrenCount: 1 },
    })));

    const dialog = await screen.findByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    });
    expect(within(dialog).getByText(first.title)).toBeVisible();
    expect(mockedApi.completeTask).toHaveBeenCalledTimes(2);
  });

  it("disables policy choices while their explicit mutation is pending", async () => {
    const task = makeTask({ id: 9238, title: "Pending policy parent" });
    const write = deferred<typeof task>();
    mockedApi.completeTask
      .mockRejectedValueOnce(Object.assign(new Error("Policy required"), {
        status: 409,
        code: "descendants_policy_required",
        details: { taskId: task.id, transition: "complete", openChildrenCount: 1 },
      }))
      .mockReturnValueOnce(write.promise);
    renderWithProviders(
      <InteractiveWorkItemView
        accessResource={{ type: "view", key: "pending-policy-write" }}
        enabled
        readUnavailable={false}
        visibleTasks={[task]}
        commandTasks={new Map([[task.id, task]])}
      >
        <TaskOutline tasks={[task]} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>,
    );
    const row = (await screen.findByText(task.title)).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const dialog = await screen.findByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Teilaufgaben ebenfalls erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(2));
    expect(within(dialog).getByRole("button", { name: /Teilaufgaben ebenfalls erledigen/ })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: /^Abbrechen$/ })).toBeDisabled();

    await act(async () => write.resolve({ ...task, status: "done", revision: 2 }));
    await waitFor(() => expect(screen.queryByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    })).not.toBeInTheDocument());
  });

  it("shows a transient policy failure in the mounted view and retries the captured revision", async () => {
    const child = makeTask({ id: 9240, parentTaskId: 9239 });
    const task = makeTask({ id: 9239, title: "Retry policy parent", revision: 7, children: [child] });
    mockedApi.completeTask.mockRejectedValueOnce(new Error("Temporary policy failure"))
      .mockResolvedValueOnce({ ...task, revision: 8, status: "done" });
    renderWithProviders(
      <InteractiveWorkItemView
        accessResource={{ type: "view", key: "policy-retry" }}
        enabled readUnavailable={false} visibleTasks={[task]}
        commandTasks={new Map([[task.id, task]])}
      >
        <TaskOutline tasks={[task]} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>,
    );
    fireEvent.click(screen.getByText(task.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const dialog = await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    fireEvent.click(within(dialog).getByRole("button", { name: /Teilaufgaben ebenfalls erledigen/ }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Temporary policy failure");
    fireEvent.click(within(dialog).getByRole("button", { name: /Teilaufgaben ebenfalls erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.completeTask).toHaveBeenNthCalledWith(1, task.id, "complete_children", undefined, 7);
    expect(mockedApi.completeTask).toHaveBeenNthCalledWith(2, task.id, "complete_children", undefined, 7);
  });

  it("retires an in-flight conflict when the mounted view interaction is replaced", async () => {
    const task = makeTask({ id: 9241, title: "Retired parent" });
    const write = deferred<typeof task>();
    mockedApi.completeTask.mockReturnValue(write.promise);
    const renderView = (interactionKey: string) => (
      <InteractiveWorkItemView
        accessResource={{ type: "view", key: "replaced-interaction" }}
        enabled
        readUnavailable={false}
        interactionKey={interactionKey}
        visibleTasks={[task]}
        commandTasks={new Map([[task.id, task]])}
      >
        <TaskOutline tasks={[task]} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>
    );
    const view = renderWithProviders(renderView("first"));
    const row = (await screen.findByText(task.title)).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());

    view.rerender(renderView("replacement"));
    await act(async () => write.reject(Object.assign(new Error("Policy required"), {
      status: 409,
      code: "descendants_policy_required",
      details: { taskId: task.id, transition: "complete", openChildrenCount: 1 },
    })));

    expect(screen.queryByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    })).not.toBeInTheDocument();
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
  });

  it("preserves a held view decision when an unrelated borrower closes", async () => {
    const task = makeTask({ id: 9245, title: "Borrowed scope parent" });
    const write = deferred<typeof task>();
    mockedApi.completeTask.mockReturnValue(write.promise);
    renderWithProviders(
      <InteractiveWorkItemView accessResource={{ type: "view", key: "borrowed-scope" }}
        enabled readUnavailable={false} visibleTasks={[task]} commandTasks={new Map([[task.id, task]])}>
        <TaskOutline tasks={[task]} emptyMessage="Empty server view" />
        <BorrowedScope />
      </InteractiveWorkItemView>,
    );
    fireEvent.click(screen.getByText(task.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Close borrowed workflow" }));
    await act(async () => write.reject(Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required",
      details: { taskId: task.id, transition: "complete", openChildrenCount: 1 },
    })));
    expect(await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeVisible();
  });

  it.each(["selection", "descendants"] as const)("does not revive a held view decision after a temporary %s change", async change => {
    const task = makeTask({ id: 9246, title: "Departing parent" });
    const write = deferred<typeof task>();
    mockedApi.completeTask.mockReturnValue(write.promise);
    const resource = { type: "view" as const, key: "departing-task" };
    const renderView = (unchanged: boolean) => {
      const visible = unchanged || change === "descendants";
      const current = unchanged || change === "selection" ? task :
        { ...task, children: [makeTask({ id: 9247, parentTaskId: task.id })] };
      return (
      <InteractiveWorkItemView accessResource={resource} enabled readUnavailable={false}
        visibleTasks={visible ? [task] : []} commandTasks={new Map([[task.id, current]])}>
        <TaskOutline tasks={visible ? [task] : []} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>
      );
    };
    const view = renderWithProviders(renderView(true));
    fireEvent.click(screen.getByText(task.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    view.rerender(renderView(false));
    view.rerender(renderView(true));
    await act(async () => write.reject(Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required",
      details: { taskId: task.id, transition: "complete", openChildrenCount: 1 },
    })));
    expect(screen.queryByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).not.toBeInTheDocument();
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
  });

  it("preserves another task's held decision when a row departs", async () => {
    const first = makeTask({ id: 9247, title: "Departing row" });
    const second = makeTask({ id: 9248, title: "Remaining row" });
    const firstWrite = deferred<typeof first>();
    const secondWrite = deferred<typeof second>();
    mockedApi.completeTask.mockImplementation(id => id === first.id ? firstWrite.promise : secondWrite.promise);
    const resource = { type: "view" as const, key: "independent-departure" };
    const renderView = (tasks: typeof first[]) => (
      <InteractiveWorkItemView accessResource={resource} enabled readUnavailable={false}
        visibleTasks={tasks} commandTasks={new Map(tasks.map(task => [task.id, task]))}>
        <TaskOutline tasks={tasks} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>
    );
    const view = renderWithProviders(renderView([first, second]));
    for (const task of [first, second]) {
      fireEvent.click(screen.getByText(task.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    }
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(2));
    view.rerender(renderView([second]));
    await act(async () => firstWrite.reject(Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required",
      details: { taskId: first.id, transition: "complete", openChildrenCount: 1 },
    })));
    await act(async () => secondWrite.reject(Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required",
      details: { taskId: second.id, transition: "complete", openChildrenCount: 1 },
    })));
    const dialog = await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    expect(within(dialog).getByText(second.title)).toBeVisible();
    expect(within(dialog).queryByText(first.title)).not.toBeInTheDocument();
  });

  it("preserves another owner's held decision for the same task when a view prompt becomes stale", async () => {
    const task = makeTask({ id: 9250, title: "Shared parent", children: [
      makeTask({ id: 9252, parentTaskId: 9250 }),
    ] });
    const write = deferred<typeof task>();
    mockedApi.completeTask.mockReturnValue(write.promise);
    const resource = { type: "view" as const, key: "shared-task-owners" };
    const owner = Symbol("borrowed-opening");
    const renderView = (current: typeof task) => (
      <InteractiveWorkItemView accessResource={resource} enabled readUnavailable={false}
        visibleTasks={[current]} commandTasks={new Map([[current.id, current]])}>
        <TaskOutline tasks={[current]} emptyMessage="Empty server view" />
        <ChildPolicyOwnerProvider owner={owner}><BorrowedDecision task={task} /></ChildPolicyOwnerProvider>
      </InteractiveWorkItemView>
    );
    const view = renderWithProviders(renderView(task));
    fireEvent.click(screen.getByText(task.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeVisible();
    fireEvent.click(screen.getByText("Request borrowed decision"));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    view.rerender(renderView({ ...task, revision: task.revision + 1 }));
    await act(async () => write.reject(Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required",
      details: { taskId: task.id, transition: "complete", openChildrenCount: 1 },
    })));
    expect(await screen.findByText("Borrowed decision ready")).toBeVisible();
  });

  it("retires a held decision when its owning view unmounts", async () => {
    const task = makeTask({ id: 9249, title: "Unmounted view parent" });
    const write = deferred<typeof task>();
    mockedApi.completeTask.mockReturnValue(write.promise);
    const resource = { type: "view" as const, key: "unmounted-view" };
    const renderView = () => (
      <InteractiveWorkItemView accessResource={resource} enabled readUnavailable={false}
        visibleTasks={[task]} commandTasks={new Map([[task.id, task]])}>
        <TaskOutline tasks={[task]} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>
    );
    const view = renderWithProviders(renderView());
    fireEvent.click(screen.getByText(task.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    view.rerender(<div>View closed</div>);
    view.rerender(renderView());
    await act(async () => write.reject(Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required",
      details: { taskId: task.id, transition: "complete", openChildrenCount: 1 },
    })));
    expect(screen.queryByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).not.toBeInTheDocument();
  });

  it("does not revive an in-flight decision after the view is denied and recovered", async () => {
    const task = makeTask({ id: 9251, title: "Access-retired parent" });
    const write = deferred<typeof task>();
    mockedApi.completeTask.mockReturnValue(write.promise);
    const renderView = (enabled: boolean, readUnavailable: boolean) => (
      <InteractiveWorkItemView
        accessResource={{ type: "view", key: "denied-and-recovered-view" }}
        enabled={enabled}
        readUnavailable={readUnavailable}
        visibleTasks={[task]}
        commandTasks={new Map([[task.id, task]])}
      >
        <TaskOutline tasks={[task]} emptyMessage="Empty server view" />
      </InteractiveWorkItemView>
    );
    const view = renderWithProviders(renderView(true, false));
    const row = (await screen.findByText(task.title)).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());

    view.rerender(renderView(false, true));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    view.rerender(renderView(true, false));
    await act(async () => write.reject(Object.assign(new Error("Policy required"), {
      status: 409,
      code: "descendants_policy_required",
      details: { taskId: task.id, transition: "complete", openChildrenCount: 1 },
    })));

    expect(screen.queryByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    })).not.toBeInTheDocument();
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
  });
});
