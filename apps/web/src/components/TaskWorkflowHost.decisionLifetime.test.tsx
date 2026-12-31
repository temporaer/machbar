import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Task } from "@machbar/shared";
import { ApiError, api } from "../lib/api";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { renderWithProviders } from "../test/testUtils";
import { makeMember, makeTask } from "../test/fixtures";
import { InteractiveWorkItemView } from "./InteractiveWorkItemView";
import { TaskOutline } from "./TaskOutline";
import { TaskWorkflowHost } from "./TaskWorkflowHost";

function BorrowedWorkflowControls() {
  const workflow = useTaskWorkflow();
  return <>
    <button onClick={() => workflow.open("priority", 733)}>Open borrowed priority</button>
    <button onClick={workflow.close}>Close borrowed priority</button>
    <TaskWorkflowHost />
  </>;
}

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

it("keeps an unrelated view attempt alive when a borrowed workflow closes", async () => {
  window.localStorage.setItem("machbar:identity-member-id", "1");
  vi.spyOn(api, "getMembers").mockResolvedValue([makeMember({ id: 1 })]);
  vi.spyOn(api, "getAuthStatus").mockResolvedValue({ enabled: false, authenticated: false, member: null });
  vi.spyOn(api, "getTask").mockResolvedValue(makeTask({ id: 733, title: "Borrowed workflow task" }));
  const task = makeTask({ id: 732, title: "View parent" });
  let reject!: (reason: unknown) => void;
  const complete = vi.spyOn(api, "completeTask").mockReturnValue(new Promise<Task>((_, fail) => { reject = fail; }));
  renderWithProviders(
    <InteractiveWorkItemView accessResource={{ type: "view", key: "workflow-borrower" }}
      enabled readUnavailable={false} visibleTasks={[task]} commandTasks={new Map([[task.id, task]])}>
      <TaskOutline tasks={[task]} emptyMessage="Empty server view" />
      <BorrowedWorkflowControls />
    </InteractiveWorkItemView>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByText(task.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
  await waitFor(() => expect(complete).toHaveBeenCalledOnce());
  await user.click(screen.getByRole("button", { name: "Open borrowed priority" }));
  await screen.findByRole("dialog", { name: /Borrowed workflow task/ });
  await user.click(screen.getByRole("button", { name: "Close borrowed priority" }));
  await act(async () => reject(new ApiError(409, "Policy required", "descendants_policy_required", {
    taskId: task.id, transition: "complete", openChildrenCount: 1,
  })));
  const prompt = await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  expect(within(prompt).getByText(task.title)).toBeVisible();
  expect(complete).toHaveBeenCalledOnce();
});
