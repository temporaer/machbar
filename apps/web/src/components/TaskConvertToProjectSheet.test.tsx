import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { de as strings } from "../i18n/de";
import { makeMember, makeProject, makeTask } from "../test/fixtures";
import { renderWithProviders } from "../test/testUtils";
import { TaskConvertToProjectSheet } from "./TaskConvertToProjectSheet";

vi.mock("../lib/api", () => ({
  api: {
    convertTaskToStory: vi.fn(),
    getTask: vi.fn(),
    getMembers: vi.fn(),
    createTask: vi.fn(),
    createTaskStepBatchForProject: vi.fn(),
    getProject: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);

describe("TaskConvertToProjectSheet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.convertTaskToStory.mockResolvedValue(makeProject({ id: 42, title: "Vorhaben" }));
    mockedApi.getTask.mockImplementation(() => new Promise(() => {}));
    mockedApi.getMembers.mockResolvedValue([]);
    mockedApi.getProject.mockResolvedValue({ ...makeProject({ id: 42, title: "Vorhaben" }), tasks: [] });
    mockedApi.createTask.mockResolvedValue(makeTask());
    mockedApi.createTaskStepBatchForProject.mockResolvedValue({ tasks: [], project: makeProject() });
  });

  it("keeps commitments and lets users map each dependency before conversion", async () => {
    const target = makeTask({ id: 11, title: "Vorhandener Schritt", revision: 4 });
    const dependency = {
      id: 73,
      taskId: 42,
      dependsOnTaskId: 9,
      title: "Material klären",
      resolved: false,
    };
    const task = makeTask({
      id: 42,
      revision: 8,
      title: "Keller organisieren",
      status: "actionable",
      scheduledDate: "2026-10-20",
      dependencies: [dependency],
      children: [target],
    });
    renderWithProviders(<TaskConvertToProjectSheet task={task} onClose={vi.fn()} />);

    await userEvent.clear(screen.getByLabelText(strings.convertToProjectPreservedStep));
    await userEvent.type(screen.getByLabelText(strings.convertToProjectPreservedStep), "Regale ausmessen");
    await userEvent.selectOptions(
      screen.getByLabelText(`${strings.convertToProjectOutgoingDependency}: Material klären`),
      "11",
    );
    await userEvent.click(screen.getByRole("button", { name: strings.convertToProjectBacklog }));

    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(42, {
      status: "backlog",
      preservedStepTitle: "Regale ausmessen",
      dependencyMappings: [{ dependencyId: 73, targetTaskId: 11, sourceEndpoint: "task" }],
      expectedDescendantRevisions: [{ taskId: 11, revision: 4 }],
      expectedRevision: 8,
    }));
  });

  it("shows incoming dependencies and allows mapping them to a nested open action", async () => {
    const nested = makeTask({ id: 13, title: "Montage vorbereiten", revision: 5 });
    const parent = makeTask({ id: 12, title: "Raum vorbereiten", revision: 4, children: [nested] });
    const task = makeTask({
      id: 42,
      title: "Schreibtisch montieren",
      incomingDependencies: [{
        id: 74,
        taskId: 90,
        dependsOnTaskId: 42,
        title: "Kinderzimmer einrichten",
        resolved: false,
      }],
      children: [parent],
    });
    renderWithProviders(<TaskConvertToProjectSheet task={task} onClose={vi.fn()} />);

    const dependencySelect = screen.getByLabelText(`${strings.convertToProjectIncomingDependency}: Kinderzimmer einrichten`);
    expect(dependencySelect).toHaveDisplayValue(strings.convertToProjectPreservedStep);
    expect(screen.getByRole("option", { name: "Montage vorbereiten" })).toBeInTheDocument();
    await userEvent.selectOptions(dependencySelect, "13");
    await userEvent.click(screen.getByRole("button", { name: strings.convertToProjectBacklog }));

    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(42, expect.objectContaining({
      dependencyMappings: [{ dependencyId: 74, targetTaskId: 13, sourceEndpoint: "dependsOnTask" }],
      expectedDescendantRevisions: [
        { taskId: 12, revision: 4 },
        { taskId: 13, revision: 5 },
      ],
    })));
  });

  it("keeps the authored retained step for a nested task with an execution window", async () => {
    const task = makeTask({ id: 42, status: "someday", parentTaskId: 7,
      availabilityRule: { kind: "weekly", match: "inside", windows: [{ weekdays: [1], start: "09:00", end: "17:00" }] } });
    mockedApi.getTask.mockResolvedValue({ ...task, hierarchyRevisions: [{ id: 42, revision: 1 }, { id: 7, revision: 1 }], ancestors: [{ id: 7, role: "task", title: "Parent", revision: 1 }] });
    renderWithProviders(<TaskConvertToProjectSheet task={task} onClose={vi.fn()} />);
    const title = await screen.findByLabelText(strings.convertToProjectPreservedStep);
    await userEvent.clear(title);
    await userEvent.type(title, "Authored window step");
    await userEvent.click(screen.getByRole("button", { name: strings.convertToProjectBacklog }));
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(42, expect.objectContaining({ preservedStepTitle: "Authored window step" })));
  });

  it.each(["captured", "actionable"] as const)("offers a retained payment step for %s tasks with existing children", async status => {
    const task = makeTask({
      id: 42, status, title: "Payment",
      children: [makeTask({ id: 11, title: "Other step" })],
      sepaTransfer: { recipient: "Synthetic Example", iban: "DE36000000000000000000", amountCents: 100 },
    });
    renderWithProviders(<TaskConvertToProjectSheet task={task} onClose={vi.fn()} />);
    expect(screen.getByLabelText(strings.convertToProjectPreservedStep)).toHaveValue("Payment");
    await userEvent.click(screen.getByRole("button", { name: strings.convertToProjectBacklog }));
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(42, expect.objectContaining({ preservedStepTitle: "Payment" })));
  });

  it("cancels without starting conversion", async () => {
    const onClose = vi.fn();
    renderWithProviders(<TaskConvertToProjectSheet task={makeTask({ id: 42 })} onClose={onClose} />);

    await userEvent.click(screen.getByRole("button", { name: strings.cancel }));

    expect(onClose).toHaveBeenCalledOnce();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
  });
  it("retains authored step text across a stale conversion retry", async () => {
    const task = makeTask({ id: 42, status: "captured", revision: 1, scheduledDate: "2026-10-20" });
    mockedApi.getTask.mockResolvedValueOnce(task).mockResolvedValueOnce({ ...task, revision: 2 });
    mockedApi.convertTaskToStory.mockRejectedValueOnce(Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" }));
    renderWithProviders(<TaskConvertToProjectSheet task={task} onClose={vi.fn()} />);
    const retainedStep = screen.getByLabelText(strings.convertToProjectPreservedStep);
    await userEvent.clear(retainedStep);
    await userEvent.type(retainedStep, "Authored retained step");
    await userEvent.click(screen.getByRole("button", { name: strings.convertToProjectActive }));
    await waitFor(() => expect(mockedApi.getTask).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText(strings.convertToProjectPreservedStep)).toHaveValue("Authored retained step");
    expect(mockedApi.convertTaskToStory).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: strings.convertToProjectActive }));
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenLastCalledWith(42, expect.objectContaining({ expectedRevision: 2, preservedStepTitle: "Authored retained step" })));
    expect(mockedApi.convertTaskToStory.mock.calls[1]![1]).not.toHaveProperty("activationResolution");
  });

  it("blocks a qualified conversion until its own read matches and rejects a later revision", async () => {
    const task = makeTask({ id: 42, status: "captured", revision: 1 });
    let resolveRead!: (value: typeof task) => void;
    mockedApi.getTask.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
    renderWithProviders(<TaskConvertToProjectSheet task={task} expectedRevision={1} onClose={vi.fn()} />);
    const confirm = screen.getByRole("button", { name: strings.convertToProjectBacklog });
    expect(confirm).toBeDisabled();
    await act(async () => { resolveRead({ ...task, revision: 2 }); });
    expect(confirm).toBeDisabled();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    mockedApi.getTask.mockResolvedValue({ ...task, revision: 2 });
    await userEvent.click(screen.getByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await userEvent.click(confirm);
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(42, expect.objectContaining({ expectedRevision: 2 })));
  });

  it("requires explicit retry and reconfirmation after a qualified stale write", async () => {
    const task = makeTask({ id: 42, status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.convertTaskToStory.mockRejectedValueOnce(Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" }));
    renderWithProviders(<TaskConvertToProjectSheet task={task} expectedRevision={1} onClose={vi.fn()} />);
    const confirm = screen.getByRole("button", { name: strings.convertToProjectBacklog });
    await waitFor(() => expect(confirm).toBeEnabled());
    await userEvent.click(confirm);
    await screen.findByRole("button", { name: strings.retry });
    expect(confirm).toBeDisabled();
    expect(mockedApi.convertTaskToStory).toHaveBeenCalledTimes(1);
    mockedApi.getTask.mockResolvedValue({ ...task, revision: 2 });
    await userEvent.click(screen.getByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(mockedApi.convertTaskToStory).toHaveBeenCalledTimes(1);
    await userEvent.click(confirm);
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenLastCalledWith(42, expect.objectContaining({ expectedRevision: 2 })));
  });

  it("keeps a retried revision qualified across stale host props and a later held read", async () => {
    const task = makeTask({ id: 42, status: "captured", revision: 1 });
    const second = { ...task, revision: 2, title: "Second" };
    const third = { ...task, revision: 3, title: "Third" };
    mockedApi.getTask.mockResolvedValue(second);
    const { rerender } = renderWithProviders(<TaskConvertToProjectSheet task={task} expectedRevision={1} onClose={vi.fn()} />);
    const confirm = screen.getByRole("button", { name: strings.convertToProjectBacklog });
    await userEvent.click(await screen.findByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    rerender(<TaskConvertToProjectSheet task={{ ...task }} expectedRevision={1} onClose={vi.fn()} />);
    expect(await screen.findByText(/Second/)).toBeInTheDocument();
    expect(confirm).toBeEnabled();
    let resolveRead!: (value: typeof task) => void;
    mockedApi.getTask.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
    rerender(<TaskConvertToProjectSheet task={third} expectedRevision={1} onClose={vi.fn()} />);
    await waitFor(() => expect(resolveRead).toBeDefined());
    expect(confirm).toBeDisabled();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await act(async () => resolveRead(third));
    expect(confirm).toBeDisabled();
    mockedApi.getTask.mockResolvedValue(third);
    await userEvent.click(screen.getByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await userEvent.click(confirm);
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(42, expect.objectContaining({ expectedRevision: 3 })));
  });

  it("does not bypass an outstanding qualified read when the host revision differs", async () => {
    const task = makeTask({ id: 42, status: "captured", revision: 2 });
    const denied = Object.assign(new Error("Denied"), { name: "ApiError", status: 403 });
    let rejectRead!: (cause: unknown) => void;
    const onFailure = vi.fn();
    mockedApi.getTask.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
    renderWithProviders(<TaskConvertToProjectSheet task={task} expectedRevision={1} onClose={vi.fn()} onFailure={onFailure} />);
    const retry = screen.getByRole("button", { name: strings.retry });
    expect(retry).toBeDisabled();
    await act(async () => rejectRead(denied));
    expect(onFailure).toHaveBeenCalledWith(denied);
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
  });

  it("keeps a retried conversion blocked after a later denied read", async () => {
    const task = makeTask({ id: 42, status: "captured", revision: 1 });
    const second = { ...task, revision: 2 };
    const third = { ...task, revision: 3 };
    const denied = Object.assign(new Error("Denied"), { name: "ApiError", status: 403 });
    const onFailure = vi.fn();
    mockedApi.getTask.mockResolvedValue(second);
    const { rerender } = renderWithProviders(<TaskConvertToProjectSheet task={task} expectedRevision={1} onClose={vi.fn()} onFailure={onFailure} />);
    const confirm = screen.getByRole("button", { name: strings.convertToProjectBacklog });
    await userEvent.click(await screen.findByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    let rejectRead!: (cause: unknown) => void;
    mockedApi.getTask.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
    rerender(<TaskConvertToProjectSheet task={third} expectedRevision={1} onClose={vi.fn()} onFailure={onFailure} />);
    await waitFor(() => expect(rejectRead).toBeDefined());
    expect(confirm).toBeDisabled();
    await act(async () => rejectRead(denied));
    expect(onFailure).toHaveBeenCalledWith(denied);
    expect(confirm).toBeDisabled();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
  });

  it("does not clear an observed host conflict when later reads return the pinned revision", async () => {
    const task = makeTask({ id: 42, status: "captured", revision: 1 });
    const second = { ...task, revision: 2 };
    mockedApi.getTask.mockResolvedValue(second);
    const { rerender } = renderWithProviders(<TaskConvertToProjectSheet task={task} expectedRevision={1} onClose={vi.fn()} />);
    const confirm = screen.getByRole("button", { name: strings.convertToProjectBacklog });
    await userEvent.click(await screen.findByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    rerender(<TaskConvertToProjectSheet task={{ ...task, revision: 3 }} expectedRevision={1} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: strings.retry })).toBeEnabled());
    rerender(<TaskConvertToProjectSheet task={second} expectedRevision={1} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: strings.retry })).toBeEnabled());
    expect(confirm).toBeDisabled();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
  });

});
