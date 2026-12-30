import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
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
});
