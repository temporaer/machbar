import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "../test/testUtils";
import { TaskOutline } from "./TaskOutline";
import { InteractiveWorkItemView } from "./InteractiveWorkItemView";
import { api } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { makeTask } from "../test/fixtures";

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
    expect(mockedApi.completeTask).toHaveBeenCalledTimes(2);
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
});
