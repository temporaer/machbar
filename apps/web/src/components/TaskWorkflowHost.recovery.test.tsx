import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@machbar/shared";
import { ApiError, api } from "../lib/api";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { useRefresh } from "../lib/refresh";
import { renderWithProviders } from "../test/testUtils";
import { makeCriterion, makeMember, makeTask } from "../test/fixtures";
import { TaskWorkflowHost } from "./TaskWorkflowHost";
import { TaskCommandEligibilityProvider } from "../lib/useTaskActions";

function Controls() {
  const workflow = useTaskWorkflow();
  const refresh = useRefresh();
  return <>
    <button onClick={() => workflow.open("completeWithCriteria", 731)}>Open completion</button>
    <button onClick={() => workflow.open("priority", 731)}>Open priority</button>
    <button onClick={() => workflow.open("split", 731)}>Open split</button>
    <button onClick={refresh.bump}>Refresh task</button>
    <TaskWorkflowHost />
  </>;
}

function detail(revision = 1) {
  return makeTask({
    id: 731,
    title: "Protected task title",
    revision,
    acceptanceCriteria: [makeCriterion({ id: 71, text: "Protected criterion" })],
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("TaskWorkflowHost opening recovery", () => {
  beforeEach(() => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    vi.spyOn(api, "getMembers").mockResolvedValue([makeMember({ id: 1 })]);
    vi.spyOn(api, "getAuthStatus").mockResolvedValue({ enabled: false, authenticated: false, member: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it.each([403, 404])("ends private priority mutation %s even when subsequent reads remain authorized", async (status) => {
    vi.spyOn(api, "getTask").mockResolvedValue(detail());
    vi.spyOn(api, "updateTask").mockRejectedValue(new ApiError(status, "Denied"));
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open priority" }));
    await user.click(await screen.findByRole("button", { name: "2" }));
    await waitFor(() => expect(screen.getByRole("dialog")).not.toHaveTextContent("Protected"));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.queryByRole("button", { name: "2" })).not.toBeInTheDocument();
  });

  it.each(["read", "write"] as const)("discards persisted split rows on denied %s and starts a fresh opening empty", async (boundary) => {
    const getTask = vi.spyOn(api, "getTask").mockResolvedValue(detail());
    if (boundary === "read") {
      sessionStorage.setItem("machbar:steps:task-731-member-1", JSON.stringify([{ title: "Protected saved draft" }]));
      getTask.mockRejectedValueOnce(new ApiError(403, "Denied"));
    }
    vi.spyOn(api, "createTaskStepBatchForTask").mockRejectedValue(new ApiError(403, "Denied"));
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open split" }));
    if (boundary === "write") {
      await user.type(await screen.findByPlaceholderText("Schritt …"), "Protected saved draft");
      await user.click(screen.getByRole("button", { name: "1 Teilaufgabe anlegen" }));
    }
    await screen.findByRole("alert");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("Protected");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(sessionStorage.getItem("machbar:steps:task-731-member-1")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open split" }));
    expect(await screen.findByPlaceholderText("Schritt …")).toHaveValue("");
  });

  it("does not let an obsolete denied split delete the replacement opening's persisted draft", async () => {
    const command = deferred<Awaited<ReturnType<typeof api.createTaskStepBatchForTask>>>();
    vi.spyOn(api, "getTask").mockResolvedValue(detail());
    vi.spyOn(api, "createTaskStepBatchForTask").mockReturnValue(command.promise);
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open split" }));
    await user.type(await screen.findByPlaceholderText("Schritt …"), "Old pending draft");
    await user.click(screen.getByRole("button", { name: "1 Teilaufgabe anlegen" }));
    await user.click(screen.getByRole("button", { name: "Open split" }));
    const input = (await screen.findAllByPlaceholderText("Schritt …"))[0]!;
    await user.clear(input);
    await user.type(input, "Replacement draft");
    await act(async () => command.reject(new ApiError(403, "Obsolete denial")));
    expect(input).toHaveValue("Replacement draft");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(sessionStorage.getItem("machbar:steps:task-731-member-1")).toContain("Replacement draft");
  });

  it.each([403, 404])("removes protected task fields after refresh %s and discards local completion choices", async (status) => {
    vi.spyOn(api, "getTask")
      .mockResolvedValueOnce(detail())
      .mockRejectedValueOnce(new ApiError(status, "Denied"))
      .mockResolvedValue(detail(2));
    const complete = vi.spyOn(api, "completeTask");
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    await user.click(await screen.findByRole("checkbox", { name: "Protected criterion" }));
    await user.click(screen.getByRole("button", { name: "Refresh task" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("Protected");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Erneut versuchen" })).not.toBeInTheDocument();
    expect(complete).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    expect(await screen.findByRole("checkbox", { name: "Protected criterion" })).not.toBeChecked();
  });

  it.each([403, 404])("removes protected task fields after completion mutation %s", async (status) => {
    vi.spyOn(api, "getTask").mockResolvedValue(detail());
    vi.spyOn(api, "completeTask").mockRejectedValue(new ApiError(status, "Denied"));
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    await user.click(await screen.findByRole("checkbox", { name: "Protected criterion" }));
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("Protected");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("preserves local choices on ordinary refresh failure but not a replacement opening of the same task", async () => {
    vi.spyOn(api, "getTask")
      .mockResolvedValueOnce(detail())
      .mockRejectedValueOnce(new ApiError(503, "Offline"))
      .mockResolvedValue(detail(2));
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    await user.click(await screen.findByRole("checkbox", { name: "Protected criterion" }));
    await user.click(screen.getByRole("button", { name: "Refresh task" }));
    expect(screen.getByRole("checkbox")).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    expect(await screen.findByRole("checkbox", { name: "Protected criterion" })).not.toBeChecked();
  });

  it("resets stale compound completion decisions and requires reconfirmation against fresh requirements", async () => {
    const freshRead = deferred<Task>();
    vi.spyOn(api, "getTask").mockResolvedValueOnce(detail()).mockReturnValueOnce(freshRead.promise).mockResolvedValue(detail(3));
    const complete = vi.spyOn(api, "completeTask").mockRejectedValue(new ApiError(409, "Stale", "stale_write_conflict"));
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    await user.click(await screen.findByRole("checkbox", { name: "Protected criterion" }));
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));
    expect(complete).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("checkbox")).not.toBeInTheDocument());
    expect(complete).toHaveBeenCalledTimes(1);
    await act(async () => freshRead.resolve(detail(3)));
    expect(await screen.findByRole("checkbox", { name: "Protected criterion" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Aufgabe abschließen" })).toBeDisabled();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("preserves checks but requires a new policy after the descendant tree changes", async () => {
    const initial = { ...detail(), children: [makeTask({ id: 733, parentTaskId: 731 })] };
    const read = vi.spyOn(api, "getTask").mockResolvedValue(initial);
    const complete = vi.spyOn(api, "completeTask");
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    await user.click(await screen.findByRole("checkbox", { name: "Protected criterion" }));
    const submit = screen.getByRole("button", { name: "Aufgabe abschließen" });
    expect(submit).toBeDisabled();
    const choice = screen.getByRole("radio", { name: /Teilaufgaben ebenfalls erledigen/ });
    await user.click(choice);
    expect(submit).toBeEnabled();
    read.mockResolvedValue({ ...initial, children: [makeTask({ id: 734, parentTaskId: 731 })] });
    await user.click(screen.getByRole("button", { name: "Refresh task" }));
    await waitFor(() => expect(choice).not.toBeChecked());
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(submit).toBeDisabled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps stale continuation feedback visible while requiring fresh criteria confirmation", async () => {
    vi.spyOn(api, "getTask").mockResolvedValueOnce(detail()).mockResolvedValue(detail(2));
    const complete = vi.spyOn(api, "completeTask")
      .mockRejectedValueOnce(new ApiError(409, "Policy required", "descendants_policy_required", {
        taskId: 731, transition: "complete", openChildrenCount: 1,
      }))
      .mockRejectedValueOnce(new ApiError(409, "Stale", "stale_write_conflict"));
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    await user.click(await screen.findByRole("checkbox", { name: "Protected criterion" }));
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));
    await user.click(await screen.findByRole("button", { name: /Teilaufgaben ebenfalls erledigen/ }));
    await waitFor(() => expect(screen.getByRole("checkbox")).not.toBeChecked());
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("button", { name: "Aufgabe abschließen" })).toBeDisabled();
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("keeps checked criteria and resolves a server-required child policy in the current workflow", async () => {
    const withChild = {
      ...detail(),
      children: [makeTask({ id: 732, parentTaskId: 731, title: "New open child" })],
    };
    vi.spyOn(api, "getTask").mockResolvedValueOnce(detail()).mockResolvedValue(withChild);
    const complete = vi.spyOn(api, "completeTask")
      .mockRejectedValueOnce(new ApiError(409, "Policy required", "descendants_policy_required", {
        taskId: 731,
        transition: "complete",
        openChildrenCount: 1,
      }))
      .mockResolvedValueOnce({ ...withChild, status: "done", revision: 2 });
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    const checkbox = await screen.findByRole("checkbox", { name: "Protected criterion" });
    await user.click(checkbox);
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));

    const policy = await screen.findByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    });
    expect(checkbox).toBeChecked();
    expect(document.querySelector('[aria-labelledby="complete-with-criteria-title"]')).toBeInTheDocument();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(731, undefined, undefined, 1, [71]);

    await user.click(within(policy).getByRole("button", { name: /Teilaufgaben ebenfalls erledigen/ }));
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    expect(complete).toHaveBeenLastCalledWith(731, "complete_children", undefined, 1, [71]);
    await waitFor(() => expect(screen.queryByRole("dialog", {
      name: /Protected task title/,
    })).not.toBeInTheDocument());
  });

  it("keeps criteria checks after dismissing the required child-policy decision", async () => {
    const withChild = {
      ...detail(),
      children: [makeTask({ id: 733, parentTaskId: 731, title: "New open child" })],
    };
    vi.spyOn(api, "getTask").mockResolvedValueOnce(detail()).mockResolvedValue(withChild);
    const complete = vi.spyOn(api, "completeTask").mockRejectedValueOnce(new ApiError(
      409,
      "Policy required",
      "descendants_policy_required",
      { taskId: 731, transition: "complete", openChildrenCount: 1 },
    ));
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    const checkbox = await screen.findByRole("checkbox", { name: "Protected criterion" });
    await user.click(checkbox);
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));
    const policy = await screen.findByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    });
    await user.click(within(policy).getByRole("button", { name: "Abbrechen" }));

    expect(screen.getByRole("dialog", { name: /Protected task title/ })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Protected criterion" })).toBeChecked();
    expect(complete).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledWith(731, undefined, undefined, 1, [71]);
  });

  it("keeps criteria and the policy choice available when the explicit continuation fails", async () => {
    const withChild = {
      ...detail(),
      children: [makeTask({ id: 734, parentTaskId: 731, title: "New open child" })],
    };
    vi.spyOn(api, "getTask").mockResolvedValue(detail());
    const complete = vi.spyOn(api, "completeTask")
      .mockRejectedValueOnce(new ApiError(409, "Policy required", "descendants_policy_required", {
        taskId: 731,
        transition: "complete",
        openChildrenCount: 1,
      }))
      .mockRejectedValueOnce(new Error("Network failed"))
      .mockResolvedValueOnce({ ...withChild, status: "done", revision: 2 });
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    const checkbox = await screen.findByRole("checkbox", { name: "Protected criterion" });
    await user.click(checkbox);
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));
    const prompt = await screen.findByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    });

    await user.click(within(prompt).getByRole("button", { name: /Teilaufgaben ebenfalls erledigen/ }));
    expect(await within(prompt).findByRole("alert")).toHaveTextContent("Network failed");
    expect(prompt).toBeInTheDocument();
    expect(checkbox).toBeChecked();
    expect(complete).toHaveBeenNthCalledWith(1, 731, undefined, undefined, 1, [71]);
    expect(complete).toHaveBeenNthCalledWith(2, 731, "complete_children", undefined, 1, [71]);

    await user.click(within(prompt).getByRole("button", { name: /Teilaufgaben ebenfalls erledigen/ }));
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(3));
    expect(complete).toHaveBeenLastCalledWith(731, "complete_children", undefined, 1, [71]);
    await waitFor(() => expect(screen.queryByRole("dialog", {
      name: /Protected task title/,
    })).not.toBeInTheDocument());
  });

  it("keeps checked criteria when the originating view becomes unavailable", async () => {
    const scope = { id: Symbol("review-view"), active: true };
    vi.spyOn(api, "getTask").mockResolvedValue(detail());
    const complete = vi.spyOn(api, "completeTask");
    renderWithProviders(
      <TaskCommandEligibilityProvider scope={scope}>
        <Controls />
      </TaskCommandEligibilityProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    const checkbox = await screen.findByRole("checkbox", { name: "Protected criterion" });
    await user.click(checkbox);
    scope.active = false;
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));

    expect(complete).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "Protected criterion" })).toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Bitte aktualisiere die Ansicht, bevor du diese Aufgabe abschließt.",
    );
  });

  it("does not let a delayed completion close a replacement opening of the same task", async () => {
    const command = deferred<Task>();
    vi.spyOn(api, "getTask").mockResolvedValue(detail());
    vi.spyOn(api, "completeTask").mockReturnValue(command.promise);
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    await user.click(await screen.findByRole("checkbox", { name: "Protected criterion" }));
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    const checkbox = await screen.findByRole("checkbox", { name: "Protected criterion" });
    await act(async () => command.resolve(makeTask({ id: 731, status: "done" })));
    expect(checkbox).toBeInTheDocument();
    expect(checkbox).not.toBeChecked();
  });

  it("does not publish a required policy decision after its workflow opening is replaced", async () => {
    const command = deferred<Task>();
    vi.spyOn(api, "getTask").mockResolvedValue(detail());
    vi.spyOn(api, "completeTask").mockReturnValue(command.promise);
    renderWithProviders(<Controls />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open completion" }));
    await user.click(await screen.findByRole("checkbox", { name: "Protected criterion" }));
    await user.click(screen.getByRole("button", { name: "Aufgabe abschließen" }));
    await waitFor(() => expect(api.completeTask).toHaveBeenCalledOnce());

    await user.click(screen.getByRole("button", { name: "Open priority" }));
    await screen.findByRole("dialog", { name: /Protected task title/ });
    await act(async () => command.reject(new ApiError(
      409,
      "Policy required",
      "descendants_policy_required",
      { taskId: 731, transition: "complete", openChildrenCount: 1 },
    )));

    expect(screen.getByRole("dialog", { name: /Protected task title/ })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    })).not.toBeInTheDocument();
    expect(api.completeTask).toHaveBeenCalledOnce();
  });
});
