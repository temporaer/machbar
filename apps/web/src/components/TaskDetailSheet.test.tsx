import { markdownValue, selectMarkdown, setMarkdownValue } from "../test/markdownEditor";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, type ReactNode } from "react";
import type { Task } from "@machbar/shared";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { IdentityProvider } from "../lib/identity";
import { RefreshProvider, useRefresh } from "../lib/refresh";
import { useAsync } from "../lib/useAsync";
import { useTaskDetailEditingSession } from "../lib/taskDetailEditingSession";
import {
  ChildPolicyOwnerProvider,
  CompletionFeedbackOwnerProvider,
  TaskActionsProvider,
  TaskCommandEligibilityProvider,
  useTaskActions,
} from "../lib/useTaskActions";
import { ProjectActionsProvider } from "../lib/useProjectActions";
import {
  TaskDetailProvider,
  useTaskDetail,
  type TaskDetailFocusField,
} from "../lib/taskDetailContext";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { TaskDetailSheet } from "./TaskDetailSheet";
import { TaskWorkflowHost } from "./TaskWorkflowHost";
import { renderWithProviders } from "../test/testUtils";
import { api } from "../lib/api";
import { makeCriterion, makeMember, makePhysicalContext, makeProject, makeTag, makeTask } from "../test/fixtures";
import { de as strings } from "../i18n/de";

vi.mock("../lib/api", () => ({
  paperlessDocumentDownloadUrl: (id: number) =>
    `/api/integrations/paperless/documents/${id}/download`,
  paperlessDocumentPreviewUrl: (id: number) =>
    `/api/integrations/paperless/documents/${id}/preview`,
  paperlessDocumentThumbnailUrl: (id: number) =>
    `/api/integrations/paperless/documents/${id}/thumbnail`,
  api: {
    getMembers: vi.fn(),
    getTags: vi.fn(),
    getTask: vi.fn(),
    getTaskRecurrenceHistory: vi.fn(),
    updateTask: vi.fn(),
    appendTaskNotes: vi.fn(),
    convertTaskToStory: vi.fn(),
    createTask: vi.fn(),
    createTaskStepBatchForTask: vi.fn(),
    getProject: vi.fn(),
    setExternalWait: vi.fn(),
    addCriterion: vi.fn(),
    updateCriterion: vi.fn(),
    removeCriterion: vi.fn(),
    updateProject: vi.fn(),
    resolveExternalWait: vi.fn(),
    transitionTaskStatus: vi.fn(),
    clarifyTask: vi.fn(),
    deferTaskClarification: vi.fn(),
    completeTask: vi.fn(),
    cancelTask: vi.fn(),
    reopenTask: vi.fn(),
    deleteTask: vi.fn(),
    searchTasks: vi.fn(),
    addDependency: vi.fn(),
    getActivity: vi.fn(),
    uploadPaperlessDocument: vi.fn(),
    searchPaperlessDocuments: vi.fn(),
    makeTaskAction: vi.fn(),
    startWorkRefinement: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);

async function openDetailActions() {
  await userEvent.click(await screen.findByRole("button", { name: strings.detailActions }));
}
async function openDetailOptions() {
  await userEvent.click(screen.getByRole("button", { name: strings.detailMoreOptions }));
}


function OpenerHarness({
  taskId,
  focusField,
  children,
}: {
  taskId: number;
  focusField?: TaskDetailFocusField | undefined;
  children: ReactNode;
}) {
  const { open } = useTaskDetail();
  return (
    <div>
      <button type="button" onClick={() => open(taskId, focusField)}>
        open
      </button>
      {children}
    </div>
  );
}

function QueueOpenerHarness({ taskIds, children }: { taskIds: number[]; children: ReactNode }) {
  const { openQueue } = useTaskDetail();
  return (
    <div>
      <button type="button" onClick={() => openQueue(taskIds)}>
        open queue
      </button>
      {children}
    </div>
  );
}

function RefinementHandoffHarness({ taskId }: { taskId: number }) {
  const detail = useTaskDetail();
  const location = useLocation();
  const navigate = useNavigate();
  return <>
    <Routes>
      <Route path="/" element={<>
        <button onClick={() => detail.openQueue([taskId, taskId + 1])}>Open task detail</button>
      </>} />
      <Route path="/intake/:id" element={<>
        <p>Intake foreground {JSON.stringify(location.state)}</p>
        <button onClick={() => {
          const origin = (location.state as { refinementOrigin?: { originPath: string } } | null)?.refinementOrigin;
        detail.close();
          navigate(origin?.originPath ?? "/");
        }}>Return from intake</button>
      </>} />
    </Routes>
    <TaskDetailSheet />
    <TaskWorkflowHost />
  </>;
}

function renderSheet(taskId: number, focusField?: TaskDetailFocusField) {
  return renderWithProviders(
    <OpenerHarness taskId={taskId} focusField={focusField}>
      <TaskDetailSheet />
      <TaskWorkflowHost />
    </OpenerHarness>,
  );
}

function renderQueueSheet(taskIds: number[]) {
  return renderWithProviders(
    <QueueOpenerHarness taskIds={taskIds}>
      <TaskDetailSheet />
      <TaskWorkflowHost />
    </QueueOpenerHarness>,
  );
}

async function openNotesEditor(): Promise<HTMLElement> {
  const notesField = screen
    .getByRole("heading", { name: "Notizen", level: 2 })
    .closest<HTMLElement>(".task-notes-section")!;
  const editButton = within(notesField).getByRole("button", {
    name: "Bearbeiten",
  });
  expect(editButton).toHaveClass("icon-action-button");
  expect(editButton).toHaveAttribute("title", "Bearbeiten");
  expect(editButton).not.toHaveTextContent("Bearbeiten");
  await userEvent.click(editButton);
  return within(notesField).getByLabelText("Notizen") as HTMLElement;
}

async function openTitleEditor(): Promise<HTMLInputElement> {
  const titleField = screen
    .getByRole("heading", { level: 1 })
    .closest<HTMLElement>(".field")!;
  await userEvent.click(
    within(titleField).getByRole("button", { name: "Bearbeiten" }),
  );
  return within(titleField).getByLabelText("Titel") as HTMLInputElement;
}

async function waitForTaskTitle(title: string) {
  return screen.findByText(title, { selector: "h1" });
}

describe("TaskDetailSheet", () => {
  it("rejects all draft owners until the retired session has a qualified read", () => {
    const { result, rerender } = renderHook(
      ({ recoveredSessionId, readRevision }: { recoveredSessionId: symbol | null; readRevision: number }) =>
        useTaskDetailEditingSession({ taskId: 1, openingId: 1, memberId: 1, readRevision, recoveredSessionId }),
      { initialProps: { recoveredSessionId: null as symbol | null, readRevision: 1 } },
    );
    const old = result.current.sessionId!;
    act(() => result.current.retire(old));
    for (const owner of ["title", "notes", "attachment", "checklist", undefined] as const) {
      expect(result.current.begin(owner)).toBeNull();
    }
    rerender({ recoveredSessionId: Symbol("older read"), readRevision: 2 });
    expect(result.current.begin("attachment")).toBeNull();
    rerender({ recoveredSessionId: old, readRevision: 2 });
    expect(result.current.begin("attachment")).toMatchObject({ revision: 2 });
    expect(result.current.sessionId).not.toBe(old);
  });

  it.each([401, 403, 404])("retires only the independent detail policy attempt after a %s read denial", async status => {
    const task = makeTask({ id: 533, title: "Private detail", status: "actionable", children: [] });
    const other = makeTask({ id: 534, title: "Other owner", status: "actionable", children: [] });
    let denyDetail!: (cause: unknown) => void;
    let denyOther!: (cause: unknown) => void;
    let refresh!: () => Promise<void>;
    const otherOwner = Symbol("other owner");
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.completeTask.mockImplementation(id => new Promise((_resolve, reject) => {
      if (id === task.id) denyDetail = reject;
      else denyOther = reject;
    }));
    function OtherOwner() {
      const actions = useTaskActions();
      return <>
        <button onClick={() => actions.requestToggle(other)}>Start other</button>
        <output data-testid="other-policy">{actions.pendingDecisionOwner === otherOwner ? actions.pendingTask?.title : ""}</output>
      </>;
    }
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<>
      <ChildPolicyOwnerProvider owner={otherOwner}><OtherOwner /></ChildPolicyOwnerProvider>
      <OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>
    </>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));
    await waitFor(() => expect(denyDetail).toBeDefined());
    fireEvent.click(screen.getByText("Start other", { selector: "button" }));
    await waitFor(() => expect(denyOther).toBeDefined());
    mockedApi.getTask.mockRejectedValueOnce(Object.assign(new Error("Denied read"), { name: "ApiError", status }));
    await act(async () => { await refresh(); });
    const required = (taskId: number) => Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required", details: { taskId, transition: "complete" },
    });
    await act(async () => { denyDetail(required(task.id)); });
    mockedApi.getTask.mockResolvedValue(task);
    await act(async () => { await refresh(); });
    await waitForTaskTitle(task.title);
    expect(screen.queryByText(strings.taskHasOpenChildren)).not.toBeInTheDocument();
    expect(mockedApi.completeTask).toHaveBeenCalledTimes(2);
    await act(async () => { denyOther(required(other.id)); });
    await waitFor(() => expect(screen.getByTestId("other-policy")).toHaveTextContent(other.title));
  });

  it("retires an already published detail policy on read denial", async () => {
    const task = makeTask({ id: 535, title: "Published detail", status: "actionable", children: [
      makeTask({ id: 536, title: "Open child", status: "actionable" }),
    ] });
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    mockedApi.getTask.mockResolvedValue(task);
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));
    expect(await screen.findByText(strings.taskHasOpenChildren)).toBeInTheDocument();
    mockedApi.getTask.mockRejectedValueOnce(Object.assign(new Error("Denied read"), { name: "ApiError", status: 403 }));
    await act(async () => { await refresh(); });
    mockedApi.getTask.mockResolvedValue(task);
    await act(async () => { await refresh(); });
    await waitForTaskTitle(task.title);
    expect(screen.queryByText(strings.taskHasOpenChildren)).not.toBeInTheDocument();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it.each(["held", "published"])("retires a %s detail decision after an observed child change and return", async phase => {
    const child = makeTask({ id: 539, title: "Step", status: "actionable" });
    const task = makeTask({ id: 537, title: "Changing detail", status: "actionable",
      children: phase === "held" ? [] : [child] });
    let rejectPolicy!: (cause: unknown) => void;
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.completeTask.mockImplementation(() => new Promise((_resolve, reject) => { rejectPolicy = reject; }));
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));
    if (phase === "held") await waitFor(() => expect(rejectPolicy).toBeDefined());
    else expect(await screen.findByText(strings.taskHasOpenChildren)).toBeInTheDocument();
    mockedApi.getTask.mockResolvedValue({ ...task, children: [{ ...child, revision: child.revision + 1, title: "Changed step" }] });
    await act(async () => { await refresh(); });
    expect(await screen.findByText("Changed step")).toBeInTheDocument();
    mockedApi.getTask.mockResolvedValue(task);
    await act(async () => { await refresh(); });
    await waitFor(() => expect(screen.queryByText("Changed step")).not.toBeInTheDocument());
    if (phase === "held") await act(async () => {
      rejectPolicy(Object.assign(new Error("Policy required"), {
        status: 409, code: "descendants_policy_required", details: { taskId: task.id, transition: "complete" },
      }));
    });
    expect(screen.queryByText(strings.taskHasOpenChildren)).not.toBeInTheDocument();
    expect(mockedApi.completeTask).toHaveBeenCalledTimes(phase === "held" ? 1 : 0);
  });

  it("keeps a held detail policy attempt after a transient read failure", async () => {
    const task = makeTask({ id: 537, title: "Offline detail", status: "actionable", children: [] });
    let rejectPolicy!: (cause: unknown) => void;
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.completeTask.mockImplementation(() => new Promise((_resolve, reject) => { rejectPolicy = reject; }));
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));
    await waitFor(() => expect(rejectPolicy).toBeDefined());
    mockedApi.getTask.mockRejectedValueOnce(new Error("Offline"));
    await act(async () => { await refresh(); });
    await act(async () => { rejectPolicy(Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required", details: { taskId: task.id, transition: "complete" },
    })); });
    expect(await screen.findByText(strings.taskHasOpenChildren)).toBeInTheDocument();
  });

  it("does not retire a replacement opening's policy for an obsolete denied read", async () => {
    const task = makeTask({ id: 538, title: "Replacement decision", status: "actionable", children: [] });
    let denyRead!: (cause: unknown) => void;
    let rejectPolicy!: (cause: unknown) => void;
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.completeTask.mockImplementation(() => new Promise((_resolve, reject) => { rejectPolicy = reject; }));
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    mockedApi.getTask.mockImplementationOnce(() => new Promise((_resolve, reject) => { denyRead = reject; }));
    act(() => { void refresh(); });
    await waitFor(() => expect(denyRead).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "open", hidden: true }));
    await waitForTaskTitle(task.title);
    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));
    await waitFor(() => expect(rejectPolicy).toBeDefined());
    await act(async () => { denyRead(Object.assign(new Error("Old denial"), { name: "ApiError", status: 403 })); });
    await act(async () => { rejectPolicy(Object.assign(new Error("Policy required"), {
      status: 409, code: "descendants_policy_required", details: { taskId: task.id, transition: "complete" },
    })); });
    expect(await screen.findByText(strings.taskHasOpenChildren)).toBeInTheDocument();
  });

  it("retires a fresh edit when an earlier read of the same opening is denied", async () => {
    const task = makeTask({ id: 531, title: "Recovered opening", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "ApiError", status: 403 }));
    let finishSave!: (value: Task) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " denied");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(screen.queryByLabelText(strings.title)).not.toBeInTheDocument());
    let denyRead!: (cause: unknown) => void;
    mockedApi.getTask.mockImplementationOnce(() => new Promise((_resolve, reject) => { denyRead = reject; }));
    act(() => { void refresh(); });
    await waitFor(() => expect(denyRead).toBeDefined());
    await userEvent.type(await openTitleEditor(), " late");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(2));
    await act(async () => { denyRead(Object.assign(new Error("Denied read"), { name: "ApiError", status: 403 })); });
    await waitFor(() => expect(screen.queryByRole("heading", { name: task.title })).not.toBeInTheDocument());
    await act(async () => { await refresh(); });
    await waitForTaskTitle(task.title);
    await act(async () => { finishSave({ ...task, title: "Recovered opening late", revision: 2 }); });
    expect(await openTitleEditor()).toHaveValue(task.title);
  });

  it("ignores an obsolete denied read after reopening the same task", async () => {
    const task = makeTask({ id: 532, title: "Replacement opening", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    let denyRead!: (cause: unknown) => void;
    mockedApi.getTask.mockImplementationOnce(() => new Promise((_resolve, reject) => { denyRead = reject; }));
    act(() => { void refresh(); });
    await waitFor(() => expect(denyRead).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "open", hidden: true }));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " new draft");
    await act(async () => { denyRead(Object.assign(new Error("Old denial"), { name: "ApiError", status: 403 })); });
    expect(title).toHaveValue(`${task.title} new draft`);
    expect(screen.getByLabelText(strings.title)).toBe(title);
  });

  it("classifies from a fresh read while two unchanged editors remain open", async () => {
    const task = makeTask({ id: 530, title: "Clean editors", notes: "Notes", status: "captured", revision: 1 });
    const latest = { ...task, revision: 2 };
    let server = task;
    mockedApi.getTask.mockImplementation(async () => server);
    mockedApi.clarifyTask.mockResolvedValue({ ...latest, status: "actionable", revision: 3 });
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await openTitleEditor();
    await openNotesEditor();
    server = latest;
    await act(async () => { await refresh(); });
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsAction }));
    await waitFor(() => expect(mockedApi.clarifyTask).toHaveBeenCalledWith(task.id, latest.revision));
  });

  it.each(["backlog", "active"] as const)("saves both drafts before confirming %s conversion at their final revision", async status => {
    let task = makeTask({ id: 530, title: "Original", notes: "Notes", status: "captured", revision: 1 });
    mockedApi.getTask.mockImplementation(async () => task);
    mockedApi.updateTask.mockImplementation(async (_id, patch) => {
      task = { ...task, ...("title" in patch ? { title: patch.title! } : {}),
        ...("notes" in patch ? { notes: patch.notes! } : {}), revision: task.revision + 1 };
      return task;
    });
    mockedApi.convertTaskToStory.mockResolvedValue(makeProject({ id: 530 }));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    setMarkdownValue(await openNotesEditor(), "Draft notes");
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsBacklog }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("button", { name: status === "active" ? strings.convertToProjectActive : strings.convertToProjectBacklog });
    await waitFor(() => expect(confirm).toBeEnabled());
    await userEvent.click(confirm);
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(task.id,
      expect.objectContaining({ status, expectedRevision: 3 })));
    expect(mockedApi.updateTask).toHaveBeenNthCalledWith(1, task.id, { title: "Original draft", expectedRevision: 1 });
    expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, { notes: "Draft notes", expectedRevision: 2 });
  });

  it("keeps a dirty draft on Stay and discards it before conversion at the original revision", async () => {
    const task = makeTask({ id: 531, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.convertTaskToStory.mockResolvedValue(makeProject({ id: task.id }));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " draft");
    const classify = screen.getByRole("button", { name: strings.classifyAsBacklog });
    await userEvent.click(classify);
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard })).getByRole("button", { name: strings.cancel }));
    expect(title).toHaveValue("Original draft");
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await userEvent.click(classify);
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard })).getByRole("button", { name: strings.discard }));
    const confirm = await screen.findByRole("button", { name: strings.convertToProjectBacklog });
    await waitFor(() => expect(confirm).toBeEnabled());
    await userEvent.click(confirm);
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(task.id, expect.objectContaining({ expectedRevision: 1 })));
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("requires a fresh read and explicit confirmation after conversion sees an unrelated revision", async () => {
    const task = makeTask({ id: 531, title: "Original", status: "captured", revision: 1 });
    let server = task;
    mockedApi.getTask.mockImplementation(async () => server);
    mockedApi.convertTaskToStory.mockResolvedValue(makeProject({ id: task.id }));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsBacklog }));
    server = { ...task, revision: 2 };
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard })).getByRole("button", { name: strings.discard }));
    const confirm = await screen.findByRole("button", { name: strings.convertToProjectBacklog });
    expect(confirm).toBeDisabled();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await userEvent.click(confirm);
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(task.id, expect.objectContaining({ expectedRevision: 2 })));
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("requalifies a dirty conversion again after a later host refresh and held read", async () => {
    const task = makeTask({ id: 531, title: "Original", status: "captured", revision: 1 });
    let server = task;
    mockedApi.getTask.mockImplementation(async () => server);
    mockedApi.convertTaskToStory.mockResolvedValue(makeProject({ id: task.id }));
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /><TaskWorkflowHost /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsBacklog }));
    server = { ...task, revision: 2, title: "Second" };
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard })).getByRole("button", { name: strings.discard }));
    const confirm = await screen.findByRole("button", { name: strings.convertToProjectBacklog });
    await userEvent.click(await screen.findByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    server = { ...task, revision: 3, title: "Third" };
    let resolveRead!: (value: Task) => void;
    let reads = 0;
    mockedApi.getTask.mockImplementation(async () => {
      reads++;
      if (reads > 2) return new Promise(resolve => { resolveRead = resolve; });
      return server;
    });
    act(() => { void refresh(); });
    await waitFor(() => expect(resolveRead).toBeDefined());
    expect(confirm).toBeDisabled();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await act(async () => resolveRead(server));
    expect(confirm).toBeDisabled();
    mockedApi.getTask.mockResolvedValue(server);
    await userEvent.click(await screen.findByRole("button", { name: strings.retry }));
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await userEvent.click(confirm);
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(task.id, expect.objectContaining({ expectedRevision: 3 })));
  });

  it("does not open conversion after a failed dirty save", async () => {
    const task = makeTask({ id: 531, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValue(new Error("Save failed"));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsBacklog }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard })).getByRole("button", { name: strings.save }));
    expect(await screen.findByText("Save failed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: strings.convertToProjectActive })).not.toBeInTheDocument();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
  });

  it("does not open conversion after its detail opening is replaced during save", async () => {
    const task = makeTask({ id: 543, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockImplementation(async id => id === task.id ? task : makeTask({ id, title: `Replacement ${id}` }));
    let finish!: (value: Task) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsBacklog }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: strings.discard })).getByRole("button", { name: strings.save }));
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(screen.getByText("Retire navigation opening", { selector: "button" }));
    fireEvent.click(screen.getByText("Replace twice", { selector: "button" }));
    await waitForTaskTitle("Replacement 545");
    await act(async () => finish({ ...task, title: "Original draft", revision: 2 }));
    expect(await waitForTaskTitle("Replacement 545")).toBeVisible();
    expect(screen.queryByRole("button", { name: strings.convertToProjectActive })).not.toBeInTheDocument();
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
  });

  it.each(["actionable", "someday"] as const)("saves both drafts before classifying %s using contiguous receipts", async status => {
    let task = makeTask({ id: 530, title: "Original", notes: "Notes", status: "captured", revision: 1 });
    mockedApi.getTask.mockImplementation(async () => task);
    mockedApi.updateTask.mockImplementation(async (_id, patch) => {
      task = { ...task, ...("title" in patch ? { title: patch.title! } : {}),
        ...("notes" in patch ? { notes: patch.notes! } : {}), revision: task.revision + 1 };
      return task;
    });
    mockedApi.clarifyTask.mockImplementation(async () => ({ ...task, status: "actionable", revision: 4 }));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    setMarkdownValue(await openNotesEditor(), "Draft notes");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(prompt).getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(status === "someday" ? 3 : 2));
    expect(mockedApi.updateTask).toHaveBeenNthCalledWith(1, task.id, { title: "Original draft", expectedRevision: 1 });
    expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, { notes: "Draft notes", expectedRevision: 2 });
    if (status === "actionable") expect(mockedApi.clarifyTask).toHaveBeenCalledWith(task.id, 3);
    else expect(mockedApi.updateTask).toHaveBeenNthCalledWith(3, task.id, { status: "someday", expectedRevision: 3 });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.taskDetails })).not.toBeInTheDocument());
  });

  it.each(["actionable", "someday"] as const)("offers Stay and Discard for dirty %s classification", async status => {
    const task = makeTask({ id: 531, title: "Original", notes: "Notes", status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.clarifyTask.mockResolvedValue({ ...task, status: "actionable", revision: 2 });
    mockedApi.updateTask.mockResolvedValue({ ...task, status: "someday", revision: 2 });
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " draft");
    const classify = screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    });
    await userEvent.click(classify);
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.cancel }));
    expect(title).toHaveValue("Original draft");
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
    await userEvent.click(classify);
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.discard }));
    if (status === "actionable") {
      await waitFor(() => expect(mockedApi.clarifyTask).toHaveBeenCalledWith(task.id, 1));
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, { status: "someday", expectedRevision: 1 }));
      expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
    }
  });

  it.each(["actionable", "someday"] as const)("rejects a receipt gap before %s classification", async status => {
    const task = makeTask({ id: 532, title: "Original", notes: "Notes", status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValueOnce({ ...task, title: "Original draft", revision: 3 });
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    setMarkdownValue(await openNotesEditor(), "Draft notes");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.discard })).not.toBeInTheDocument());
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
    expect(screen.getByText(strings.detailExitSaveFailed)).toBeVisible();
    expect(markdownValue(screen.getByLabelText(strings.notes))).toBe("Draft notes");
  });

  it.each(["actionable", "someday"] as const)("does not adopt an unrelated refreshed revision for %s classification", async status => {
    let task = makeTask({ id: 533, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockImplementation(async () => task);
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    task = { ...task, priority: 2, revision: 2 };
    await act(async () => { await refresh(); });
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.discard })).not.toBeInTheDocument());
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
  });

  it.each(["actionable", "someday"] as const)("accepts a confirmed unchanged text receipt for %s classification", async status => {
    let task = makeTask({ id: 534, title: "Original", notes: "Notes", status: "captured", revision: 1 });
    mockedApi.getTask.mockImplementation(async () => task);
    mockedApi.updateTask.mockImplementation(async (_id, patch) => {
      if ("notes" in patch) task = { ...task, notes: patch.notes!, revision: 2 };
      return task;
    });
    mockedApi.clarifyTask.mockResolvedValue({ ...task, status: "actionable", revision: 3 });
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " ");
    setMarkdownValue(await openNotesEditor(), "Draft notes");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(status === "someday" ? 3 : 2));
    expect(mockedApi.updateTask).toHaveBeenNthCalledWith(1, task.id, { title: "Original", expectedRevision: 1 });
    expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, { notes: "Draft notes", expectedRevision: 1 });
    if (status === "actionable") expect(mockedApi.clarifyTask).toHaveBeenCalledWith(task.id, 2);
    else expect(mockedApi.updateTask).toHaveBeenNthCalledWith(3, task.id, { status: "someday", expectedRevision: 2 });
  });

  it.each(["actionable", "someday"] as const)("does not resume %s classification after a failed save", async status => {
    const task = makeTask({ id: 535, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValueOnce(new Error("Offline"));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    expect(await screen.findByText("Offline")).toBeVisible();
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
    const detail = screen.getByRole("dialog", { name: strings.taskDetails });
    fireEvent.click(within(detail).getByRole("button", { name: strings.close }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.discard }));
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
  });

  it.each(["actionable", "someday"] as const)("does not classify %s after a newer read during a held save", async status => {
    let task = makeTask({ id: 536, title: "Original", notes: "Notes", status: "captured", revision: 1 });
    const original = task;
    mockedApi.getTask.mockImplementation(async () => task);
    let finish!: (value: Task) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    setMarkdownValue(await openNotesEditor(), "Draft notes");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(finish).toBeDefined());
    task = { ...task, revision: 3, priority: 2 };
    await act(async () => { await refresh(); });
    await act(async () => finish({ ...original, title: "Original draft", revision: 2 }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.discard })).not.toBeInTheDocument());
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
  });

  it.each(["actionable", "someday"] as const)("does not resume %s classification after a competing exit during save", async status => {
    const task = makeTask({ id: 537, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    let finish!: (value: Task) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(screen.getByText("Captured close", { selector: "button" }));
    await act(async () => finish({ ...task, title: "Original draft", revision: 2 }));
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: strings.taskDetails })).toBeVisible();
  });

  it.each(["actionable", "someday"] as const)("discards against the captured %s revision after a newer read", async status => {
    let task = makeTask({ id: 538, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockImplementation(async () => task);
    mockedApi.clarifyTask.mockResolvedValue({ ...task, status: "actionable", revision: 2 });
    mockedApi.updateTask.mockResolvedValue({ ...task, status: "someday", revision: 2 });
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    task = { ...task, priority: 2, revision: 2 };
    await act(async () => { await refresh(); });
    await userEvent.click(within(prompt).getByRole("button", { name: strings.discard }));
    if (status === "actionable") {
      await waitFor(() => expect(mockedApi.clarifyTask).toHaveBeenCalledWith(task.id, 1));
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, { status: "someday", expectedRevision: 1 }));
    }
  });

  it.each(["actionable", "someday"] as const)("does not resume %s classification after access is denied during save", async status => {
    const task = makeTask({ id: 539, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    let finish!: (value: Task) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(finish).toBeDefined());
    mockedApi.getTask.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "ApiError", status: 403 }));
    await act(async () => { await refresh(); });
    await act(async () => finish({ ...task, title: "Original draft", revision: 2 }));
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
  });

  it.each(["actionable", "someday"] as const)("does not resume %s classification in a replacement opening", async status => {
    const task = makeTask({ id: 543, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockImplementation(async id => id === task.id ? task : makeTask({ id, title: `Replacement ${id}` }));
    let finish!: (value: Task) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(screen.getByText("Retire navigation opening", { selector: "button" }));
    fireEvent.click(screen.getByText("Replace twice", { selector: "button" }));
    await waitForTaskTitle("Replacement 545");
    await act(async () => finish({ ...task, title: "Original draft", revision: 2 }));
    expect(await waitForTaskTitle("Replacement 545")).toBeVisible();
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
  });

  it.each(["actionable", "someday"] as const)("does not classify %s after an unconfirmed editor response", async status => {
    const task = makeTask({ id: 540, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValueOnce(task);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", {
      name: status === "actionable" ? strings.classifyAsAction : strings.classifyAsSomeday,
    }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.discard })).not.toBeInTheDocument());
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
  });

  it("advances the Inbox queue after saving and classifying the captured task", async () => {
    let first = makeTask({ id: 541, title: "First capture", status: "captured", revision: 1 });
    const next = makeTask({ id: 542, title: "Next capture", status: "captured" });
    mockedApi.getTask.mockImplementation(async id => id === first.id ? first : next);
    mockedApi.updateTask.mockImplementationOnce(async () => {
      first = { ...first, title: "First capture draft", revision: 2 };
      return first;
    });
    mockedApi.clarifyTask.mockResolvedValue({ ...first, status: "actionable", revision: 3 });
    renderQueueSheet([first.id, next.id]);
    await userEvent.click(screen.getByText("open queue"));
    await waitForTaskTitle(first.title);
    await userEvent.type(await openTitleEditor(), " draft");
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsAction }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitForTaskTitle(next.title);
    expect(mockedApi.clarifyTask).toHaveBeenCalledWith(first.id, 2);
  });

  it("never resumes a failed classification when saving a later title on close", async () => {
    let task = makeTask({ id: 530, title: "Original", status: "captured", revision: 1 });
    mockedApi.getTask.mockImplementation(async () => task);
    mockedApi.clarifyTask.mockRejectedValueOnce(new Error("Offline"));
    mockedApi.updateTask.mockImplementationOnce(async () => {
      task = { ...task, title: "Updated draft", revision: 3 };
      return task;
    });
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const classify = screen.getByRole("button", { name: strings.classifyAsAction });
    await userEvent.click(classify);
    await waitFor(() => expect(classify).toBeEnabled());
    task = { ...task, title: "Updated", revision: 2 };
    await act(async () => { await refresh(); });
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    const detail = screen.getByRole("dialog", { name: strings.taskDetails });
    fireEvent.click(within(detail).getByRole("button", { name: strings.close }));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(prompt).getByRole("button", { name: strings.save }));
    expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, { title: "Updated draft", expectedRevision: 2 });
    await waitFor(() => expect(detail.isConnected).toBe(false));
    expect(mockedApi.clarifyTask).toHaveBeenCalledTimes(1);
  });

  it("blocks classification and conversion until a checklist write settles", async () => {
    const task = makeTask({ id: 530, title: "Captured", status: "captured", notes: "- [ ] Pending" });
    mockedApi.getTask.mockResolvedValue(task);
    let finish!: (result: Task) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.click(screen.getByRole("checkbox"));
    const actions = [strings.classifyAsAction, strings.classifyAsBacklog, strings.classifyAsSomeday]
      .map(name => screen.getByRole("button", { name }));
    actions.forEach(button => expect(button).toBeDisabled());
    await act(async () => finish({ ...task, notes: "- [x] Pending", revision: task.revision + 1 }));
    await waitFor(() => actions.forEach(button => expect(button).toBeEnabled()));
  });

  it("uses neutral authored-change exit feedback for a notes-only draft", async () => {
    const task = makeTask({ id: 529, title: "Notes only", notes: "Original" });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValueOnce(new Error("Offline"));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    setMarkdownValue(await openNotesEditor(), "Draft notes");
    const detail = screen.getByRole("dialog", { name: strings.taskDetails });
    fireEvent.click(within(detail).getByRole("button", { name: strings.close }));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    expect(prompt).toHaveTextContent(strings.detailExitWarning);
    await userEvent.click(within(prompt).getByRole("button", { name: strings.save }));
    expect(await within(prompt).findByRole("alert")).toHaveTextContent(strings.detailExitSaveFailed);
  });

  it("updates clean open title provenance when accepting a newer read", async () => {
    const task = makeTask({ id: 527, title: "First title", revision: 1 });
    const latest = { ...task, title: "Remote title", revision: 2 };
    let server = task;
    mockedApi.getTask.mockImplementation(async () => server);
    mockedApi.updateTask.mockResolvedValue({ ...latest, title: "Edited remote title", revision: 3 });
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    server = latest;
    await act(async () => { await refresh(); });
    await waitFor(() => expect(title).toHaveValue(latest.title));
    await userEvent.clear(title);
    await userEvent.type(title, "Edited remote title");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, {
      title: "Edited remote title", expectedRevision: latest.revision,
    }));
  });

  it("updates clean open notes provenance without advancing a dirty title", async () => {
    const task = makeTask({ id: 528, title: "Original", notes: "First notes", revision: 1 });
    const latest = { ...task, notes: "Remote notes", title: "Remote title", revision: 2 };
    let server = task;
    mockedApi.getTask.mockImplementation(async () => server);
    mockedApi.updateTask.mockResolvedValue({ ...latest, notes: "Edited notes", revision: 3 });
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    const notes = await openNotesEditor();
    server = latest;
    await act(async () => { await refresh(); });
    await waitFor(() => expect(markdownValue(notes)).toBe(latest.notes));
    setMarkdownValue(notes, "Edited notes");
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, {
      notes: "Edited notes", expectedRevision: latest.revision,
    }));
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, {
      title: "Original draft", expectedRevision: task.revision,
    }));
  });

  it("closes a successfully exit-saved title when the sibling notes save fails", async () => {
    const task = makeTask({ id: 522, title: "Original title", notes: "Original notes", revision: 1 });
    const saved = { ...task, title: "Saved title", revision: 2 };
    let server = task;
    mockedApi.getTask.mockImplementation(async () => server);
    mockedApi.updateTask.mockImplementationOnce(async () => { server = saved; return saved; })
      .mockRejectedValueOnce(new Error("Notes save failed"));
    function Replace() {
      const { open } = useTaskDetail();
      return <button onClick={() => open(523)}>Replace</button>;
    }
    renderWithProviders(<OpenerHarness taskId={task.id}><Replace /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.clear(title);
    await userEvent.type(title, saved.title);
    setMarkdownValue(await openNotesEditor(), "Unsaved notes");
    fireEvent.click(screen.getByText("Replace"));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(prompt).getByRole("button", { name: strings.save }));
    await within(prompt).findByRole("alert");
    await userEvent.click(within(prompt).getByRole("button", { name: strings.cancel }));
    expect(screen.queryByLabelText(strings.title)).not.toBeInTheDocument();
    expect(markdownValue(screen.getByLabelText(strings.notes))).toBe("Unsaved notes");
    expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, {
      notes: "Unsaved notes", expectedRevision: saved.revision,
    });
  });

  it.each([401, 403, 404])("does not revive a held text save after a denied read and recovery (%s)", async status => {
    const task = makeTask({ id: 520, title: "Readable task" });
    let denied = false;
    mockedApi.getTask.mockImplementation(async () => {
      if (denied) throw Object.assign(new Error("Denied"), { name: "ApiError", status });
      return task;
    });
    let finishSave!: (value: Task) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    function RefreshControl() {
      const { bump } = useRefresh();
      return <button onClick={bump}>Refresh task</button>;
    }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.clear(title);
    await userEvent.type(title, "Held title");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(1));
    denied = true;
    fireEvent.click(screen.getByText("Refresh task"));
    await waitFor(() => expect(screen.queryByRole("heading", { name: task.title })).not.toBeInTheDocument());
    denied = false;
    fireEvent.click(screen.getByText("Refresh task"));
    await waitForTaskTitle(task.title);
    await act(async () => { finishSave({ ...task, title: "Held title", revision: task.revision + 1 }); });
    expect(screen.queryByRole("heading", { name: "Held title" })).not.toBeInTheDocument();
    const freshTitle = await openTitleEditor();
    expect(freshTitle).toHaveValue(task.title);
    expect(freshTitle).toBeEnabled();
    await userEvent.clear(freshTitle);
    await userEvent.type(freshTitle, "Fresh title");
    const saved = { ...task, title: "Fresh title", revision: task.revision + 1 };
    mockedApi.updateTask.mockResolvedValueOnce(saved);
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(task.id, {
      title: "Fresh title", expectedRevision: task.revision,
    }));
  });

  it.each(["checklist", "attachment"] as const)("starts a fresh %s after an authorized reread", async mode => {
    const original = makeTask({ id: 521, title: "Recovered task", notes: "- [ ] Old", revision: 1 });
    const recovered = { ...original, notes: "- [ ] Current", revision: 2 };
    let response: Task | "denied" = original;
    mockedApi.getTask.mockImplementation(async () => {
      if (response === "denied") throw Object.assign(new Error("Denied"), { name: "ApiError", status: 403 });
      return response;
    });
    function RefreshControl() {
      const { bump } = useRefresh();
      return <button onClick={bump}>Refresh task</button>;
    }
    renderWithProviders(<OpenerHarness taskId={original.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(original.title);
    await openTitleEditor();
    let finishUpload!: (value: Awaited<ReturnType<typeof api.uploadPaperlessDocument>>) => void;
    if (mode === "attachment") {
      mockedApi.uploadPaperlessDocument.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: strings.attach }));
      await userEvent.upload(screen.getByLabelText(strings.chooseFile), new File(["pdf"], "retired.pdf"));
    }
    response = "denied";
    fireEvent.click(screen.getByText("Refresh task"));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: strings.paperlessAttachmentTitle })).not.toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: original.title })).not.toBeInTheDocument();
    });
    response = recovered;
    fireEvent.click(screen.getByText("Refresh task"));
    await screen.findByText("Current");
    const notes = mode === "checklist" ? "- [x] Current" : `${recovered.notes}\n\n[receipt.pdf](paperless:91)`;
    mockedApi.updateTask.mockResolvedValueOnce({ ...recovered, notes, revision: 3 });
    if (mode === "checklist") {
      await userEvent.click(screen.getByRole("checkbox"));
    } else {
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: strings.attach }));
      await act(async () => finishUpload({ id: 90, title: "retired", originalFileName: "retired.pdf", mimeType: "application/pdf" }));
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
      await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    }
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(original.id, {
      notes, expectedRevision: recovered.revision,
    }));
  });

  it("starts a fresh checklist after a denied write and an authorized reread", async () => {
    const task = makeTask({ id: 522, title: "Write denied", notes: "- [ ] Current", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "ApiError", status: 403 }));
    function RefreshControl() {
      const { bump } = useRefresh();
      return <button onClick={bump}>Refresh task</button>;
    }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " changed");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(screen.queryByLabelText(strings.title)).not.toBeInTheDocument());
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(1));
    const reads = mockedApi.getTask.mock.calls.length;
    fireEvent.click(screen.getByText("Refresh task"));
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(reads));
    mockedApi.updateTask.mockResolvedValueOnce({ ...task, notes: "- [x] Current", revision: 2 });
    const checkbox = await screen.findByRole("checkbox");
    await waitFor(() => expect(checkbox).toHaveAttribute("aria-disabled", "false"));
    await userEvent.click(checkbox);
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(task.id, {
      notes: "- [x] Current", expectedRevision: task.revision,
    }));
  });

  it("keeps authorized payment output available after a denied text write", async () => {
    const task = makeTask({
      id: 525,
      title: "Payment and text",
      sepaTransfer: {
        recipient: "Synthetic Example",
        iban: "DE36000000000000000000",
        amountCents: 12345,
        remittance: "Invoice",
      },
    });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "ApiError", status: 403 }));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " rejected");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await screen.findByRole("alert");
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(screen.getByRole("button", { name: strings.sepaShowCode })).toBeEnabled());
    expect(screen.getByRole("button", { name: strings.sepaDownloadPng })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: strings.sepaShowCode }));
    expect(await screen.findByRole("dialog", { name: strings.sepaShowCode })).toBeVisible();
  });

  it("does not recover a denied session from a read started before the denial", async () => {
    const task = makeTask({ id: 523, title: "Pending read", notes: "- [ ] Current", revision: 1 });
    let finishOldRead!: (value: Task) => void;
    let finishFreshRead!: (value: Task) => void;
    mockedApi.getTask.mockResolvedValueOnce(task)
      .mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishFreshRead = resolve; }))
      .mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "ApiError", status: 403 }));
    function RefreshControl() {
      const { bump } = useRefresh();
      return <button onClick={bump}>Refresh task</button>;
    }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " changed");
    fireEvent.click(screen.getByText("Refresh task"));
    await waitFor(() => expect(finishOldRead).toBeDefined());
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(screen.queryByLabelText(strings.title)).not.toBeInTheDocument());
    await act(async () => { finishOldRead(task); });
    await waitFor(() => expect(finishFreshRead).toBeDefined());
    expect(screen.getByRole("checkbox")).toHaveAttribute("aria-disabled", "true");
    await act(async () => { finishFreshRead(task); });
    await waitFor(() => expect(screen.getByRole("checkbox")).toHaveAttribute("aria-disabled", "false"));
  });

  it.each([401, 403, 404])("blocks new detail edits after a %s write until an authorized recovery read completes", async status => {
    const task = makeTask({ id: 524, title: "Recovery pending", notes: "Original", status: "captured", revision: 1 });
    const recovered = { ...task, notes: "Current", revision: 2 };
    let finishRead!: (value: Task) => void;
    mockedApi.getTask.mockResolvedValueOnce(task)
      .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }))
      .mockResolvedValue(recovered);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "ApiError", status }));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " rejected");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(finishRead).toBeDefined());
    await waitFor(() => expect(screen.queryByLabelText(strings.title)).not.toBeInTheDocument());
    const titleSection = screen.getByRole("heading", { name: task.title }).closest<HTMLElement>(".field")!;
    const notesSection = screen.getByRole("heading", { name: strings.notes }).closest<HTMLElement>(".task-notes-section")!;
    expect(within(titleSection).getByRole("button", { name: strings.edit })).toBeDisabled();
    expect(within(notesSection).getByRole("button", { name: strings.edit })).toBeDisabled();
    expect(screen.getByRole("button", { name: strings.classifyAsAction })).toBeDisabled();
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(mockedApi.clarifyTask).not.toHaveBeenCalled();
    await act(async () => { finishRead(recovered); });
    const notes = await openNotesEditor();
    expect(markdownValue(notes)).toBe("Current");
    setMarkdownValue(notes, "Fresh notes");
    mockedApi.updateTask.mockResolvedValueOnce({ ...recovered, notes: "Fresh notes", revision: 3 });
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(task.id, {
      notes: "Fresh notes", expectedRevision: recovered.revision,
    }));
  });

  it("guards replacement during a pending text save and retains both drafts after failure", async () => {
    const first = makeTask({ id: 518, title: "First task", notes: "Original notes" });
    const second = makeTask({ id: 519, title: "Second task" });
    mockedApi.getTask.mockImplementation(async (id) => id === first.id ? first : second);
    let reject!: (error: Error) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    function Replacement() {
      const { open } = useTaskDetail();
      return <button onClick={() => open(second.id)}>Replace detail</button>;
    }
    renderWithProviders(<OpenerHarness taskId={first.id}><Replacement /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(first.title);
    const title = await openTitleEditor();
    await userEvent.clear(title);
    await userEvent.type(title, "Unsaved title");
    setMarkdownValue(await openNotesEditor(), "Unsaved notes");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText("Replace detail"));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    expect(within(prompt).getByRole("button", { name: strings.cancel })).toBeDisabled();
    expect(screen.queryByText(second.title)).not.toBeInTheDocument();
    await act(async () => reject(new Error("Save failed")));
    await waitFor(() => expect(within(prompt).getByRole("button", { name: strings.cancel })).toBeEnabled());
    await userEvent.click(within(prompt).getByRole("button", { name: strings.cancel }));
    expect(screen.getByLabelText("Titel")).toHaveValue("Unsaved title");
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Unsaved notes");
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
  });

  it("carries the initiating completion owner into child navigation only", async () => {
    const owner = Symbol("completion-owner");
    const commandEligibility = { id: Symbol("view-command"), active: true };
    const child = makeTask({ id: 43, title: "Child task" });
    mockedApi.getTask.mockImplementation(async id => id === 42 ? makeTask({ id: 42, title: "Parent task", children: [child] }) : child);
    let readHandoff!: () => { completionFeedbackOwner?: symbol; commandEligibility?: typeof commandEligibility } | null;
    let readWorkflow!: () => ReturnType<typeof useTaskWorkflow>["current"];
    function OwnerHarness() {
      const { open, getHandoff } = useTaskDetail();
      readHandoff = getHandoff;
      return <button onClick={() => open(42)}>open parent in source view</button>;
    }
    function CriteriaWorkflowHarness() {
      const detail = useTaskDetail();
      const workflow = useTaskWorkflow();
      readWorkflow = () => workflow.current;
      return (
        <button onClick={() => workflow.open("completeWithCriteria", 43, undefined, detail.getHandoff())}>
          Open child criteria
        </button>
      );
    }
    function UnrelatedOpener() {
      const { open } = useTaskDetail();
      return <button onClick={() => open(43)}>open unrelated child</button>;
    }
    renderWithProviders(
      <>
        <CompletionFeedbackOwnerProvider owner={owner}>
          <TaskCommandEligibilityProvider scope={commandEligibility}>
            <OwnerHarness />
          </TaskCommandEligibilityProvider>
        </CompletionFeedbackOwnerProvider>
        <UnrelatedOpener />
        <TaskDetailSheet />
        <CriteriaWorkflowHarness />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "open parent in source view" }));
    await waitForTaskTitle("Parent task");
    await userEvent.click(await screen.findByRole("button", { name: "Child task" }));
    await waitForTaskTitle("Child task");
    expect(readHandoff()?.completionFeedbackOwner).toBe(owner);
    expect(readHandoff()?.commandEligibility).toBe(commandEligibility);
    await userEvent.click(screen.getByRole("button", { name: "Open child criteria" }));
    expect(readWorkflow()?.completionFeedbackOwner).toBe(owner);
    expect(readWorkflow()?.commandEligibility).toBe(commandEligibility);
    await userEvent.click(screen.getByRole("button", { name: "open unrelated child" }));
    await waitForTaskTitle("Child task");
    expect(readHandoff()?.completionFeedbackOwner).toBeUndefined();
    expect(readHandoff()?.commandEligibility).toBeUndefined();
  });

  it("displays task and project siblings together in their committed order", async () => {
    mockedApi.getTask.mockResolvedValue({
      ...makeTask({ id: 42, title: "Mixed parent", children: [
        makeTask({ id: 44, title: "A moved last", position: 2 }),
        makeTask({ id: 45, title: "C moved first", position: 0 }),
      ] }),
      childStories: [makeProject({ id: 43, title: "B project", position: 1 })],
    });
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    const first = await screen.findByRole("button", { name: "C moved first" });
    const list = first.closest("ul")!;
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      expect.stringContaining("C moved first"),
      expect.stringContaining("B project"),
      expect.stringContaining("A moved last"),
    ]);
  });

  it("refreshes child states at equal parent revision while the edited parent remains open", async () => {
    let child = makeTask({ id: 43, title: "Child to finish", parentTaskId: 42 });
    let parent = makeTask({ id: 42, title: "Parent before edit", children: [child] });
    mockedApi.getTask.mockImplementation(async id => id === parent.id ? parent : child);
    mockedApi.updateTask.mockImplementation(async () => {
      parent = { ...parent, title: "Edited parent", revision: 2 };
      return parent;
    });
    mockedApi.completeTask.mockImplementation(async () => {
      child = { ...child, status: "done", revision: 2 };
      parent = { ...parent, children: [child] };
      return child;
    });
    mockedApi.reopenTask.mockImplementation(async () => {
      child = { ...child, status: "actionable", revision: 3 };
      parent = { ...parent, children: [child] };
      return child;
    });
    renderSheet(parent.id);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle(parent.title);
    const title = await openTitleEditor();
    await userEvent.clear(title);
    await userEvent.type(title, "Edited parent");
    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));
    await waitForTaskTitle("Edited parent");
    const childRow = screen.getByRole("button", { name: child.title }).closest("li")!;
    await userEvent.click(within(childRow).getByRole("button", { name: "Erledigt" }));
    const reopen = await within(childRow).findByRole("button", { name: "Wieder öffnen" });
    expect(parent.revision).toBe(2);
    await userEvent.click(reopen);
    await waitFor(() => expect(mockedApi.reopenTask).toHaveBeenCalledWith(child.id, 2));
  });

  it("loads an opened task despite repeated refreshes while its first response is pending", async () => {
    const task = makeTask({ id: 42, title: "Slow task", repeatAfterDays: 7 });
    let resolve!: (value: typeof task) => void;
    const pending = new Promise<typeof task>((done) => { resolve = done; });
    mockedApi.getTask.mockReturnValueOnce(pending).mockResolvedValue(task);
    let bump!: () => void;
    function RefreshControl() { bump = useRefresh().bump; return null; }
    const rendered = renderWithProviders(
      <OpenerHarness taskId={42}>
        <RefreshControl />
        <TaskDetailSheet />
        <TaskWorkflowHost />
      </OpenerHarness>,
    );
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    expect(within(screen.getByRole("dialog")).getByText(strings.loading)).toBeInTheDocument();
    for (let index = 0; index < 5; index++) act(() => { void bump(); });
    expect(mockedApi.getTask).toHaveBeenCalledOnce();
    await act(async () => resolve(task));
    await waitForTaskTitle("Slow task");
    expect(within(screen.getByRole("dialog")).queryByText(strings.loading)).not.toBeInTheDocument();
    expect(mockedApi.getTask).toHaveBeenCalledTimes(2);
    const historyCalls = mockedApi.getTaskRecurrenceHistory.mock.calls.length;
    await act(async () => Promise.resolve());
    expect(mockedApi.getTask).toHaveBeenCalledTimes(2);
    expect(mockedApi.getTaskRecurrenceHistory).toHaveBeenCalledTimes(historyCalls);
    rendered.unmount();
  });

  it("opening and rerendering task details settles without emitting global refreshes", async () => {
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 42, title: "Read-only open", repeatAfterDays: 7 }));
    function RefreshVersion() {
      const { version } = useRefresh();
      return <output aria-label="refresh version">{version}</output>;
    }
    const rendered = renderWithProviders(
      <OpenerHarness taskId={42}>
        <RefreshVersion />
        <TaskDetailSheet />
        <TaskWorkflowHost />
      </OpenerHarness>,
    );
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Read-only open");
    await act(async () => Promise.resolve());
    const historyCalls = mockedApi.getTaskRecurrenceHistory.mock.calls.length;
    expect(historyCalls).toBeLessThanOrEqual(2);
    expect(mockedApi.getTask).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("refresh version")).toHaveTextContent("0");
    // A replacement opening gets its own read without a global refresh.
    fireEvent.click(screen.getByRole("button", { name: "open", hidden: true }));
    await waitFor(() => expect(mockedApi.getTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.getTaskRecurrenceHistory.mock.calls.length).toBeLessThanOrEqual(historyCalls + 2);
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    expect(screen.getByLabelText("refresh version")).toHaveTextContent("0");
    rendered.unmount();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.getTask.mockReset();
    mockedApi.updateTask.mockReset();
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" })]);
    mockedApi.getTags.mockResolvedValue([makeTag({ id: 10, name: "büro" })]);
    mockedApi.updateTask.mockResolvedValue(makeTask());
    mockedApi.convertTaskToStory.mockResolvedValue(
      makeProject({ id: 80, title: "Projekt aus Erfassung" }),
    );
    mockedApi.createTask.mockResolvedValue(makeTask());
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 80, title: "Projekt aus Erfassung" }),
      tasks: [],
    });
    mockedApi.addCriterion.mockResolvedValue(makeProject());
    mockedApi.updateProject.mockResolvedValue(makeProject());
    mockedApi.setExternalWait.mockResolvedValue(makeTask());
    mockedApi.resolveExternalWait.mockResolvedValue(makeTask());
    mockedApi.transitionTaskStatus.mockResolvedValue(makeTask());
    mockedApi.clarifyTask.mockResolvedValue(makeTask({ status: "actionable" }));
    mockedApi.completeTask.mockResolvedValue(makeTask({ status: "done" }));
    mockedApi.cancelTask.mockResolvedValue(makeTask({ status: "cancelled" }));
    mockedApi.reopenTask.mockResolvedValue(makeTask({ status: "actionable" }));
    mockedApi.addDependency.mockResolvedValue(makeTask());
    mockedApi.getActivity.mockResolvedValue({ items: [], nextCursor: null });
    mockedApi.makeTaskAction.mockResolvedValue(makeTask({ kind: "action" }));
    mockedApi.getTaskRecurrenceHistory.mockResolvedValue({
      summary: { hitCount: 0, missCount: 0, totalCount: 0, hitRate: null },
      occurrences: [],
    });
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 91,
      title: "receipt",
      originalFileName: "receipt.pdf",
      mimeType: "application/pdf",
    });
  });

  it("hands refinement started in task details to the foreground intake route", async () => {
    const task = makeTask({ id: 73, title: "Prepare sample kit", revision: 6 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.startWorkRefinement.mockResolvedValue({ id: "refinement-job" } as never);
    renderWithProviders(<RefinementHandoffHarness taskId={task.id} />);

    await userEvent.click(screen.getByRole("button", { name: "Open task detail" }));
    expect(await screen.findByRole("dialog", { name: "Details" })).toBeInTheDocument();
    const notes = await openNotesEditor();
    setMarkdownValue(notes, "Lokale Notiz bleibt erhalten");
    await userEvent.click(screen.getByRole("button", { name: strings.workRefinement }));
    const exit = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(exit).getByRole("button", { name: strings.discard }));
    await userEvent.click(screen.getByRole("button", { name: "Vorschlag vorbereiten" }));

    const intake = await screen.findByText(/Intake foreground/);
    expect(intake).toHaveTextContent('"targetType":"task"');
    expect(intake).toHaveTextContent('"targetId":73');
    expect(intake).toHaveTextContent('"entry":"task_detail"');
    expect(screen.queryByRole("dialog", { name: "Details" })).not.toBeInTheDocument();
    expect(mockedApi.startWorkRefinement).toHaveBeenCalledWith("task", 73, { expectedRevision: 6, intent: "improve" });

    await userEvent.click(screen.getByRole("button", { name: "Return from intake" }));
    expect(screen.queryByRole("dialog", { name: "Details" })).not.toBeInTheDocument();
  });

  it("shows Calendar export beside Share only for a dated Task", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({
        id: 42,
        title: "Elternabend",
        dueDate: "2026-09-15",
      }),
    );
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));

    await openDetailActions();
    expect(
      await screen.findByRole("button", { name: "Teilen" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "In Kalender" }),
    ).toBeInTheDocument();
  });

  it("renders calendar external references from the detail response", async () => {
    mockedApi.getTask.mockResolvedValue({
      ...makeTask({ id: 42, title: "Elternabend" }),
      externalRefs: [{
        source: "home_assistant_calendar",
        calendarEntityId: "calendar.family",
        uid: "event-1",
        recurrenceId: null,
        summary: "Elternabend",
        start: "2026-10-08T19:00:00+02:00",
        end: "2026-10-08T20:00:00+02:00",
      }],
    });
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    expect(await screen.findByText(/Kalender: Elternabend/)).toBeInTheDocument();
  });

  it("does not show Calendar export for a Task without a deadline", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 42, title: "Ohne Termin", dueDate: null }),
    );
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));

    await openDetailActions();
    expect(
      await screen.findByRole("button", { name: "Teilen" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "In Kalender" }),
    ).not.toBeInTheDocument();
  });

  it("renders ancestor breadcrumbs and swaps the sheet to the clicked task ancestor", async () => {
    mockedApi.getTask.mockImplementation(async (id: number) => {
      if (id === 10) {
        return { ...makeTask({ id: 10, title: "Elternaufgabe" }), ancestors: [] };
      }
      return {
        ...makeTask({ id: 62, title: "Kindaufgabe" }),
        ancestors: [{ id: 10, role: "task" as const, title: "Elternaufgabe" }],
      };
    });
    renderSheet(62);
    await userEvent.click(screen.getByRole("button", { name: "open" }));

    expect(await waitForTaskTitle("Kindaufgabe")).toBeInTheDocument();
    const breadcrumbNav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(breadcrumbNav).getByRole("button", { name: "Elternaufgabe" }),
    ).toBeInTheDocument();

    await userEvent.click(
      within(breadcrumbNav).getByRole("button", { name: "Elternaufgabe" }),
    );

    expect(await waitForTaskTitle("Elternaufgabe")).toBeInTheDocument();
  });

  it("renders no breadcrumb navigation for a root task with no ancestors", async () => {
    mockedApi.getTask.mockResolvedValue({
      ...makeTask({ id: 42, title: "Alleinstehend" }),
      ancestors: [],
    });
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));

    expect(await waitForTaskTitle("Alleinstehend")).toBeInTheDocument();
    expect(
      screen.queryByRole("navigation", { name: "Breadcrumb" }),
    ).not.toBeInTheDocument();
  });

  it.each(["append", "attachment", "save-notes", "save-title"])("keeps newer query text when a %s response settles after a sibling read", async mode => {
    const task = makeTask({ id: 42, title: "Original title", notes: "Original notes", revision: 1 });
    const written = { ...task, revision: 2,
      title: mode === "save-title" ? "Our saved title" : task.title,
      notes: mode === "attachment" ? "Original notes\n\n[receipt.pdf](paperless:91)" : "Our saved notes",
    };
    const latest = { ...written, revision: 3, title: "Newer title", notes: `${written.notes}\n\nOther person's addition` };
    mockedApi.getTask.mockResolvedValueOnce(task).mockResolvedValue(latest);
    mockedApi.appendTaskNotes.mockResolvedValue(written);
    mockedApi.updateTask.mockResolvedValueOnce(written).mockResolvedValue({ ...latest, revision: 4 });
    let releaseSibling!: (value: string) => void;
    const held = new Promise<string>(resolve => { releaseSibling = resolve; });
    const sibling = vi.fn().mockResolvedValueOnce("initial").mockReturnValue(held);
    function SiblingRead() { useAsync(sibling); return null; }
    renderWithProviders(<OpenerHarness taskId={42}><SiblingRead /><TaskDetailSheet /><TaskWorkflowHost /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    if (mode === "append") {
      await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
      setMarkdownValue(screen.getByRole("textbox", { name: strings.appendNote }), "Our saved notes");
      const append = screen.getByRole("button", { name: strings.appendNote });
      expect(append.closest(".sheet-header")).not.toBeNull();
      await userEvent.click(append);
    } else if (mode === "attachment") {
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
      await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    } else if (mode === "save-notes") {
      setMarkdownValue(await openNotesEditor(), written.notes);
      await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    } else {
      const editor = await openTitleEditor();
      await userEvent.clear(editor);
      await userEvent.type(editor, written.title);
      await userEvent.click(screen.getByRole("button", { name: strings.save }));
    }
    // A title editor stays open until its write callback finishes, so use
    // the independently clean notes field to observe the newer query there.
    if (mode === "save-title") await screen.findByText("Other person's addition", { exact: false });
    else await waitForTaskTitle(latest.title);
    await waitFor(() => expect(sibling).toHaveBeenCalledTimes(2));
    // The attachment dialog correctly makes the underlying detail inert.
    const pendingControl = document.querySelector<HTMLButtonElement>(".detail-meta-status-button")!;
    expect(pendingControl).toHaveTextContent(strings.saving);
    expect(pendingControl).toBeDisabled();
    await act(async () => releaseSibling("settled"));
    await waitFor(() => expect(screen.getByRole("button", { name: /Status.*Machbar/ })).toBeEnabled());
    // Read the next editor as a user would; no stale response may reset either baseline.
    expect(await openTitleEditor()).toHaveValue(latest.title);
    await userEvent.click(screen.getByRole("button", { name: strings.cancel }));
    const notesEditor = await openNotesEditor();
    expect(markdownValue(notesEditor)).toBe(latest.notes);
    setMarkdownValue(notesEditor, `${latest.notes}\nOur next edit`);
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(task.id, {
      notes: `${latest.notes}\nOur next edit`, expectedRevision: latest.revision,
    }));
  });

  it.each(["append", "attachment"])("retains confirmed %s text when its detail refresh fails", async mode => {
    const task = makeTask({ id: 42, title: "Original title", notes: "Original notes", revision: 1 });
    const written = { ...task, revision: 2, notes: mode === "attachment"
      ? "Original notes\n\n[receipt.pdf](paperless:91)" : "Original notes\n\nOur addition" };
    mockedApi.getTask.mockResolvedValueOnce(task).mockRejectedValue(new Error("Read offline"));
    mockedApi.appendTaskNotes.mockResolvedValue(written);
    mockedApi.updateTask.mockResolvedValue(written);
    renderSheet(42);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    if (mode === "append") {
      await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
      setMarkdownValue(screen.getByRole("textbox", { name: strings.appendNote }), "Our addition");
      await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
    } else {
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
      await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument());
    }
    expect(await screen.findByRole("alert")).toHaveTextContent(strings.detailRefreshError);
    expect(markdownValue(await openNotesEditor())).toBe(written.notes);
    expect(mockedApi.appendTaskNotes).toHaveBeenCalledTimes(mode === "append" ? 1 : 0);
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(mode === "attachment" ? 1 : 0);
  });

  it("does not append stale notes after a saved edit and failed refresh, and retries the uploaded reference", async () => {
    const task = makeTask({ id: 142, title: "Offline notes", notes: "Original", revision: 1 });
    const saved = { ...task, notes: "Saved notes", revision: 2 };
    const attached = { ...saved, notes: `${saved.notes}\n\n[receipt.pdf](paperless:91)`, revision: 3 };
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValueOnce(saved).mockResolvedValueOnce(attached);
    let bump!: () => Promise<void>;
    function RefreshControl() { bump = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /><TaskWorkflowHost /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    mockedApi.getTask.mockRejectedValue(new Error("Read offline"));
    setMarkdownValue(await openNotesEditor(), saved.notes);
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    expect(await screen.findByRole("alert")).toHaveTextContent(strings.detailRefreshError);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    const dialog = await screen.findByRole("dialog", { name: "Anhang" });
    expect(await within(dialog).findByRole("alert")).toBeVisible();
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
    mockedApi.getTask.mockResolvedValue(saved);
    await act(async () => { await bump(); });
    await userEvent.click(within(dialog).getByRole("button", { name: strings.retry }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, {
      notes: attached.notes, expectedRevision: saved.revision,
    }));
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1);
  });

  it("appends to the latest authorized notes when an upload completes after a newer read", async () => {
    const task = makeTask({ id: 143, title: "Delayed upload", notes: "Original", revision: 1 });
    const latest = { ...task, notes: "Remote addition", revision: 2 };
    const attached = { ...latest, notes: `${latest.notes}\n\n[receipt.pdf](paperless:91)`, revision: 3 };
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValue(attached);
    let finishUpload!: (value: Awaited<ReturnType<typeof api.uploadPaperlessDocument>>) => void;
    mockedApi.uploadPaperlessDocument.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
    let bump!: () => Promise<void>;
    function RefreshControl() { bump = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /><TaskWorkflowHost /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    mockedApi.getTask.mockResolvedValue(latest);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    const readsBeforeRefresh = mockedApi.getTask.mock.calls.length;
    await act(async () => { await bump(); });
    expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(readsBeforeRefresh);
    await act(async () => finishUpload({ id: 91, title: "receipt", originalFileName: "receipt.pdf", mimeType: "application/pdf" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, {
      notes: attached.notes, expectedRevision: latest.revision,
    }));
  });

  it("does not deliver an upload to a replacement opening of the same task", async () => {
    const task = makeTask({ id: 146, title: "Reopened attachment", notes: "Original", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    let finishUpload!: (value: Awaited<ReturnType<typeof api.uploadPaperlessDocument>>) => void;
    mockedApi.uploadPaperlessDocument.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    fireEvent.click(screen.getByText("Retire navigation opening"));
    fireEvent.click(screen.getByText("open", { selector: "button" }));
    await waitForTaskTitle(task.title);
    await act(async () => finishUpload({ id: 91, title: "receipt", originalFileName: "receipt.pdf", mimeType: "application/pdf" }));
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument();
    expect(await waitForTaskTitle(task.title)).toBeVisible();
  });

  it("closes without a write when the current notes already contain the selected attachment", async () => {
    const task = makeTask({ id: 144, title: "Existing attachment", notes: "Notes\n\n[receipt.pdf](paperless:91)", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument());
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("keeps the attachment dialog open when an attachment write has no confirmed receipt", async () => {
    const task = makeTask({ id: 43, title: "Beleg prüfen", notes: "Vorhanden" });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValueOnce(undefined as unknown as typeof task);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);

    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Datei auswählen"),
      new File(["pdf"], "receipt.pdf", { type: "application/pdf" }),
    );

    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("dialog", { name: "Anhang" })).toBeInTheDocument();
  });

  it("uses the confirmed attachment revision for a subsequent checklist toggle", async () => {
    const task = makeTask({ id: 44, title: "Checklist attachment", notes: "- [ ] Item", revision: 1 });
    const attached = { ...task, revision: 2, notes: `${task.notes}\n\n[receipt.pdf](paperless:91)` };
    const checked = { ...attached, revision: 3, notes: attached.notes.replace("[ ]", "[x]") };
    mockedApi.getTask.mockResolvedValueOnce(task).mockResolvedValue(attached);
    mockedApi.updateTask.mockResolvedValueOnce(attached).mockResolvedValueOnce(checked);

    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument());
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThanOrEqual(2));
    const checkbox = await screen.findByRole("checkbox");
    await waitFor(() => expect(checkbox).toBeEnabled());
    await userEvent.click(checkbox);
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, {
      notes: checked.notes, expectedRevision: attached.revision,
    }));
  });

  it("preserves a dirty title while a direct attachment commits", async () => {
    const task = makeTask({ id: 46, title: "Original title", notes: "Notes", revision: 1 });
    const attached = { ...task, revision: 2, notes: "Notes\n\n[receipt.pdf](paperless:91)" };
    mockedApi.getTask.mockResolvedValueOnce(task).mockResolvedValue(attached);
    mockedApi.updateTask.mockResolvedValueOnce(attached).mockResolvedValueOnce({
      ...attached, title: "Draft title", revision: 3,
    });
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.clear(title);
    await userEvent.type(title, "Draft title");
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument());
    expect(screen.getByLabelText("Titel")).toHaveValue("Draft title");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, {
      title: "Draft title", expectedRevision: attached.revision,
    }));
  });

  it("releases a conflicted direct attachment when its dialog is canceled", async () => {
    const task = makeTask({ id: 45, title: "Conflicted attachment", notes: "- [ ] Item", revision: 1 });
    const remote = { ...task, revision: 2, notes: "- [ ] Remote item" };
    const attached = { ...remote, revision: 3, notes: `${remote.notes}\n\n[receipt.pdf](paperless:91)` };
    const checked = { ...attached, revision: 4, notes: attached.notes.replace("[ ]", "[x]") };
    mockedApi.getTask.mockResolvedValueOnce(task).mockResolvedValue(remote);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("stale"), {
      name: "ApiError", code: "stale_write_conflict",
    })).mockImplementationOnce(async () => {
      mockedApi.getTask.mockResolvedValue(attached);
      return attached;
    }).mockResolvedValueOnce(checked);

    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThanOrEqual(2));
    const dialog = screen.getByRole("dialog", { name: "Anhang" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Schließen" }));
    await screen.findByText("Remote item");
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, {
      notes: attached.notes, expectedRevision: remote.revision,
    }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument());
    const checkbox = await screen.findByRole("checkbox");
    await waitFor(() => expect(checkbox).toBeEnabled());
    await userEvent.click(checkbox);
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(3, task.id, {
      notes: checked.notes, expectedRevision: attached.revision,
    }));
  });

  it("retries a conflicted attachment only after a newer read without reuploading", async () => {
    const task = makeTask({ id: 145, title: "Retry attachment", notes: "Original", revision: 1 });
    const remote = { ...task, notes: "Remote notes", revision: 2 };
    const attached = { ...remote, notes: `${remote.notes}\n\n[receipt.pdf](paperless:91)`, revision: 3 };
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("stale"), {
      name: "ApiError", code: "stale_write_conflict",
    })).mockResolvedValueOnce(attached);
    let bump!: () => Promise<void>;
    function RefreshControl() { bump = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /><TaskWorkflowHost /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    const dialog = await screen.findByRole("dialog", { name: "Anhang" });
    await within(dialog).findByRole("alert");
    await userEvent.click(within(dialog).getByRole("button", { name: strings.retry }));
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
    mockedApi.getTask.mockResolvedValue(remote);
    await act(async () => { await bump(); });
    await userEvent.click(within(dialog).getByRole("button", { name: strings.retry }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, {
      notes: attached.notes, expectedRevision: remote.revision,
    }));
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1);
  });

  it("appends a direct attachment through the revision-safe task action", async () => {
    const task = makeTask({ id: 42, title: "Beleg prüfen", notes: "Vorhanden" });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValue({
      ...task,
      notes: "Vorhanden\n\n[receipt.pdf](paperless:91)",
      revision: 2,
    });
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Beleg prüfen");

    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Datei auswählen"),
      new File(["pdf"], "receipt.pdf", { type: "application/pdf" }),
    );

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(42, {
        notes: "Vorhanden\n\n[receipt.pdf](paperless:91)",
        expectedRevision: 1,
      }),
    );
    expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument();
  });

  it("returns focus to Actions after opening and cancelling an attachment", async () => {
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 42, title: "Attachment focus" }));
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Attachment focus");
    const trigger = screen.getByRole("button", { name: strings.detailActions });
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
    const attachment = await screen.findByRole("dialog", { name: "Anhang" });
    expect(screen.queryByRole("dialog", { name: strings.detailActions })).not.toBeInTheDocument();
    await userEvent.click(within(attachment).getByRole("button", { name: "Schließen" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it.each(["append", "attachment"] as const)("ends task %s authoring on denied write while GET stays authorized", async kind => {
    const task = makeTask({ id: 42, title: "Saved task", notes: "Saved notes" });
    mockedApi.getTask.mockResolvedValue(task);
    const cause = Object.assign(new Error("Raw denial"), { name: "ApiError", status: 403 });
    mockedApi.appendTaskNotes.mockRejectedValue(cause);
    mockedApi.updateTask.mockRejectedValue(cause);
    renderSheet(task.id);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle(task.title);
    if (kind === "append") {
      await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
      setMarkdownValue(screen.getByRole("textbox", { name: strings.appendNote }), "Private append");
      await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
    } else {
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: strings.attach }));
      await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    }
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole("textbox", { name: strings.appendNote })).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    expect(screen.getByText(task.notes)).toBeVisible();
    expect(screen.getAllByRole("alert").some(alert => alert.textContent?.includes(strings.error))).toBe(true);
    if (kind === "append") {
      await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
      expect(markdownValue(screen.getByRole("textbox", { name: strings.appendNote }))).toBe("");
    } else {
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: strings.attach }));
      expect(screen.queryByRole("button", { name: strings.retry })).not.toBeInTheDocument();
    }
  });

  it("inserts a header attachment at the active notes cursor without saving", async () => {
    const task = makeTask({ id: 42, title: "Beleg prüfen", notes: "Vorher Nachher" });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Beleg prüfen");
    const notes = await openNotesEditor();
    selectMarkdown(notes, 7);

    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Datei auswählen"),
      new File(["pdf"], "receipt.pdf", { type: "application/pdf" }),
    );

    await waitFor(() =>
      expect(markdownValue(notes)).toBe("Vorher [receipt.pdf](paperless:91)Nachher"),
    );
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("groups a simple document compactly with direct shortcuts and timestamps in history", async () => {
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 42, title: "DB Familienticket" }));
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("DB Familienticket");
    const summary = document.querySelector<HTMLElement>(".detail-summary")!;
    for (const name of ["+ Planen", "+ Deadline hinzufügen", `${strings.taskOwner} + Zuweisen`, "+ Tags", "+ Kontexte", strings.detailMoreOptions]) {
      expect(within(summary).getByRole("button", { name })).toBeVisible();
    }
    expect(screen.queryByRole("button", { name: "Erinnerung" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
    expect(screen.getByText(/Erstellt:/)).not.toBeVisible();
    await userEvent.click(screen.getByText("Letzte Aktivitäten"));
    expect(screen.getByText(/Erstellt:/)).toBeVisible();
    await openDetailActions();
    expect(screen.getByRole("button", { name: "Löschen" })).toHaveClass("action-tile", "action-tile-danger");
  });

  it("deletes a task only after an in-app confirm, not window.confirm", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 42, title: "Nutzloses Ding" }),
    );
    mockedApi.deleteTask.mockResolvedValue(undefined);
    const confirmSpy = vi.spyOn(window, "confirm");
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Nutzloses Ding");

    await userEvent.click(
      screen.getByRole("button", { name: strings.detailActions }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Löschen" }));
    expect(confirmSpy).not.toHaveBeenCalled();

    const confirmDialog = await screen.findByRole("dialog", {
      name: "Aufgabe löschen",
    });
    expect(within(confirmDialog).getByText("Nutzloses Ding")).toBeVisible();

    // Cancelling must not delete anything.
    await userEvent.click(
      within(confirmDialog).getByRole("button", { name: "Abbrechen" }),
    );
    expect(screen.queryByRole("dialog", { name: "Aufgabe löschen" })).not.toBeInTheDocument();
    expect(mockedApi.deleteTask).not.toHaveBeenCalled();

    await waitFor(() => expect(screen.getByRole("button", { name: strings.detailActions })).toHaveFocus());
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: "Löschen" }));
    const reopened = await screen.findByRole("dialog", { name: "Aufgabe löschen" });
    await userEvent.click(within(reopened).getByRole("button", { name: "Löschen" }));

    await waitFor(() => expect(mockedApi.deleteTask).toHaveBeenCalledWith(42));
    confirmSpy.mockRestore();
  });

  it("offers unset optional properties in one labelled menu without duplicating tag/place access", async () => {
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 42, title: "Vollständige Aufgabe", projectId: 7 }));
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Vollständige Aufgabe");
    await openDetailOptions();
    const menu = screen.getByRole("dialog", { name: strings.detailMoreOptions });
    for (const name of ["Erst wieder anzeigen ab …", "Erinnern am …", "Wiederholen alle …", "Priorität setzen …", "Kann erst beginnen nach …"]) {
      expect(within(menu).getByRole("button", { name })).toBeVisible();
    }
    expect(within(menu).queryByRole("button", { name: strings.detailAddWait })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("button", { name: /Tags|Orte/ })).not.toBeInTheDocument();
    await userEvent.click(within(menu).getByRole("button", { name: "Schließen" }));
    expect(screen.getByRole("button", { name: strings.detailMoreOptions })).toHaveFocus();
  });

  it("keeps the contextual Split action and routes header structure through the existing workflow", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({
        id: 42,
        title: "Reparaturziel",
        children: [
          makeTask({ id: 43, parentTaskId: 42, title: "Erledigte Teilaufgabe", status: "done" }),
        ],
      }),
    );
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Reparaturziel");

    expect(
      screen.getByRole("button", { name: "Aufgabe aufteilen" }),
    ).toBeVisible();

    const structureAction = screen.getByRole("button", { name: strings.detailEditStructure });
    expect(structureAction.closest("summary")).toBeNull();
    await userEvent.click(structureAction);
    expect(screen.queryByRole("button", { name: "Aufgabe aufteilen" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: /Struktur/ })).toBeVisible();
  });

  it("offers to mark or unmark a project task as an additional Next Action, but only when it has a project", async () => {
    let current = makeTask({ id: 42, title: "Menü abstimmen", projectId: 7, additionalNextAction: false });
    mockedApi.getTask.mockImplementation(async () => current);
    mockedApi.updateTask.mockImplementation(async (id, input) => {
      current = { ...current, additionalNextAction: input.additionalNextAction ?? current.additionalNextAction, id, revision: current.revision + 1 };
      return current;
    });
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Menü abstimmen");

    await userEvent.click(
      screen.getByRole("button", { name: strings.detailActions }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Als weitere nächste Aktion markieren" }),
    );

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(42, {
        additionalNextAction: true,
        expectedRevision: 1,
      }),
    );
    await openDetailActions();
    await screen.findByRole("button", {
      name: "Nicht mehr als weitere nächste Aktion markieren",
    });
  });

  it("does not offer the additional-Next-Action toggle for a standalone (no-project) task", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 42, title: "Vollständige Aufgabe", projectId: null }),
    );
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Vollständige Aufgabe");

    await userEvent.click(
      screen.getByRole("button", { name: strings.detailActions }),
    );
    expect(
      screen.queryByRole("button", { name: "Als weitere nächste Aktion markieren" }),
    ).not.toBeInTheDocument();
  });

  it("loads task activity only after its collapsed disclosure is opened", async () => {
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 42, title: "Reparaturziel" }));
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Reparaturziel");

    expect(mockedApi.getActivity).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText("Letzte Aktivitäten"));
    await waitFor(() =>
      expect(mockedApi.getActivity).toHaveBeenCalledWith({ taskId: 42, limit: 5 }),
    );
  });

  it("focuses the requested title repair field", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 42, title: "Reparaturziel", dependencies: [], children: [] }),
    );
    renderSheet(42, "title");

    await userEvent.click(screen.getByRole("button", { name: "open" }));

    await waitFor(() => expect(screen.getByLabelText("Titel")).toHaveFocus());
  });

  it("routes dependency focus to the focused prerequisites editor", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({
        id: 42,
        title: "Reparaturziel",
        dependencies: [
          {
            id: 71,
            taskId: 42,
            dependsOnTaskId: 19,
            title: "Freigabe einholen",
            resolved: false,
          },
        ],
      }),
    );
    renderSheet(42, "dependencies");

    await userEvent.click(screen.getByRole("button", { name: "open" }));

    const searchInput = await screen.findByLabelText("Aufgabe suchen, die zuerst erledigt werden muss");
    const removeButton = screen.getByRole("button", { name: "Entfernen" });
    await waitFor(() => expect(searchInput).toHaveFocus());
    expect(removeButton).not.toHaveFocus();
  });

  it("surfaces why a searched task cannot be added as a prerequisite", async () => {
    const task = makeTask({ id: 42, title: "Reparaturziel" });
    const candidate = makeTask({ id: 19, title: "Freigabe einholen" });
    const cycleError = Object.assign(
      new Error("This dependency would create a cycle."),
      {
        name: "ApiError",
        code: "task_dependency_cycle" as const,
      },
    );
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.searchTasks.mockResolvedValue([candidate]);
    mockedApi.addDependency.mockRejectedValue(cycleError);
    renderSheet(42);

    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await userEvent.click(
      screen.getByRole("heading", { name: "Abhängigkeiten", level: 3 }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Voraussetzungen bearbeiten" }),
    );
    await userEvent.type(
      await screen.findByLabelText("Aufgabe suchen, die zuerst erledigt werden muss"),
      "Freigabe",
    );
    const result = await screen.findByRole("button", {
      name: "Abhängigkeit hinzufügen: Freigabe einholen",
    });
    await userEvent.click(result);

    expect(mockedApi.searchTasks).toHaveBeenCalledWith({
      text: "Freigabe",
      kinds: ["action"],
    });
    expect(
      await screen.findByText(
        "„Freigabe einholen“ hängt bereits direkt oder indirekt von „Reparaturziel“ ab. Die umgekehrte Abhängigkeit würde einen Kreis erzeugen.",
      ),
    ).toBeInTheDocument();
    expect(result).toBeInTheDocument();
  });

  it("ranks prerequisite matches before limiting, excludes done candidates, and shows their project context", async () => {
    const existing = makeTask({ id: 18, title: "Schon verknüpft" });
    const task = makeTask({
      id: 42,
      title: "Reparaturziel",
      projectId: 5,
      dependencies: [
        {
          id: 71,
          taskId: 42,
          dependsOnTaskId: existing.id,
          title: existing.title,
          resolved: false,
        },
      ],
    });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.searchTasks.mockResolvedValue([
      task,
      existing,
      makeTask({
        id: 1,
        title: "Freigabe",
        projectId: 9,
        projectTitle: "Bad",
        status: "done",
      }),
      makeTask({
        id: 2,
        title: "Freigabe",
        projectId: 5,
        projectTitle: "Küche",
      }),
      makeTask({
        id: 3,
        title: "Bau Freigabe",
        projectId: 5,
        projectTitle: "Küche",
      }),
      makeTask({
        id: 4,
        title: "Notiz",
        notes: "Freigabe",
        projectId: 5,
        projectTitle: "Küche",
      }),
    ]);
    renderSheet(42);

    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await userEvent.click(
      screen.getByRole("heading", { name: "Abhängigkeiten", level: 3 }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Voraussetzungen bearbeiten" }));
    await userEvent.type(
      await screen.findByLabelText("Aufgabe suchen, die zuerst erledigt werden muss"),
      "Freigabe",
    );

    expect(mockedApi.searchTasks).toHaveBeenCalledWith({
      text: "Freigabe",
      kinds: ["action"],
    });
    const results = await screen.findAllByRole("button", {
      name: /^Abhängigkeit hinzufügen:/,
    });
    expect(results.map((result) => result.textContent)).toEqual([
      "Abhängigkeit hinzufügen: Freigabe · Küche",
      "Abhängigkeit hinzufügen: Bau Freigabe · Küche",
      "Abhängigkeit hinzufügen: Notiz · Küche",
    ]);
  });

  it("shows an existing external wait as a value that opens the follow-up workflow", async () => {
    const task = makeTask({
      id: 42,
      title: "Freigabe",
      externalWait: {
        waitingFor: "Vermieter",
        revisitDate: "2026-09-05",
      },
      blocked: true,
      executable: false,
      scheduledDate: "2026-09-10",
      nextBlockerAttentionDate: "2026-09-05",
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(42);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Freigabe");

    // Waiting is blocker data, never a status.
    expect(screen.queryByLabelText("Status")).not.toBeInTheDocument();
    const waitValue = screen.getByRole("button", {
      name: /Wartet auf Vermieter.*05\.09\.2026/,
    });

    await userEvent.click(waitValue);

    expect(
      await screen.findByRole("heading", { name: "Planung" }),
    ).toBeInTheDocument();
    expect(screen.getByDisplayValue("Vermieter")).toBeInTheDocument();
  });

  it("offers waiting as a lightweight affordance that opens the wait workflow", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 43, title: "Rechnung prüfen" }),
    );
    renderSheet(43);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Rechnung prüfen");

    const planning = screen.getByLabelText(strings.planning);
    const opener = within(planning).getByRole("button", { name: strings.detailAddWait });
    expect(screen.getAllByRole("button", { name: strings.detailAddWait })).toHaveLength(1);
    await userEvent.click(opener);

    // A task with no external wait resolves to the shared planning workflow.
    expect(await screen.findByLabelText("Wartet auf")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Speichern" })).toBeDisabled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: strings.cancel }));
    expect(opener).toHaveFocus();
  });

  it.each(["captured", "someday", "done", "cancelled"] as const)(
    "does not make a missing wait editable for a %s task",
    async (status) => {
      mockedApi.getTask.mockResolvedValue(makeTask({ id: 43, title: "Not ready to wait", status }));
      renderSheet(43);
      await userEvent.click(screen.getByRole("button", { name: "open" }));
      await waitForTaskTitle("Not ready to wait");
      await userEvent.click(screen.getByRole("button", { name: strings.detailAddWait }));
      expect(await screen.findByRole("heading", { name: strings.planning })).toBeInTheDocument();
      expect(screen.queryByLabelText(strings.waitingFor)).not.toBeInTheDocument();
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
      expect(mockedApi.setExternalWait).not.toHaveBeenCalled();
    },
  );

  it("retains cancelled subtask rows and restores focus across a delayed successful batch refresh", async () => {
    sessionStorage.clear();
    let task = makeTask({ id: 43, title: "Known steps", status: "captured", children: [
      makeTask({ id: 44, title: "Existing step", parentTaskId: 43 }),
    ] });
    let releaseRefresh!: () => void;
    const refreshedTask = new Promise<Task>((resolve) => {
      releaseRefresh = () => resolve(task);
    });
    mockedApi.getTask.mockImplementation(async () => task.status === "captured" ? task : refreshedTask);
    mockedApi.createTaskStepBatchForTask.mockImplementation(async () => {
      task = { ...task, revision: task.revision + 1, status: "actionable", children: [
        ...task.children,
        makeTask({ id: 45, parentTaskId: 43, title: "First new step" }),
        makeTask({ id: 46, parentTaskId: 43, title: "Second new step" }),
      ] };
      return { parent: task, tasks: task.children.slice(1) } as never;
    });
    renderSheet(43);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Known steps");
    const opener = screen.getByRole("button", { name: strings.splitTaskAddHeading });
    expect(opener).not.toHaveClass("btn-primary");
    expect(opener.closest(".capture-shape-actions")).toBeNull();
    expect(document.querySelectorAll(".capture-shape-actions button")).toHaveLength(3);
    await userEvent.click(opener);
    let sheet = await screen.findByRole("dialog", { name: strings.splitTask });
    expect(within(sheet).getByText("Existing step")).toBeVisible();
    expect(within(sheet).getByRole("checkbox", { name: strings.stepTreatAsProject })).not.toBeChecked();
    await userEvent.type(within(sheet).getAllByRole("textbox", { name: strings.splitTaskAddHeading })[0]!, "First new step");
    await userEvent.type(within(sheet).getAllByRole("textbox", { name: strings.splitTaskAddHeading })[1]!, "Second new step");
    await userEvent.click(within(sheet).getByRole("button", { name: strings.cancel }));
    expect(opener).toHaveFocus();
    expect(mockedApi.createTaskStepBatchForTask).not.toHaveBeenCalled();
    await userEvent.click(opener);
    sheet = await screen.findByRole("dialog", { name: strings.splitTask });
    expect(within(sheet).getByDisplayValue("First new step")).toBeVisible();
    expect(within(sheet).getByDisplayValue("Second new step")).toBeVisible();
    await userEvent.click(within(sheet).getByRole("button", { name: strings.splitTaskCount(2) }));
    await waitFor(() => expect(mockedApi.createTaskStepBatchForTask).toHaveBeenCalledWith(43, {
      steps: [{ title: "First new step" }, { title: "Second new step" }],
      expectedRevision: 1,
    }));
    expect(mockedApi.convertTaskToStory).not.toHaveBeenCalled();
    await userEvent.click(within(sheet).getByRole("button", { name: strings.cancel }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.splitTask })).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
    await act(async () => releaseRefresh());
    await waitFor(() => expect(opener).not.toBeInTheDocument());
    expect(within(document.querySelector<HTMLElement>(".task-detail-title-field")!).getByRole("button", { name: strings.edit })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Existing step" })).toBeVisible();
    expect(screen.getByRole("button", { name: "First new step" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Second new step" })).toBeVisible();
    sessionStorage.clear();
  });

  it.each(["title", "notes"] as const)("blocks the captured shortcut while %s contains unsaved text", async (field) => {
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 43, title: "Known steps", status: "captured" }));
    renderSheet(43);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Known steps");
    const editor = field === "title" ? await openTitleEditor() : await openNotesEditor();
    if (field === "title") await userEvent.type(editor, " changed");
    else setMarkdownValue(editor, "Unsaved note");
    const opener = screen.getByRole("button", { name: strings.splitTaskAddHeading });
    expect(opener).toBeDisabled();
    await userEvent.click(opener);
    expect(screen.queryByRole("dialog", { name: strings.splitTask })).not.toBeInTheDocument();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("blocks subtask entry during classification and retains the shortcut after a failed classification", async () => {
    const task = makeTask({ id: 43, title: "Known steps", status: "captured" });
    mockedApi.getTask.mockResolvedValue(task);
    let rejectClassification!: (reason: Error) => void;
    mockedApi.clarifyTask.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectClassification = reject;
    }));
    renderSheet(43);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Known steps");
    const opener = screen.getByRole("button", { name: strings.splitTaskAddHeading });
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsAction }));
    expect(opener).toBeDisabled();
    expect(screen.queryByRole("dialog", { name: strings.splitTask })).not.toBeInTheDocument();
    await act(async () => rejectClassification(new Error("Classification failed")));
    await waitFor(() => expect(screen.getByRole("button", { name: strings.splitTaskAddHeading })).toBeEnabled());
    expect(mockedApi.createTaskStepBatchForTask).not.toHaveBeenCalled();
  });

  it.each([
    { status: "actionable" as const },
    { status: "captured" as const, repeatAfterDays: 7 },
    { status: "captured" as const, projectId: 7 },
    { status: "captured" as const, parentTaskId: 7 },
    { status: "captured" as const, kind: "reference" as const },
  ])("does not add the captured shortcut outside its existing eligibility: %j", async (overrides) => {
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 43, title: "Not an inbox leaf", ...overrides }));
    renderSheet(43);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Not an inbox leaf");
    expect(screen.queryByRole("button", { name: strings.splitTaskAddHeading })).not.toBeInTheDocument();
  });

  it("opens the split workflow from the Teilaufgaben section's Aufteilen button", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({
        id: 42,
        title: "Reparaturziel",
        children: [
          makeTask({ id: 43, parentTaskId: 42, title: "Erledigte Teilaufgabe", status: "done" }),
        ],
      }),
    );
    renderSheet(42);

    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle("Reparaturziel");
    await userEvent.click(
      screen.getByRole("heading", { name: "Teilaufgaben", level: 3 }),
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Aufgabe aufteilen" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Aufgabe aufteilen" }),
    ).toBeInTheDocument();
  });

  it.each(["task", "parent", "project", "none"] as const)(
    "labels task ownership accurately for the %s effective source",
    async (source) => {
      mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" })]);
      mockedApi.getTask.mockResolvedValue(makeTask({
        id: 42,
        title: "Owner provenance",
        effectiveOwnerId: source === "none" ? null : 1,
        effectiveOwnerSource: source,
        ownerInheritanceMode: source === "task" ? "explicit" : source === "none" ? "none" : "inherit",
        ownerMemberId: source === "task" ? 1 : null,
      }));
      renderSheet(42);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle("Owner provenance");
      expect(screen.getByRole("button", { name: new RegExp(strings.taskOwner) })).toBeVisible();
      if (source === "project") expect(screen.getByText(strings.ownerInheritedFromProject)).toBeVisible();
      else expect(screen.queryByText(strings.ownerInheritedFromProject)).not.toBeInTheDocument();
      if (source === "parent") expect(screen.getByText(strings.ownerInheritedFromParent)).toBeVisible();
      else expect(screen.queryByText(strings.ownerInheritedFromParent)).not.toBeInTheDocument();
      expect(screen.queryByText(strings.projectOwner)).not.toBeInTheDocument();
    },
  );

  it.each([
    { status: "captured", kind: "action", repeatAfterDays: null },
    { status: "actionable", kind: "reference", repeatAfterDays: null },
    { status: "actionable", kind: "action", repeatAfterDays: 7 },
    { status: "done", kind: "action", repeatAfterDays: null },
    { status: "cancelled", kind: "action", repeatAfterDays: null },
  ] as const)("retains collapsed heading Structure access for $status / $kind / $repeatAfterDays", async (variant) => {
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 42, title: "Structure variant", ...variant }));
    renderSheet(42);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Structure variant");
    const action = screen.getByRole("button", { name: strings.detailEditStructure });
    const disclosure = action.closest("section")!.querySelector("details")!;
    expect(disclosure).not.toHaveAttribute("open");
    expect(action).toBeVisible();
    await userEvent.click(action);
    expect(await screen.findByRole("dialog", { name: `${strings.structure}: Structure variant` })).toBeVisible();
  });

  it("zeigt Projektkontext im Breadcrumb und öffnet die Aufgabenverantwortung im Zuweisen-Workflow", async () => {
    const inheritedTag = makeTag({ id: 11, name: "eilig" });
    mockedApi.getMembers.mockResolvedValue([
      makeMember({ id: 1, name: "Mira" }),
      makeMember({ id: 2, name: "Jonas" }),
    ]);
    const task = makeTask({
      id: 42,
      title: "Bericht schreiben",
      projectId: 7,
      projectTitle: "Jahresbericht",
      projectOwnerMemberId: 1,
      ownerInheritanceMode: "inherit",
      effectiveOwnerId: 1,
      effectiveOwnerSource: "project",
      inheritedOwnerId: 1,
      effectiveTags: [inheritedTag],
      explicitTags: [],
      excludedTagIds: [],
    });
    mockedApi.getTask.mockResolvedValue({ ...task, ancestors: [{ id: 7, role: "story", title: "Jahresbericht" }] });
    mockedApi.updateTask.mockResolvedValue({
      ...task,
      revision: 2,
      ownerMemberId: 2,
      ownerInheritanceMode: "explicit",
    });

    renderSheet(42);
    await userEvent.click(screen.getByText("open"));
    expect(await waitForTaskTitle("Bericht schreiben")).toBeInTheDocument();

    const breadcrumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(breadcrumbs).getByRole("link", { name: "Jahresbericht" })).toHaveAttribute("href", "/projects/7");
    expect(screen.getAllByText("Jahresbericht")).toHaveLength(1);
    expect(screen.getByText("eilig")).toBeInTheDocument();

    // The inherited owner is shown as an effective value, not as an
    // inheritance-mode picker the sheet implements itself.
    expect(
      screen.queryByRole("group", { name: "Zuständig" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(strings.ownerInheritedFromProject)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Aufgabenverantwortung.*Mira/ }));

    await userEvent.click(
      await screen.findByRole("button", { name: "Jonas" }),
    );
    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(42, {
        ownerMemberId: 2,
        ownerInheritanceMode: "explicit",
        expectedRevision: 1,
      }),
    );
  });

  it("shows Tags and contexts as two independently clickable values dispatching their own command", async () => {
    const tag = makeTag({ id: 21, name: "Garten" });
    const context = makePhysicalContext({ externalId: "zone.baumarkt", name: "Baumarkt" });
    const task = makeTask({
      id: 44,
      title: "Erde kaufen",
      effectiveTags: [tag],
      effectiveContexts: [context],
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(44);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Erde kaufen");

    const tagsButton = screen.getByRole("button", { name: /Tags/ });
    const contextsButton = screen.getByRole("button", { name: /Kontexte/ });
    expect(tagsButton).not.toBe(contextsButton);
    expect(within(tagsButton).getByText("Garten")).toBeInTheDocument();
    expect(within(contextsButton).getByText("Baumarkt")).toBeInTheDocument();

    await userEvent.click(contextsButton);
    expect(
      await screen.findByRole("heading", { name: "Kontexte" }),
    ).toBeInTheDocument();
  });

  it("offers lightweight + Tags / + Kontexte affordances when unset, each opening its own command", async () => {
    const task = makeTask({
      id: 45,
      title: "Nackte Aufgabe",
      effectiveTags: [],
      effectiveContexts: [],
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(45);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Nackte Aufgabe");

    expect(screen.getByRole("button", { name: "+ Tags" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ Kontexte" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "+ Kontexte" }));
    expect(
      await screen.findByRole("heading", { name: "Kontexte" }),
    ).toBeInTheDocument();
  });

  it("offers a + Erinnerung affordance when there are no reminders yet, opening the reminders workflow", async () => {
    const task = makeTask({
      id: 46,
      title: "Ohne Erinnerung",
      status: "actionable",
      reminders: [],
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(46);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Ohne Erinnerung");

    await openDetailOptions();
    const addButton = screen.getByRole("button", { name: "Erinnern am …" });
    await userEvent.click(addButton);
    expect(
      await screen.findByRole("heading", { name: /Erinnerungen/ }),
    ).toBeInTheDocument();
  });

  it("offers the + Erinnerung affordance for captured action items", async () => {
    const task = makeTask({
      id: 47,
      title: "Erfassung",
      status: "captured",
      projectId: null,
      parentTaskId: null,
      reminders: [],
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(47);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Erfassung");

    await openDetailOptions();
    await userEvent.click(screen.getByRole("button", { name: "Erinnern am …" }));
    expect(
      await screen.findByRole("heading", { name: /Erinnerungen/ }),
    ).toBeInTheDocument();
  });

  it("shows a compact reminder summary with overflow count and dispatches the reminders command", async () => {
    const task = makeTask({
      id: 48,
      title: "Mehrere Erinnerungen",
      status: "actionable",
      reminders: [
        { id: 1, kind: "absolute", at: "2026-09-01T19:00:00.000Z" },
        { id: 2, kind: "absolute", at: "2026-09-02T08:00:00.000Z" },
        { id: 3, kind: "absolute", at: "2026-09-03T08:00:00.000Z" },
      ],
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(48);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Mehrere Erinnerungen");

    const remindersButton = screen.getByRole("button", { name: /Erinnerung/ });
    expect(remindersButton).toHaveTextContent("+2");

    await userEvent.click(remindersButton);
    expect(
      await screen.findByRole("heading", { name: /Erinnerungen/ }),
    ).toBeInTheDocument();
  });

  it("closes the sheet when following the project context link", async () => {
    const task = makeTask({
      id: 43,
      title: "Bericht prüfen",
      projectId: 7,
      projectTitle: "Jahresbericht",
    });
    mockedApi.getTask.mockResolvedValue({ ...task, ancestors: [{ id: 7, role: "story", title: "Jahresbericht" }] });
    renderSheet(43);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Bericht prüfen");

    await userEvent.click(within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByRole("link", { name: "Jahresbericht" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("bietet ohne Zuständige eine leichte Zuweisen-Aufforderung", async () => {
    const task = makeTask({ id: 57, title: "Verantwortung klären" });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(57);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Verantwortung klären");

    // A shared task without an owner is valid work, so nothing is shown as
    // missing beyond the affordance itself.
    expect(screen.queryByText("Gemeinsam")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: `${strings.taskOwner} + Zuweisen` }));

    await userEvent.click(await screen.findByRole("button", { name: "Mira" }));
    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(57, {
        ownerMemberId: 1,
        ownerInheritanceMode: "explicit",
        expectedRevision: 1,
      }),
    );
  });

  it("zeigt keinen manuellen Heute-Umschalter/-Haken mehr an", async () => {
    const task = makeTask({ id: 44, title: "Keller aufräumen" });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(44);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Keller aufräumen");

    expect(screen.queryByText("Heute erledigen")).not.toBeInTheDocument();
    expect(screen.queryByText("Für heute markieren")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: "Für heute markieren" }),
    ).not.toBeInTheDocument();
  });

  it("shows status as a real button that opens the lifecycle chooser, matching the other meta pills", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 45, title: "Unaufdringliche Details", status: "actionable" }),
    );
    renderSheet(45);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Unaufdringliche Details");

    const heading = screen.getByRole("heading", { name: "Details" });
    const header = heading.closest<HTMLElement>(".sheet-header");
    expect(header).not.toBeNull();
    expect(within(header!).getByRole("button", { name: strings.detailActions })).toBeInTheDocument();
    expect(within(header!).getByRole("button", { name: "Schließen" })).toHaveClass(
      "icon-action-button",
    );

    const statusButton = screen.getByRole("button", { name: /Status.*Machbar/ });
    expect(statusButton).toHaveClass("detail-meta-status-button");
  });

  it.each(["success", "write-failure", "read-failure"])("keeps status feedback through write and reload: %s", async outcome => {
    const original = makeTask({ id: 45, title: "Status feedback", status: "actionable" });
    const confirmed = { ...original, revision: 2, status: "done" as const };
    let finishWrite!: (task: Task) => void;
    let failWrite!: (cause: Error) => void;
    let finishRead!: (task: Task) => void;
    let failRead!: (cause: Error) => void;
    mockedApi.getTask.mockResolvedValueOnce(original).mockImplementation(() => new Promise((resolve, reject) => { finishRead = resolve; failRead = reject; }));
    mockedApi.completeTask.mockImplementation(() => new Promise((resolve, reject) => { finishWrite = resolve; failWrite = reject; }));
    renderSheet(45);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(original.title);
    expect(document.querySelector(".task-detail-title-row .task-row-checkbox")).toBeNull();
    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));
    expect(screen.getByRole("button", { name: /Status.*Wird gespeichert/ })).toBeDisabled();
    if (outcome === "write-failure") {
      await act(async () => failWrite(new Error("Write rejected")));
      expect(screen.getByRole("button", { name: /Status.*Machbar/ })).toBeEnabled();
      expect(await screen.findByRole("alert")).toHaveTextContent("Write rejected");
      expect(mockedApi.getTask).toHaveBeenCalledTimes(1);
      return;
    }
    await act(async () => finishWrite(confirmed));
    await waitFor(() => expect(mockedApi.getTask).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: /Status.*Wird gespeichert/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Status.*Wird gespeichert/ }));
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
    if (outcome === "read-failure") {
      await act(async () => failRead(new Error("Refresh offline")));
      expect(await screen.findByRole("alert")).toHaveTextContent(strings.detailRefreshError);
      expect(screen.getByRole("button", { name: /Status.*Machbar/ })).toBeEnabled();
      mockedApi.getTask.mockResolvedValue(confirmed);
      await userEvent.click(screen.getByRole("button", { name: strings.retry }));
    } else {
      await act(async () => finishRead(confirmed));
    }
    expect(await screen.findByRole("button", { name: /Status.*Erledigt/ })).toBeEnabled();
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
  });

  async function openStatusChoices() {
    await userEvent.click(screen.getByRole("button", { name: /Status/ }));
    return screen.getByRole("group", { name: "Status" });
  }

  it("routes a completion through the shared child-policy lifecycle mutation", async () => {
    const task = makeTask({
      id: 46,
      title: "Status korrekt ändern",
      status: "actionable",
      children: [],
    });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.completeTask.mockResolvedValue({ ...task, status: "done" });
    renderSheet(46);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Status korrekt ändern");

    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));

    await waitFor(() =>
      expect(mockedApi.completeTask).toHaveBeenCalledWith(46, undefined, undefined, 1),
    );
    expect(mockedApi.updateTask).not.toHaveBeenCalledWith(
      46,
      expect.objectContaining({ status: "done" }),
    );
  });

  it("keeps a direct child's decision across an unrelated sibling change", async () => {
    const child = makeTask({ id: 547, title: "Child with steps", revision: 4, parentTaskId: 546,
      children: [makeTask({ id: 548, parentTaskId: 547 })] });
    const sibling = makeTask({ id: 549, parentTaskId: 546, title: "Sibling" });
    const task = makeTask({ id: 546, title: "Outline", children: [child, sibling] });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.completeTask.mockResolvedValue({ ...child, status: "done", revision: 5 });
    let refresh!: () => Promise<void>;
    function RefreshControl() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<OpenerHarness taskId={task.id}><RefreshControl /><TaskDetailSheet /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const row = screen.getByText(child.title).closest("li")!;
    await userEvent.click(within(row).getByRole("button", { name: strings.done }));
    const prompt = await screen.findByRole("dialog", { name: strings.taskHasOpenChildren });
    mockedApi.getTask.mockResolvedValue({ ...task, children: [child, { ...sibling, title: "Changed sibling", revision: 2 }] });
    await act(async () => { await refresh(); });
    expect(await screen.findByText("Changed sibling")).toBeInTheDocument();
    await userEvent.click(within(prompt).getByRole("button", { name: strings.completeChildren }));
    expect(mockedApi.completeTask).toHaveBeenCalledWith(child.id, "complete_children", undefined, child.revision);
  });

  it("shows a retryable policy write failure in the detail prompt", async () => {
    const task = makeTask({ id: 546, title: "Detail policy retry", revision: 7, children: [
      makeTask({ id: 547, parentTaskId: 546 }),
    ] });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.completeTask.mockRejectedValueOnce(new Error("Detail policy failed"))
      .mockResolvedValueOnce({ ...task, revision: 8, status: "done" });
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));
    const prompt = await screen.findByRole("dialog", { name: strings.taskHasOpenChildren });
    await userEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    expect(await within(prompt).findByRole("alert")).toHaveTextContent("Detail policy failed");
    await userEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.completeTask).toHaveBeenNthCalledWith(2, task.id, "leave_open", undefined, 7);
  });

  it("applies a terminal-to-non-terminal status atomically", async () => {
    const task = makeTask({
      id: 47,
      title: "Wieder warten",
      status: "done",
      completedAt: "2026-08-27T10:00:00.000Z",
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(47);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Wieder warten");

    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: "Später" }));

    await waitFor(() =>
      expect(mockedApi.transitionTaskStatus).toHaveBeenCalledWith(
        47,
        "someday",
        undefined,
        1,
      ),
    );
    expect(mockedApi.reopenTask).not.toHaveBeenCalled();
  });

  it("applies a terminal-to-terminal status atomically", async () => {
    const task = makeTask({
      id: 48,
      title: "Doch erledigt",
      status: "cancelled",
      cancelledAt: "2026-08-27T10:00:00.000Z",
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(48);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Doch erledigt");

    const statuses = await openStatusChoices();
    await userEvent.click(within(statuses).getByRole("button", { name: strings.completeTaskAction }));

    await waitFor(() =>
      expect(mockedApi.transitionTaskStatus).toHaveBeenCalledWith(
        48,
        "done",
        undefined,
        1,
      ),
    );
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.reopenTask).not.toHaveBeenCalled();
  });

  it.each([
    { field: "scheduledDate", label: "Geplant für", removeLabel: "Planungsdatum entfernen" },
    { field: "dueDate", label: "Deadline", removeLabel: "Deadline entfernen" },
  ])("plans $field through the one focused planning workflow", async ({ field, label, removeLabel }) => {
    const task = makeTask({ id: 56, title: "Wochenplanung", [field]: "2026-09-04" });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(56);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Wochenplanung");

    // The detail owns no date input; the existing planning value is a
    // command that reaches the same sheet as the rail and keyboard.
    expect(screen.queryByLabelText("Eingeplant für")).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: new RegExp(`${field === "dueDate" ? "Fällig" : "Geplant"}.*04\\.09\\.2026`) }),
    );

    const planning = await screen.findByRole("dialog", { name: "Planung" });
    expect(planning.querySelectorAll(".task-planning-editor:not([hidden])")).toHaveLength(1);
    expect(within(planning).getByLabelText(label)).toHaveFocus();
    await userEvent.click(
      screen.getByRole("button", { name: removeLabel }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(56, {
        [field]: null,
        expectedRevision: 1,
      }),
    );
  });

  it("opens the focused availability workflow from an unset detail value", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 61, title: "Noch nicht verfügbar", notBeforeAt: null }),
    );
    renderSheet(61);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Noch nicht verfügbar");

    await openDetailOptions();
    await userEvent.click(screen.getByRole("button", { name: "Erst wieder anzeigen ab …" }));

    expect(
      await screen.findByRole("dialog", { name: "Planung" }),
    ).toBeInTheDocument();
  });

  it("shows the availability instant and opens the focused availability workflow", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({
        id: 62,
        title: "Abends verfügbar",
        revisitAt: "2026-09-19T18:00:00.000Z",
      }),
    );
    renderSheet(62);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Abends verfügbar");

    await userEvent.click(screen.getByRole("button", { name: /Erst wieder anzeigen ab.*18:00/ }));

    expect(
      await screen.findByRole("dialog", { name: "Planung" }),
    ).toBeInTheDocument();
  });

  it("shows a deadline beside the planned date and edits both in one transaction", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({
        id: 59,
        title: "Fälligkeit planen",
        scheduledDate: "2026-09-10",
        dueDate: "2026-09-20",
      }),
    );
    renderSheet(59);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Fälligkeit planen");

    await userEvent.click(
      screen.getByRole("button", {
        name: /Fällig.*20\.09\.2026/,
      }),
    );

    const dueDate = await screen.findByLabelText("Deadline");
    fireEvent.change(dueDate, { target: { value: "13. September 2026" } });
    fireEvent.blur(dueDate);
    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(59, {
        dueDate: "2026-09-13",
        expectedRevision: 1,
      }),
    );
  });

  it("shows a set priority as a value that opens the priority workflow", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 60, title: "Priorisierte Aufgabe", priority: 3 }),
    );
    renderSheet(60);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Priorisierte Aufgabe");

    expect(screen.queryByLabelText("Priorität")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Priorität.*Normal/ }));

    const choices = await screen.findByRole("group", { name: "Priorität" });
    expect(within(choices).getByRole("button", { name: "2" })).toBeInTheDocument();
    await userEvent.click(within(choices).getByRole("button", { name: "2" }));

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(60, {
        priority: 2,
        expectedRevision: 1,
      }),
    );
  });

  it("keeps authored drafts while opening a same-task priority workflow", async () => {
    const task = makeTask({ id: 60, title: "Original", notes: "Original notes", priority: 3 });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.clear(title);
    await userEvent.type(title, "Draft title");
    const notes = await openNotesEditor();
    setMarkdownValue(notes, "Draft notes");

    await userEvent.click(screen.getByRole("button", { name: /Priorität.*Normal/ }));

    expect(await screen.findByRole("group", { name: "Priorität" })).toBeInTheDocument();
    expect(title).toBeInTheDocument();
    expect(notes).toBeInTheDocument();
    expect(title).toHaveValue("Draft title");
    expect(markdownValue(notes)).toBe("Draft notes");
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  function NavigationHarness({ taskId }: { taskId: number }) {
    const navigate = useNavigate();
    const location = useLocation();
    const detail = useTaskDetail();
    const workflow = useTaskWorkflow();
    const capturedClose = useRef(workflow.closeDetail);
    return <>
      <output data-testid="location">{location.pathname}</output>
      <button onClick={() => navigate(-1)}>Browser Back</button>
      <button onClick={() => workflow.historyChanged()}>Retire navigation opening</button>
      <button onClick={() => capturedClose.current()}>Captured close</button>
      <button onClick={() => { detail.open(taskId + 1); detail.open(taskId + 2); }}>Replace twice</button>
      <button onClick={() => {
        detail.open(taskId + 1);
        workflow.open("plan", taskId, "scheduled", detail.getHandoff());
      }}>Replace then plan</button>
      {(["plan", "availability", "waitingLifecycle"] as const).map(kind =>
        <button key={kind} onClick={() => workflow.open(kind, taskId, "scheduled", detail.getHandoff())}>
          Open {kind}
        </button>,
      )}
    </>;
  }

  it("uses the current detail guard for a close captured before the draft existed", async () => {
    const task = makeTask({ id: 60, title: "Original" });
    mockedApi.getTask.mockResolvedValue(task);
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " draft");
    fireEvent.click(screen.getByText("Captured close"));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(prompt).getByRole("button", { name: strings.cancel }));
    expect(title).toHaveValue("Original draft");
    fireEvent.click(screen.getByText("Captured close"));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.discard }));
    expect(screen.queryByRole("dialog", { name: strings.taskDetails })).not.toBeInTheDocument();
  });

  it("keeps the first exit decision when two replacements are requested together", async () => {
    const task = makeTask({ id: 60, title: "Original" });
    mockedApi.getTask.mockImplementation(async id => makeTask({ id, title: id === 60 ? "Original" : `Task ${id}` }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    fireEvent.click(screen.getByText("Replace twice"));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.discard }));
    await waitForTaskTitle("Task 61");
  });

  it("does not open a preserving workflow over a pending replacement in the same turn", async () => {
    const task = makeTask({ id: 60, title: "Original" });
    mockedApi.getTask.mockImplementation(async id => makeTask({ id, title: id === 60 ? "Original" : `Task ${id}` }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " draft");
    fireEvent.click(screen.getByText("Replace then plan"));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    expect(screen.queryByRole("dialog", { name: strings.planning })).not.toBeInTheDocument();
    await userEvent.click(within(prompt).getByRole("button", { name: strings.discard }));
    await waitForTaskTitle("Task 61");
    expect(screen.queryByRole("dialog", { name: strings.planning })).not.toBeInTheDocument();
  });

  function renderNavigationSheet(taskId: number) {
    return renderWithProviders(
      <OpenerHarness taskId={taskId}>
        <NavigationHarness taskId={taskId} />
        <TaskDetailSheet />
        <TaskWorkflowHost />
      </OpenerHarness>,
      { initialEntries: ["/previous", "/current"] },
    );
  }

  it.each(["direct", "notes", "append"])("protects a pending %s attachment upload from Back and replacement", async mode => {
    const task = makeTask({ id: 60, title: "Attachment upload", notes: "Original", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    const attached = { ...task, revision: 2, notes: "Original\n\n[receipt.pdf](paperless:91)" };
    mockedApi.updateTask.mockResolvedValueOnce(attached);
    let finishUpload!: (value: Awaited<ReturnType<typeof api.uploadPaperlessDocument>>) => void;
    mockedApi.uploadPaperlessDocument.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    if (mode === "direct") {
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    } else {
      if (mode === "notes") await openNotesEditor();
      else await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
      await userEvent.click(screen.getByRole("button", { name: strings.markdownAttachment }));
    }
    await userEvent.upload(screen.getByLabelText(strings.chooseFile), new File(["pdf"], "receipt.pdf"));
    fireEvent.click(screen.getByText("Browser Back"));
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    fireEvent.click(screen.getByText("open", { selector: "button" }));
    expect(screen.getByRole("dialog", { name: strings.paperlessAttachmentTitle })).toBeVisible();
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    await act(async () => finishUpload({ id: 91, title: "receipt", originalFileName: "receipt.pdf", mimeType: "application/pdf" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.paperlessAttachmentTitle })).toBeNull());
    if (mode === "direct") {
      expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, { notes: attached.notes, expectedRevision: 1 });
      fireEvent.click(screen.getByText("Browser Back"));
      await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/previous"));
    } else {
      const editor = screen.getByRole("textbox", { name: mode === "notes" ? strings.notes : strings.appendNote });
      expect(markdownValue(editor)).toContain("[receipt.pdf](paperless:91)");
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
      if (mode === "notes") {
        fireEvent.click(screen.getByText("Browser Back"));
        expect(await screen.findByRole("dialog", { name: strings.discard })).toBeVisible();
      }
    }
  });

  it("keeps Back from losing a pending attachment commit or its retry", async () => {
    const task = makeTask({ id: 61, title: "Attachment commit", notes: "", revision: 1 });
    const attached = { ...task, notes: "[receipt.pdf](paperless:91)", revision: 2 };
    mockedApi.getTask.mockResolvedValue(task);
    let fail!: (error: Error) => void;
    mockedApi.updateTask.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; })).mockResolvedValueOnce(attached);
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.attach }));
    await userEvent.upload(screen.getByLabelText(strings.chooseFile), new File(["pdf"], "receipt.pdf"));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText("Browser Back"));
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    await act(async () => fail(new Error("offline")));
    fireEvent.click(screen.getByText("Browser Back"));
    const dialog = screen.getByRole("dialog", { name: strings.paperlessAttachmentTitle });
    expect(within(dialog).getByRole("alert")).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: strings.retry }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, { notes: attached.notes, expectedRevision: 1 });
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Browser Back"));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/previous"));
  });

  it.each(["plan", "availability", "waitingLifecycle"])(
    "guards both text drafts on Back through a clean %s workflow",
    async kind => {
      const task = makeTask({ id: 60, title: "Original", notes: "Original notes" });
      mockedApi.getTask.mockResolvedValue(task);
      renderNavigationSheet(task.id);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle(task.title);
      const title = await openTitleEditor();
      await userEvent.type(title, " draft");
      const notes = await openNotesEditor();
      setMarkdownValue(notes, "Draft notes");
      fireEvent.click(screen.getByText(`Open ${kind}`, { selector: "button" }));
      expect(await screen.findByRole("dialog", { name: strings.planning })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: strings.discard })).not.toBeInTheDocument();
      const dirtyUnload = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(dirtyUnload);
      expect(dirtyUnload.defaultPrevented).toBe(true);

      fireEvent.click(screen.getByText("Browser Back"));
      const prompt = await screen.findByRole("dialog", { name: strings.discard });
      await userEvent.click(within(prompt).getByRole("button", { name: strings.cancel }));
      expect(screen.getByTestId("location")).toHaveTextContent("/current");
      expect(title).toHaveValue("Original draft");
      expect(markdownValue(notes)).toBe("Draft notes");

      fireEvent.click(screen.getByText("Browser Back"));
      await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
        .getByRole("button", { name: strings.discard }));
      await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/previous"));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
    },
  );

  it("allows reload from a clean planner and warns only after a draft changes", async () => {
    const task = makeTask({ id: 60, title: "Original" });
    mockedApi.getTask.mockResolvedValue(task);
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    fireEvent.click(screen.getByText("Open plan", { selector: "button" }));
    const planning = await screen.findByRole("dialog", { name: strings.planning });
    const cleanUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);
    const date = within(planning).getByLabelText("Geplant für");
    fireEvent.change(date, { target: { value: "10.05.2099" } });
    fireEvent.blur(date);
    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);
  });

  it("does not bypass dirty detail after discarding a dirty planner on Back", async () => {
    const task = makeTask({ id: 60, title: "Original", notes: "Original notes" });
    mockedApi.getTask.mockResolvedValue(task);
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " draft");
    const notes = await openNotesEditor();
    setMarkdownValue(notes, "Draft notes");
    fireEvent.click(screen.getByText("Open plan", { selector: "button" }));
    const planning = await screen.findByRole("dialog", { name: strings.planning });
    const date = within(planning).getByLabelText("Geplant für");
    fireEvent.change(date, { target: { value: "10.05.2099" } });
    fireEvent.blur(date);

    fireEvent.click(screen.getByText("Browser Back"));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.discard }));
    const textPrompt = await screen.findByRole("dialog", { name: strings.discard });
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    await userEvent.click(within(textPrompt).getByRole("button", { name: strings.cancel }));
    expect(title).toHaveValue("Original draft");
    expect(markdownValue(notes)).toBe("Draft notes");
    expect(date).toHaveValue("10.05.2099");
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it.each(["exit", "edit again"])(
    "keeps a confirmed planning save clean after staying at the text guard: %s",
    async next => {
      let task = makeTask({ id: 60, title: "Original", notes: "Original notes" });
      mockedApi.getTask.mockImplementation(async () => task);
      mockedApi.updateTask.mockImplementation(async (_id, patch) => {
        expect(patch.expectedRevision).toBe(task.revision);
        task = { ...task, scheduledDate: patch.scheduledDate ?? task.scheduledDate, revision: task.revision + 1 };
        return task;
      });
      renderNavigationSheet(task.id);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle(task.title);
      const title = await openTitleEditor();
      await userEvent.type(title, " draft");
      const notes = await openNotesEditor();
      setMarkdownValue(notes, "Draft notes");
      fireEvent.click(screen.getByText("Open plan", { selector: "button" }));
      const planning = await screen.findByRole("dialog", { name: strings.planning });
      const date = within(planning).getByLabelText("Geplant für");
      fireEvent.change(date, { target: { value: "10.05.2099" } });
      fireEvent.blur(date);
      fireEvent.click(screen.getByText("Browser Back"));
      await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
        .getByRole("button", { name: strings.save }));
      await waitFor(() => expect(task.revision).toBe(2));
      const textPrompt = await screen.findByRole("dialog", { name: strings.discard });
      await userEvent.click(within(textPrompt).getByRole("button", { name: strings.cancel }));
      expect(screen.getByTestId("location")).toHaveTextContent("/current");
      expect(title).toHaveValue("Original draft");
      expect(markdownValue(notes)).toBe("Draft notes");
      expect(date).toHaveValue("10.05.2099");

      if (next === "edit again") {
        fireEvent.change(date, { target: { value: "11.05.2099" } });
        fireEvent.blur(date);
        fireEvent.click(screen.getByText("Browser Back"));
        await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
          .getByRole("button", { name: strings.save }));
        await waitFor(() => expect(task.revision).toBe(3));
        expect(mockedApi.updateTask).toHaveBeenLastCalledWith(task.id, {
          scheduledDate: "2099-05-11", expectedRevision: 2,
        });
        await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
          .getByRole("button", { name: strings.cancel }));
      }

      fireEvent.click(screen.getByText("Browser Back"));
      await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
        .getByRole("button", { name: strings.discard }));
      await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/previous"));
      expect(mockedApi.updateTask).toHaveBeenCalledTimes(next === "exit" ? 1 : 2);
    },
  );

  it("keeps Back blocked during a failed text exit save and confirms an explicit retry", async () => {
    let task = makeTask({ id: 60, title: "Original" });
    mockedApi.getTask.mockImplementation(async () => task);
    let reject!: (cause: unknown) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    mockedApi.updateTask.mockImplementationOnce(async () => {
      task = { ...task, title: "Original draft", revision: 2 };
      return task;
    });
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " draft");
    fireEvent.click(screen.getByText("Browser Back"));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(prompt).getByRole("button", { name: strings.save }));
    expect(within(prompt).getByRole("button", { name: strings.discard })).toBeDisabled();
    expect(within(prompt).getByRole("button", { name: strings.cancel })).toBeDisabled();
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    await act(async () => reject(new Error("Failed text write")));
    expect(within(prompt).getByRole("alert")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    expect(title).toHaveValue("Original draft");

    await userEvent.click(within(prompt).getByRole("button", { name: strings.save }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/previous"));
    expect(task.title).toBe("Original draft");
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(2);
  });

  it("keeps both drafts after a held planner exit save fails and Back is requested again", async () => {
    const task = makeTask({ id: 60, title: "Original" });
    mockedApi.getTask.mockResolvedValue(task);
    let reject!: (cause: unknown) => void;
    mockedApi.updateTask.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " draft");
    fireEvent.click(screen.getByText("Open plan", { selector: "button" }));
    const planning = await screen.findByRole("dialog", { name: strings.planning });
    const date = within(planning).getByLabelText("Geplant für");
    fireEvent.change(date, { target: { value: "10.05.2099" } });
    fireEvent.blur(date);
    fireEvent.click(screen.getByText("Browser Back"));
    const prompt = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(prompt).getByRole("button", { name: strings.save }));
    expect(within(prompt).getByRole("button", { name: strings.discard })).toBeDisabled();
    expect(within(prompt).getByRole("button", { name: strings.cancel })).toBeDisabled();
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    await act(async () => reject(new Error("Failed planning write")));
    expect(within(prompt).getByRole("alert")).toBeInTheDocument();
    await userEvent.click(within(prompt).getByRole("button", { name: strings.cancel }));
    expect(title).toHaveValue("Original draft");
    expect(date).toHaveValue("10.05.2099");

    fireEvent.click(screen.getByText("Browser Back"));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.discard }));
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    const textPrompt = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(textPrompt).getByRole("button", { name: strings.discard }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/previous"));
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
  });

  it.each((["text", "planner"] as const).flatMap(owner =>
    (["success", "failure", "denied"] as const).map(outcome => ({ owner, outcome })),
  ))(
    "retires a held $owner-navigation continuation before its late $outcome",
    async ({ owner, outcome }) => {
      const task = makeTask({ id: 60, title: "Original" });
      mockedApi.getTask.mockResolvedValue(task);
      let resolve!: (task: Task) => void;
      let reject!: (cause: unknown) => void;
      mockedApi.updateTask.mockImplementationOnce(() => new Promise((ok, fail) => { resolve = ok; reject = fail; }));
      renderNavigationSheet(task.id);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle(task.title);
      if (owner === "text") {
        const title = await openTitleEditor();
        await userEvent.type(title, " draft");
      } else {
        fireEvent.click(screen.getByText("Open plan", { selector: "button" }));
        const planning = await screen.findByRole("dialog", { name: strings.planning });
        const date = within(planning).getByLabelText("Geplant für");
        fireEvent.change(date, { target: { value: "10.05.2099" } });
        fireEvent.blur(date);
      }
      fireEvent.click(screen.getByText("Browser Back"));
      await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
        .getByRole("button", { name: strings.save }));
      fireEvent.click(screen.getByText("Retire navigation opening"));
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle(task.title);
      await act(async () => {
        if (outcome === "success") resolve({ ...task, title: "Original draft", revision: 2 });
        else reject(Object.assign(new Error("Old write failed"), { name: "ApiError", status: outcome === "denied" ? 403 : 503 }));
      });
      expect(screen.getByTestId("location")).toHaveTextContent("/current");
      expect(screen.queryByRole("dialog", { name: strings.discard })).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: task.title })).toBeInTheDocument();
    },
  );

  it("abandons navigation after a denied text save without losing the readable detail", async () => {
    const task = makeTask({ id: 60, title: "Original" });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("Denied"), { name: "ApiError", status: 403 }));
    renderNavigationSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " draft");
    fireEvent.click(screen.getByText("Browser Back"));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.save }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.discard })).not.toBeInTheDocument());
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    await waitFor(() => expect(screen.queryByLabelText(strings.title)).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
    const recoveredTitle = await openTitleEditor();
    expect(recoveredTitle).toHaveValue(task.title);
    await userEvent.type(recoveredTitle, " fresh draft");
    fireEvent.click(screen.getByText("Browser Back"));
    const nextPrompt = await screen.findByRole("dialog", { name: strings.discard });
    await userEvent.click(within(nextPrompt).getByRole("button", { name: strings.cancel }));
    expect(screen.getByTestId("location")).toHaveTextContent("/current");
    expect(screen.getByLabelText(strings.title)).toHaveValue("Original fresh draft");
    fireEvent.click(screen.getByText("Browser Back"));
    await userEvent.click(within(await screen.findByRole("dialog", { name: strings.discard }))
      .getByRole("button", { name: strings.discard }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/previous"));
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
  });

  it.each(["save", "discard"] as const)(
    "makes explicit %s truthful after a property open waits for a failed text save",
    async choice => {
      const task = makeTask({ id: 60, title: "Original", notes: "Original notes" });
      mockedApi.getTask.mockResolvedValue(task);
      let reject!: (cause: unknown) => void;
      mockedApi.updateTask.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
      mockedApi.updateTask.mockResolvedValueOnce({ ...task, title: "Original draft", revision: 2 });
      renderNavigationSheet(task.id);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle(task.title);
      const title = await openTitleEditor();
      await userEvent.type(title, " draft");
      await userEvent.click(screen.getByRole("button", { name: strings.save }));
      fireEvent.click(screen.getByText("Open plan", { selector: "button" }));
      const prompt = await screen.findByRole("dialog", { name: strings.discard });
      expect(within(prompt).getByRole("button", { name: strings.save })).toBeDisabled();
      await act(async () => reject(new Error("Write failed")));
      await userEvent.click(within(prompt).getByRole("button", {
        name: choice === "save" ? strings.save : strings.discard,
      }));
      expect(await screen.findByRole("dialog", { name: strings.planning })).toBeInTheDocument();
      if (choice === "save") {
        expect(mockedApi.updateTask).toHaveBeenCalledTimes(2);
        expect(mockedApi.updateTask).toHaveBeenLastCalledWith(task.id, {
          title: "Original draft", expectedRevision: task.revision,
        });
      } else {
        expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
        expect(title).not.toBeInTheDocument();
        expect(screen.getByRole("heading", { name: "Original", hidden: true })).toBeInTheDocument();
      }
    },
  );

  it.each(["assignOwner", "changeProject"] as const)(
    "guards dirty text before the access-sensitive %s workflow",
    async (kind) => {
      const task = makeTask({ id: 60, title: "Original" });
      mockedApi.getTask.mockResolvedValue(task);
      function OpenWorkflow() {
        const detail = useTaskDetail();
        const workflow = useTaskWorkflow();
        return <button onClick={() => workflow.open(kind, task.id, undefined, detail.getHandoff())}>
          Open access-sensitive workflow
        </button>;
      }
      renderWithProviders(
        <OpenerHarness taskId={task.id}>
          <OpenWorkflow />
          <TaskDetailSheet />
          <TaskWorkflowHost />
        </OpenerHarness>,
      );
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle(task.title);
      const title = await openTitleEditor();
      await userEvent.type(title, " draft");
      fireEvent.click(screen.getByText("Open access-sensitive workflow"));

      const confirmation = await screen.findByRole("dialog", { name: strings.discard });
      await userEvent.click(within(confirmation).getByRole("button", { name: strings.cancel }));
      expect(title).toHaveValue("Original draft");
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
    },
  );

  it("opens an unset priority from More options through the canonical command", async () => {
    mockedApi.getTask.mockResolvedValue(
      makeTask({ id: 62, title: "Schlichte Aufgabe" }),
    );
    renderSheet(62);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Schlichte Aufgabe");

    // Unset rare properties get no value, no affordance and no empty control.
    expect(screen.queryByLabelText("Priorität")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Fällig")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "+ Priorität" }),
    ).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: strings.detailMoreOptions }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Priorität setzen …" }));
    expect(
      await screen.findByRole("group", { name: "Priorität" }),
    ).toBeInTheDocument();
  });

  it("moves an optional priority between add and direct-edit access when set and cleared", async () => {
    let current = makeTask({ id: 62, title: "DB Familienticket", priority: null });
    mockedApi.getTask.mockImplementation(async () => current);
    mockedApi.updateTask.mockImplementation(async (_id, patch) => {
      current = { ...current, priority: patch.priority ?? null, revision: current.revision + 1 };
      return current;
    });
    renderSheet(62);
    await userEvent.click(screen.getByRole("button", { name: "open" }));
    await waitForTaskTitle(current.title);
    await openDetailOptions();
    await userEvent.click(screen.getByRole("button", { name: "Priorität setzen …" }));
    await userEvent.click(await screen.findByRole("button", { name: "2" }));
    const priority = await screen.findByRole("button", { name: "Priorität Hoch" });
    await openDetailOptions();
    expect(screen.queryByRole("button", { name: "Priorität setzen …" })).not.toBeInTheDocument();
    await userEvent.click(within(screen.getByRole("dialog", { name: strings.detailMoreOptions })).getByRole("button", { name: "Schließen" }));
    await userEvent.click(priority);
    await userEvent.click(await screen.findByRole("button", { name: strings.none }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Priorität Hoch" })).not.toBeInTheDocument());
    await openDetailOptions();
    expect(screen.getByRole("button", { name: "Priorität setzen …" })).toBeVisible();
    expect(mockedApi.updateTask).toHaveBeenLastCalledWith(62, { priority: null, expectedRevision: 2 });
  });

  it("shows an active recurrence as a value that opens task planning", async () => {
    const task = makeTask({
      id: 61,
      title: "Filter wechseln",
      scheduledDate: "2026-09-10",
      dueDate: "2026-09-12",
      repeatAfterDays: 7,
      allowedDeviationDays: 2,
    });
    mockedApi.getTask.mockResolvedValue(task);
    renderSheet(61);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Filter wechseln");

    expect(screen.queryByLabelText("Wiederholen nach Tagen")).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: /Wiederholt sich alle 7 Tage/ }),
    );

    expect(await screen.findByLabelText("Wiederholen nach Tagen")).toHaveValue(7);
    expect(screen.getByLabelText("Erlaubte Abweichung in Tagen")).toHaveValue(2);

    await userEvent.click(screen.getByRole("checkbox", { name: "Wiederholung" }));
    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));
    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(61, {
        repeatAfterDays: null,
        allowedDeviationDays: null,
        expectedRevision: 1,
      }),
    );
  });

  it("shows empty and populated recurrence history", async () => {
    const task = makeTask({
      id: 62,
      title: "Pflanzen gießen",
      scheduledDate: "2026-09-10",
      dueDate: "2026-09-11",
      repeatAfterDays: 3,
      allowedDeviationDays: 1,
    });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.getTaskRecurrenceHistory.mockResolvedValue({
      summary: { hitCount: 1, missCount: 1, totalCount: 2, hitRate: 0.5 },
      occurrences: [
        {
          id: 2,
          taskId: 62,
          scheduledDate: "2026-09-07",
          deadlineDate: "2026-09-08",
          completedOn: "2026-09-09",
          completedAt: "2026-09-09T08:00:00.000Z",
          result: "miss",
        },
        {
          id: 1,
          taskId: 62,
          scheduledDate: "2026-09-03",
          deadlineDate: "2026-09-04",
          completedOn: "2026-09-03",
          completedAt: "2026-09-03T08:00:00.000Z",
          result: "hit",
        },
      ],
    });
    renderSheet(62);
    await userEvent.click(screen.getByText("open"));

    expect(
      await screen.findByText(/50\s*%\s*Trefferquote/),
    ).toBeInTheDocument();
    expect(screen.getByText("+1 Treffer")).toBeInTheDocument();
    expect(screen.getByText("−1 Verpasst")).toBeInTheDocument();
    expect(screen.getAllByText("Verpasst")).not.toHaveLength(0);
    expect(screen.getAllByText("Treffer")).not.toHaveLength(0);
  });

  it("schließt einen ausgeschlossenen geerbten Tag über den Umschalter aus", async () => {
    const inheritedTag = makeTag({ id: 11, name: "eilig" });
    const task = makeTask({
      id: 43,
      title: "Angebot prüfen",
      inheritedTags: [inheritedTag],
      effectiveTags: [inheritedTag],
      explicitTags: [],
      excludedTagIds: [],
    });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(43);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Angebot prüfen");

    const metaRow = document.querySelector<HTMLElement>(".detail-summary")!;
    await userEvent.click(within(metaRow).getByRole("button", { name: /^Tags:/ }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Ausschließen" }),
    );
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(43, {
      excludedTagIds: [11],
      expectedRevision: 1,
    }));
  });

  it("persists notes only after their explicit localized Save action", async () => {
    const task = makeTask({ id: 45, title: "Wäsche waschen", notes: "" });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(45);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Wäsche waschen");

    const notesField = await openNotesEditor();
    const saveButton = screen.getByRole("button", {
      name: "Notizen speichern",
    });
    expect(saveButton.closest(".sheet-header")).not.toBeNull();
    expect(saveButton).toBeDisabled();
    setMarkdownValue(notesField, markdownValue(notesField) + "Feinwäsche zuerst");

    expect(saveButton).toBeEnabled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    await userEvent.click(saveButton);
    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(45, {
        notes: "Feinwäsche zuerst",
        expectedRevision: 1,
      }),
    );
  });

  it.each(["success", "failure"] as const)("locks note input during a deferred save and handles %s", async outcome => {
    const task = makeTask({ id: 145, title: "Notizen sichern", notes: "original" });
    mockedApi.getTask.mockResolvedValue(task);
    let resolve!: (saved: typeof task) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<typeof task>((done, fail) => { resolve = done; reject = fail; });
    mockedApi.updateTask.mockImplementationOnce(() => pending);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const editor = await openNotesEditor();
    setMarkdownValue(editor, "submitted");
    await userEvent.click(screen.getByRole("button", { name: "Notizen speichern" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, {
      notes: "submitted", expectedRevision: task.revision,
    }));
    expect(editor.closest("fieldset")).toBeDisabled();
    expect(editor).toHaveAttribute("contenteditable", "false");
    expect(editor).toHaveAttribute("aria-disabled", "true");
    selectMarkdown(editor, "submitted".length);
    fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
    expect(markdownValue(editor)).toBe("submitted");
    expect(screen.getByRole("button", { name: "Fett" })).toBeDisabled();
    if (outcome === "success") {
      await act(async () => resolve({ ...task, notes: "submitted", revision: task.revision + 1 }));
      await waitFor(() => expect(editor).not.toBeInTheDocument());
    } else {
      await act(async () => reject(new Error("Save failed")));
      await waitFor(() => expect(editor).toHaveAttribute("contenteditable", "true"));
      expect(markdownValue(editor)).toBe("submitted");
      fireEvent.keyDown(editor, { key: "Enter", code: "Enter" });
      expect(markdownValue(editor)).toBe("submitted\n");
    }
  });

  it("cancels a notes draft without touching the server", async () => {
    const task = makeTask({ id: 58, title: "Ausflug planen", notes: "Alt" });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(58);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Ausflug planen");

    const notesField = await openNotesEditor();
    const notesContainer = notesField.closest<HTMLElement>(".task-notes-section")!;
    setMarkdownValue(notesField, "");
    setMarkdownValue(notesField, markdownValue(notesField) + "Neue Notiz");
    await userEvent.click(
      within(notesContainer).getByRole("button", { name: "Abbrechen" }),
    );

    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    expect(within(notesContainer).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(notesContainer).getByText("Alt")).toBeInTheDocument();
  });

  it("persists a title only after Edit and explicit Save", async () => {
    const task = makeTask({ id: 46, title: "Einkaufen", notes: "Milch" });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(46);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Einkaufen");

    expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument();
    const titleField = await openTitleEditor();
    const saveButton = screen.getByRole("button", {
      name: "Speichern",
    });
    expect(saveButton.closest(".sheet-header")).not.toBeNull();
    expect(saveButton).toBeDisabled();
    await userEvent.clear(titleField);
    await userEvent.type(titleField, "Einkaufen gehen");

    expect(saveButton).toBeEnabled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    await userEvent.click(saveButton);

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(46, {
        title: "Einkaufen gehen",
        expectedRevision: 1,
      }),
    );
  });

  it("does not let a retired detail opening advance the replacement session revision", async () => {
    const first = makeTask({ id: 463, title: "First opening", revision: 1 });
    const second = makeTask({ id: 464, title: "Second opening", revision: 7 });
    mockedApi.getTask.mockImplementation(async (id) => id === first.id ? first : second);
    let resolveFirst!: (task: typeof first) => void;
    const heldFirst = new Promise<typeof first>((resolve) => { resolveFirst = resolve; });
    mockedApi.updateTask
      .mockImplementationOnce(() => heldFirst)
      .mockResolvedValueOnce({ ...second, title: "Second updated", revision: 8 });
    function SwitchingOpener() {
      const { open } = useTaskDetail();
      const { historyChanged } = useTaskWorkflow();
      return <><button type="button" onClick={historyChanged}>Retire opening</button>
        <button type="button" onClick={() => open(second.id)}>Open second</button></>;
    }

    renderWithProviders(
      <OpenerHarness taskId={first.id}>
        <SwitchingOpener />
        <TaskDetailSheet />
        <TaskWorkflowHost />
      </OpenerHarness>,
    );
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(first.title);
    const firstTitle = await openTitleEditor();
    await userEvent.clear(firstTitle);
    await userEvent.type(firstTitle, "Late first write");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(first.id, {
      title: "Late first write",
      expectedRevision: first.revision,
    }));

    fireEvent.click(screen.getByText("Retire opening"));
    await waitFor(() => expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument());
    await userEvent.click(screen.getByText("Open second"));
    await waitForTaskTitle(second.title);
    await act(async () => resolveFirst({ ...first, title: "Late first write", revision: 2 }));

    const secondTitle = await openTitleEditor();
    await userEvent.clear(secondTitle);
    await userEvent.type(secondTitle, "Second updated");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(second.id, {
      title: "Second updated",
      expectedRevision: second.revision,
    }));
  });

  it("keeps a text draft and its revision when the write has no confirmed receipt", async () => {
    const task = makeTask({ id: 466, title: "Unconfirmed text", notes: "Original notes", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask
      .mockResolvedValueOnce(undefined as unknown as typeof task)
      .mockResolvedValueOnce({ ...task, notes: "Confirmed notes", revision: 2 });
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const notes = await openNotesEditor();
    setMarkdownValue(notes, "Confirmed notes");

    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(1, task.id, {
      notes: "Confirmed notes",
      expectedRevision: task.revision,
    }));
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Confirmed notes");

    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, task.id, {
      notes: "Confirmed notes",
      expectedRevision: task.revision,
    }));
    await waitFor(() => expect(screen.queryByLabelText("Notizen")).not.toBeInTheDocument());
  });

  it("accepts a confirmed unchanged normalized title without advancing its revision", async () => {
    const task = makeTask({ id: 467, title: "Existing title", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValueOnce(task);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " ");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, {
      title: task.title,
      expectedRevision: task.revision,
    }));
    await waitFor(() => expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument());
  });

  it("does not accept an equal-revision response with a different title", async () => {
    const task = makeTask({ id: 468, title: "Existing title", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValueOnce(task);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.clear(title);
    await userEvent.type(title, "Different title");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("Titel")).toHaveValue("Different title");
  });

  it("does not accept a response without a valid revision", async () => {
    const task = makeTask({ id: 469, title: "Existing title", revision: 1 });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockResolvedValueOnce({ ...task, revision: undefined } as unknown as typeof task);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const title = await openTitleEditor();
    await userEvent.type(title, " changed");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("Titel")).toHaveValue("Existing title changed");
  });

  it.each(["title", "notes"] as const)("retries a conflicted %s only explicitly after a compatible read", async (field) => {
    const original = makeTask({ id: 601, revision: 1, title: "Original title", notes: "Original notes" });
    const remote = { ...original, revision: 2, priority: 2 };
    mockedApi.getTask.mockResolvedValueOnce(original).mockResolvedValue(remote);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("stale"), {
      name: "ApiError", code: "stale_write_conflict",
    })).mockResolvedValue({ ...remote, [field]: "Local draft", revision: 3 });
    renderSheet(original.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(original.title);
    if (field === "title") {
      const input = await openTitleEditor();
      await userEvent.clear(input);
      await userEvent.type(input, "Local draft");
    } else {
      setMarkdownValue(await openNotesEditor(), "Local draft");
    }
    const save = () => screen.getByRole("button", { name: field === "title" ? strings.save : strings.saveNotes });
    await userEvent.click(save());
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(1));
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
    await userEvent.click(save());
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, original.id, {
      [field]: "Local draft", expectedRevision: remote.revision,
    }));
  });

  it.each(["title", "notes"] as const)("keeps a dirty %s revision across an unrelated refresh", async (field) => {
    const original = makeTask({ id: 604, revision: 1, title: "Original title", notes: "Original notes", priority: null });
    let current = original;
    mockedApi.getTask.mockImplementation(async () => current);
    mockedApi.updateTask.mockImplementation(async (_id, patch) => {
      if (patch.expectedRevision !== current.revision) {
        throw Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" });
      }
      current = { ...current, priority: patch.priority ?? current.priority, revision: current.revision + 1 };
      return current;
    });
    renderSheet(original.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(original.title);
    if (field === "title") await userEvent.type(await openTitleEditor(), " draft");
    else setMarkdownValue(await openNotesEditor(), "Local notes");
    await userEvent.click(screen.getByRole("button", { name: strings.detailMoreOptions }));
    await userEvent.click(screen.getByRole("button", { name: "Priorität setzen …" }));
    await userEvent.click(within(await screen.findByRole("group", { name: "Priorität" })).getByRole("button", { name: "2" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(original.id, { priority: 2, expectedRevision: 1 }));
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(1));
    await userEvent.click(screen.getByRole("button", { name: field === "title" ? strings.save : strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(original.id, {
      [field]: field === "title" ? "Original title draft" : "Local notes", expectedRevision: 1,
    }));
    await screen.findByText(strings.textConflictOccurred);
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(2);
  });

  it("keeps a conflicted draft disabled until a failed refresh is retried", async () => {
    const original = makeTask({ id: 602, revision: 1, title: "Original title" });
    const remote = { ...original, revision: 2, priority: 2 };
    let recover = false;
    mockedApi.getTask.mockResolvedValueOnce(original).mockImplementation(async () => {
      if (!recover) throw new Error("offline");
      return remote;
    });
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("stale"), {
      name: "ApiError", code: "stale_write_conflict",
    })).mockResolvedValue({ ...remote, title: "Local title", revision: 3 });
    renderSheet(original.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(original.title);
    const title = await openTitleEditor();
    await userEvent.clear(title);
    await userEvent.type(title, "Local title");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await screen.findByText(strings.textConflictReadNeeded);
    await waitFor(() => expect(screen.getByRole("button", { name: strings.retry })).toBeEnabled());
    expect(screen.getByRole("button", { name: strings.save })).toBeDisabled();
    expect(title).toHaveValue("Local title");
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
    recover = true;
    await userEvent.click(screen.getByRole("button", { name: strings.retry }));
    await waitFor(() => expect(screen.getByRole("button", { name: strings.save })).toBeEnabled());
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, original.id, {
      title: "Local title", expectedRevision: remote.revision,
    }));
  });

  it("does not promote a dirty sibling when recovering a compatible notes conflict", async () => {
    const original = makeTask({ id: 603, revision: 1, title: "Original title", notes: "Original notes" });
    const remote = { ...original, revision: 2, title: "Remote title" };
    mockedApi.getTask.mockResolvedValueOnce(original).mockResolvedValue(remote);
    mockedApi.updateTask.mockRejectedValueOnce(Object.assign(new Error("stale"), {
      name: "ApiError", code: "stale_write_conflict",
    })).mockResolvedValue({ ...remote, notes: "Local notes", revision: 3 });
    renderSheet(original.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(original.title);
    await userEvent.type(await openTitleEditor(), " draft");
    setMarkdownValue(await openNotesEditor(), "Local notes");
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(1));
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(2, original.id, {
      notes: "Local notes", expectedRevision: remote.revision,
    }));
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenNthCalledWith(3, original.id, {
      title: "Original title draft", expectedRevision: original.revision,
    }));
  });

  it("lädt bei einem Versionskonflikt neu und lehnt einen automatischen Retry ab", async () => {
    const original = makeTask({
      id: 60,
      revision: 1,
      title: "Gemeinsame Aufgabe",
      notes: "Alt",
    });
    const remote = makeTask({
      ...original,
      revision: 2,
      title: "Remote umbenannt",
      notes: "Auf anderem Gerät geändert",
    });
    mockedApi.getTask.mockResolvedValueOnce(original).mockResolvedValue(remote);
    mockedApi.updateTask
      .mockRejectedValueOnce(
        Object.assign(new Error("stale"), {
          name: "ApiError",
          code: "stale_write_conflict",
        }),
      )
      .mockResolvedValue(
        makeTask({
          ...remote,
          revision: 3,
          notes: "Mein lokaler Entwurf",
        }),
      );

    renderSheet(60);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Gemeinsame Aufgabe");
    const notesField = await openNotesEditor();
    setMarkdownValue(notesField, "");
    setMarkdownValue(notesField, markdownValue(notesField) + "Mein lokaler Entwurf");
    await userEvent.click(
      screen.getByRole("button", {
        name: "Notizen speichern",
      }),
    );

    await screen.findByText(strings.textConflictOccurred);
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(1));
    expect(
      screen.getByText("Remote umbenannt", { selector: "h1" }),
    ).toBeInTheDocument();
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Mein lokaler Entwurf");
    expect(screen.getByText(strings.textConflictChanged)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: strings.saveNotes })).toBeDisabled();
    await userEvent.click(
      screen.getByRole("button", {
        name: "Notizen speichern",
      }),
    );
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(1));
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Mein lokaler Entwurf");
    await userEvent.click(screen.getByRole("button", { name: strings.cancel }));
    expect(markdownValue(await openNotesEditor())).toBe(remote.notes);
  });

  it("disables notes Save again when the draft returns to its baseline", async () => {
    const task = makeTask({ id: 47, title: "Rechnung prüfen", notes: "" });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(47);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Rechnung prüfen");

    const notesField = await openNotesEditor();
    const saveButton = screen.getByRole("button", { name: "Notizen speichern" });

    setMarkdownValue(notesField, markdownValue(notesField) + "Beleg suchen");
    expect(saveButton).toBeEnabled();

    setMarkdownValue(notesField, "");
    expect(saveButton).toBeDisabled();
  });

  it("keeps title Save disabled for an invalid empty draft", async () => {
    const task = makeTask({ id: 48, title: "Termin vereinbaren", notes: "" });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(48);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Termin vereinbaren");

    const titleField = await openTitleEditor();
    const saveButton = screen.getByRole("button", { name: "Speichern" });
    await userEvent.clear(titleField);
    expect(saveButton).toBeDisabled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("behält den Notizentwurf bei einem Reload durch einen anderen Patch auf derselben Aufgabe", async () => {
    const task = makeTask({ id: 49, title: "Garten pflegen", notes: "alt" });
    let current = task;
    mockedApi.getTask.mockImplementation(async () => current);
    mockedApi.updateTask.mockImplementation(async (_id, patch) => {
      if (patch.expectedRevision !== current.revision) {
        throw Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" });
      }
      current = {
        ...current,
        ...(typeof patch.priority === "number" ? { priority: patch.priority } : {}),
        ...(typeof patch.notes === "string" ? { notes: patch.notes } : {}),
        revision: current.revision + 1,
      };
      return current;
    });

    renderSheet(49);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Garten pflegen");

    const notesField = await openNotesEditor();
    setMarkdownValue(notesField, markdownValue(notesField) + " neu");

    // Trigger an unrelated patch (priority change) which reloads this same task.
    await userEvent.click(
      screen.getByRole("button", { name: strings.detailMoreOptions }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Priorität setzen …" }));
    const choices = await screen.findByRole("group", { name: "Priorität" });
    await userEvent.click(within(choices).getByRole("button", { name: "2" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(49, {
      priority: 2,
      expectedRevision: 1,
    }));

    await waitFor(() => expect(screen.queryByRole("group", { name: "Priorität" })).not.toBeInTheDocument());
    expect(notesField).toBeInTheDocument();
    expect(markdownValue(notesField)).toBe("alt neu");
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(49, {
      notes: "alt neu",
      expectedRevision: 1,
    }));
    await screen.findByText(strings.textConflictOccurred);
    await waitFor(() => expect(screen.getByRole("button", { name: strings.saveNotes })).toBeEnabled());
    expect(mockedApi.updateTask).toHaveBeenCalledTimes(2);
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(49, {
      notes: "alt neu",
      expectedRevision: 2,
    }));
    expect(current).toMatchObject({ notes: "alt neu", priority: 2, revision: 3 });
  });

  it("klassifiziert eine Erfassung explizit als machbar und öffnet erst nach Erfolg die nächste", async () => {
    const first = makeTask({ id: 50, title: "Erste Erfassung", needsClarification: true });
    const second = makeTask({ id: 51, title: "Zweite Erfassung", needsClarification: true });
    mockedApi.getTask.mockImplementation(async (id) => (id === 50 ? first : second));

    renderQueueSheet([50, 51]);
    await userEvent.click(screen.getByText("open queue"));
    await waitForTaskTitle("Erste Erfassung");

    expect(screen.queryByRole("button", { name: "Speichern & weiter" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Machbar" }));

    await waitFor(() =>
      expect(mockedApi.clarifyTask).toHaveBeenCalledWith(50, 1),
    );
    expect(await waitForTaskTitle("Zweite Erfassung")).toBeInTheDocument();
  });

  it("behält bei einem Fehler die aktuelle Klärungsaufgabe und zeigt den Fehler an", async () => {
    const task = makeTask({ id: 52, title: "Nicht verlieren", needsClarification: true });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.clarifyTask.mockRejectedValueOnce(
      new Error("Speichern fehlgeschlagen"),
    );

    renderQueueSheet([52, 53]);
    await userEvent.click(screen.getByText("open queue"));
    await waitForTaskTitle("Nicht verlieren");

    await userEvent.click(screen.getByRole("button", { name: "Machbar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Speichern fehlgeschlagen");
    expect(screen.getByRole("alert")).toHaveClass("detail-inline-error");
    expect(screen.getByText("Nicht verlieren", { selector: "h1" })).toBeInTheDocument();
    expect(mockedApi.getTask).toHaveBeenCalledWith(52);
    expect(mockedApi.getTask).not.toHaveBeenCalledWith(53);
  });

  it("klärt bei gewöhnlichem Speichern oder Unschärfe nicht automatisch", async () => {
    const task = makeTask({ id: 54, title: "Roh erfasst", notes: "", needsClarification: true });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(54);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Roh erfasst");

    const notesField = await openNotesEditor();
    setMarkdownValue(notesField, markdownValue(notesField) + "Ergänzung");
    await userEvent.click(
      screen.getByRole("button", { name: "Notizen speichern" }),
    );

    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalled());
    expect(mockedApi.updateTask).toHaveBeenLastCalledWith(54, {
      notes: "Ergänzung",
      expectedRevision: 1,
    });
  });

  it("klassifiziert eine Erfassung explizit als irgendwann", async () => {
    const task = makeTask({ id: 55, title: "Status wählen", needsClarification: true });
    mockedApi.getTask.mockResolvedValue(task);

    renderSheet(55);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Status wählen");

    expect(screen.queryByLabelText("Status")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Später" }));

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(55, {
        status: "someday",
        expectedRevision: 1,
      }),
    );
  });

  it("converts a captured item through the focused workflow without an automatic task-entry continuation", async () => {
    const task = makeTask({
      id: 56,
      title: "Kinderzimmer renovieren",
      notes: "Farbe auswählen",
      needsClarification: true,
    });
    const project = makeProject({
      id: 80,
      title: "Kinderzimmer renovieren",
      notes: "Farbe auswählen",
    });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.convertTaskToStory.mockResolvedValue(project);

    renderQueueSheet([56]);
    await userEvent.click(screen.getByText("open queue"));
    await waitForTaskTitle("Kinderzimmer renovieren");
    await userEvent.click(
      screen.getByRole("button", { name: strings.classifyAsBacklog }),
    );

    await userEvent.click(await screen.findByRole("button", { name: strings.convertToProjectBacklog }));
    await waitFor(() => expect(mockedApi.convertTaskToStory).toHaveBeenCalledWith(56, expect.objectContaining({ status: "backlog", expectedRevision: 1 })));
    expect(screen.queryByRole("dialog", { name: strings.projectTasksTitle })).not.toBeInTheDocument();
  });

  it("opens the converted project document with a creation confirmation", async () => {
    const task = makeTask({
      id: 65,
      title: "Garage aufräumen",
      needsClarification: true,
    });
    const project = makeProject({ id: 81, title: "Garage aufräumen" });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.convertTaskToStory.mockResolvedValue(project);
    mockedApi.getProject.mockResolvedValue({ ...project, tasks: [] });

    function LocationProbe() {
      const location = useLocation();
      return (
        <output data-testid="location">
          {location.pathname}
          {JSON.stringify(location.state)}
        </output>
      );
    }

    renderWithProviders(
      <OpenerHarness taskId={65}>
        <TaskDetailSheet />
        <TaskWorkflowHost />
        <LocationProbe />
      </OpenerHarness>,
    );
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle("Garage aufräumen");
    await userEvent.click(screen.getByRole("button", { name: strings.classifyAsBacklog }));

    await userEvent.click(await screen.findByRole("button", { name: strings.convertToProjectBacklog }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/projects/81{"createdProjectId":81}`,
      ),
    );
  });

  // The `Zum Projekt machen` conversion workflow is now reached only via the
  // row rail's Struktur sheet, not from the task detail's own commands — see
  // `TaskStructureSheet.test.tsx` for its conversion-flow coverage.

  it.each([401, 403, 404])("ends inline task editing when a %s read revokes access", async status => {
    const task = makeTask({ id: 209, title: "Protected task" });
    mockedApi.getTask.mockResolvedValue(task);
    function RefreshControl() {
      const { bump } = useRefresh();
      return <button onClick={bump}>Refresh protected task</button>;
    }
    renderWithProviders(<OpenerHarness taskId={task.id}><TaskDetailSheet /><RefreshControl /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const input = await openTitleEditor();
    await userEvent.type(input, " private draft");
    mockedApi.getTask.mockRejectedValue(Object.assign(new Error("Access denied"), { name: "ApiError", status }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh protected task" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert")).toHaveTextContent(strings.error);
    expect(screen.queryByDisplayValue(/private draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(task.title)).not.toBeInTheDocument();
  });

  it.each(
    (["add", "update", "remove"] as const).flatMap(operation => [401, 403, 404].map(status => ({ operation, status }))),
  )("discards criterion drafts after task criterion $operation returns $status while GET stays authorized", async ({ operation, status }) => {
    const criterion = makeCriterion({ id: 310, workItemId: 209, text: "Saved criterion" });
    const task = makeTask({ id: 209, title: "Task with criteria", acceptanceCriteria: [criterion] });
    mockedApi.getTask.mockResolvedValue(task);
    const cause = Object.assign(new Error("Raw denied criterion"), { name: "ApiError", status });
    mockedApi.addCriterion.mockRejectedValue(cause);
    mockedApi.updateCriterion.mockRejectedValue(cause);
    mockedApi.removeCriterion.mockRejectedValue(cause);
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const row = screen.getByRole("checkbox", { name: criterion.text }).closest<HTMLElement>(".criterion-row")!;
    const addInput = screen.getByPlaceholderText(strings.addCriterionPlaceholder);
    await userEvent.type(addInput, "Private new criterion");
    const reads = mockedApi.getTask.mock.calls.length;
    if (operation === "update") {
      await userEvent.click(within(row).getByRole("button", { name: strings.edit }));
      await userEvent.type(within(row).getByRole("textbox"), " private edit");
      await userEvent.click(within(row).getByRole("button", { name: strings.save }));
    } else if (operation === "add") {
      await userEvent.click(screen.getByRole("button", { name: strings.addCriterion }));
    } else {
      await userEvent.click(within(row).getByRole("button", { name: strings.removeCriterion }));
    }

    expect(await screen.findByRole("alert")).toHaveTextContent(strings.error);
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(reads));
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    expect(addInput).toHaveValue("");
    expect(within(row).getByRole("textbox")).toHaveValue(criterion.text);
    expect(within(row).getByRole("textbox")).toHaveAttribute("readonly");
    await userEvent.click(within(row).getByRole("button", { name: strings.edit }));
    expect(within(row).getByRole("textbox")).toHaveValue(criterion.text);
  });

  it.each(["add", "update"] as const)("preserves the task criterion %s draft on an ordinary outage", async operation => {
    const criterion = makeCriterion({ id: 310, workItemId: 209, text: "Saved criterion" });
    const task = makeTask({ id: 209, title: "Task with criteria", acceptanceCriteria: [criterion] });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.addCriterion.mockRejectedValue(new Error("Offline"));
    mockedApi.updateCriterion.mockRejectedValue(new Error("Offline"));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    const row = screen.getByRole("checkbox", { name: criterion.text }).closest<HTMLElement>(".criterion-row")!;
    if (operation === "add") {
      await userEvent.type(screen.getByPlaceholderText(strings.addCriterionPlaceholder), "Private new criterion");
      await userEvent.click(screen.getByRole("button", { name: strings.addCriterion }));
    } else {
      await userEvent.click(within(row).getByRole("button", { name: strings.edit }));
      await userEvent.type(within(row).getByRole("textbox"), " private edit");
      await userEvent.click(within(row).getByRole("button", { name: strings.save }));
    }
    expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
    if (operation === "add") expect(screen.getByPlaceholderText(strings.addCriterionPlaceholder)).toHaveValue("Private new criterion");
    else {
      expect(within(row).getByRole("textbox")).toHaveValue(`${criterion.text} private edit`);
      expect(within(row).getByRole("textbox")).not.toHaveAttribute("readonly");
    }
  });

  it.each(["another cached task", "same task reopened"])("ignores an obsolete denied criterion write in %s", async replacement => {
    const original = makeTask({ id: 209, title: "Original task", acceptanceCriteria: [makeCriterion({ id: 310, workItemId: 209, text: "Original criterion" })] });
    const next = replacement === "another cached task"
      ? makeTask({ id: 210, title: "Replacement task", acceptanceCriteria: [makeCriterion({ id: 311, workItemId: 210, text: "Replacement criterion" })] })
      : original;
    mockedApi.getTask.mockImplementation(async id => id === original.id ? original : next);
    let deny!: (cause: unknown) => void;
    mockedApi.updateCriterion.mockReturnValue(new Promise((_resolve, reject) => { deny = reject; }));
    function OpeningControls() {
      const { open, close } = useTaskDetail();
      return <><button onClick={() => open(original.id)}>Open original criteria</button><button onClick={() => open(next.id)}>Open replacement criteria</button><button onClick={close}>Close criteria opening</button></>;
    }
    renderWithProviders(<><OpeningControls /><TaskDetailSheet /></>);
    if (replacement === "another cached task") {
      await userEvent.click(screen.getByRole("button", { name: "Open replacement criteria" }));
      await waitForTaskTitle(next.title);
    }
    fireEvent.click(screen.getByRole("button", { name: "Open original criteria", hidden: true }));
    await waitForTaskTitle(original.title);
    const oldRow = screen.getByRole("checkbox", { name: "Original criterion" }).closest<HTMLElement>(".criterion-row")!;
    await userEvent.click(within(oldRow).getByRole("button", { name: strings.edit }));
    await userEvent.type(within(oldRow).getByRole("textbox"), " old draft");
    await userEvent.click(within(oldRow).getByRole("button", { name: strings.save }));
    if (replacement === "same task reopened") {
      fireEvent.click(screen.getByRole("button", { name: "Close criteria opening", hidden: true }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Open replacement criteria", hidden: true }));
    await waitForTaskTitle(next.title);
    const currentRow = screen.getByRole("checkbox", { name: next.acceptanceCriteria[0]!.text }).closest<HTMLElement>(".criterion-row")!;
    await userEvent.click(within(currentRow).getByRole("button", { name: strings.edit }));
    await userEvent.type(within(currentRow).getByRole("textbox"), " current draft");
    await act(async () => { deny(Object.assign(new Error("Old denial"), { name: "ApiError", status: 403 })); });
    expect(within(currentRow).getByRole("textbox")).toHaveValue(`${next.acceptanceCriteria[0]!.text} current draft`);
    expect(within(currentRow).getByRole("textbox")).not.toHaveAttribute("readonly");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each(
    (["title", "notes"] as const).flatMap(field => [401, 403, 404].map(status => ({ field, status }))),
  )("discards the task $field draft on mutation $status even when GET remains authorized", async ({ field, status }) => {
    const task = makeTask({ id: 209, title: "Saved task title", notes: "Saved task notes" });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValue(Object.assign(new Error("Do not display raw denial"), { name: "ApiError", status }));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    if (field === "title") {
      await userEvent.type(await openTitleEditor(), " private draft");
    } else {
      setMarkdownValue(await openNotesEditor(), "private draft");
    }
    const reads = mockedApi.getTask.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: field === "title" ? strings.save : strings.saveNotes }));

    expect(await screen.findByRole("alert")).toHaveTextContent(strings.error);
    await waitFor(() => expect(mockedApi.getTask.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByLabelText(field === "title" ? strings.title : strings.notes)).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    expect(screen.getByText(task.notes)).toBeVisible();
    if (field === "title") expect(await openTitleEditor()).toHaveValue(task.title);
    else expect(markdownValue(await openNotesEditor())).toBe(task.notes);
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
  });

  it.each(["title", "notes"] as const)("preserves the task %s draft on a network write failure", async field => {
    const task = makeTask({ id: 209, title: "Saved title", notes: "Saved notes" });
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.updateTask.mockRejectedValue(new Error("Offline"));
    renderSheet(task.id);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    if (field === "title") await userEvent.type(await openTitleEditor(), " draft");
    else setMarkdownValue(await openNotesEditor(), "notes draft");
    await userEvent.click(screen.getByRole("button", { name: field === "title" ? strings.save : strings.saveNotes }));
    await screen.findByRole("alert");
    if (field === "title") expect(screen.getByLabelText(strings.title)).toHaveValue(`${task.title} draft`);
    else expect(markdownValue(screen.getByLabelText(strings.notes))).toBe("notes draft");
  });

  it.each(["another task", "same task reopened"])("ignores an old denied write after opening %s", async replacement => {
    const task = makeTask({ id: 209, title: "First task" });
    const nextTask = makeTask({ id: replacement === "another task" ? 210 : task.id, title: "Next opening", revision: 2 });
    mockedApi.getTask.mockImplementation(async id => id === task.id ? task : nextTask);
    let deny!: (cause: unknown) => void;
    mockedApi.updateTask.mockReturnValue(new Promise((_resolve, reject) => { deny = reject; }));
    function OpeningControls() {
      const { open } = useTaskDetail();
      const { historyChanged } = useTaskWorkflow();
      return <><button onClick={historyChanged}>Retire opening</button><button onClick={() => open(nextTask.id)}>Replace opening</button></>;
    }
    renderWithProviders(<OpenerHarness taskId={task.id}><TaskDetailSheet /><OpeningControls /></OpenerHarness>);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await userEvent.type(await openTitleEditor(), " old draft");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    mockedApi.getTask.mockResolvedValue(nextTask);
    fireEvent.click(screen.getByRole("button", { name: "Retire opening", hidden: true }));
    await waitFor(() => expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Replace opening", hidden: true }));
    await waitForTaskTitle(nextTask.title);
    const settle = async () => {
      await act(async () => { deny(Object.assign(new Error("Old denial"), { name: "ApiError", status: 403 })); });
    };
    if (replacement === "same task reopened") {
      const titleField = screen.getByRole("heading", { name: nextTask.title }).closest<HTMLElement>(".field")!;
      const edit = within(titleField).getByRole("button", { name: strings.edit });
      expect(edit).toBeDisabled();
      await settle();
      await waitFor(() => expect(edit).toBeEnabled());
      await userEvent.type(await openTitleEditor(), " new draft");
    } else {
      await userEvent.type(await openTitleEditor(), " new draft");
      await settle();
    }
    expect(screen.getByLabelText(strings.title)).toHaveValue(`${nextTask.title} new draft`);
  });

  it.each(["action", "reference"] as const)("edits %s discussion nomination from details through the canonical task command", async (kind) => {
    const task = makeTask({ id: 209, title: "Gemeinsam besprechen", kind });
    mockedApi.getTask.mockResolvedValueOnce(task).mockResolvedValue({ ...task, revision: 2, discussionRequested: true });
    mockedApi.updateTask.mockResolvedValue({ ...task, revision: 2, discussionRequested: true });
    renderSheet(209);
    await userEvent.click(screen.getByText("open"));
    await waitForTaskTitle(task.title);
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: "Für Besprechung vormerken" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(209, {
      discussionRequested: true, expectedRevision: 1,
    }));
    await openDetailActions();
    expect(screen.getByRole("button", { name: strings.removeDiscussion })).toBeVisible();
  });

  describe("reference variant", () => {
    it("hides task-only sections and shows a promotion action for a reference", async () => {
      mockedApi.getTask.mockResolvedValue(
        makeTask({
          id: 70,
          kind: "reference",
          title: "Unterkunft",
          notes: "https://camping-wang.ch/\n\nGute Lage.",
          status: "captured",
          projectId: 5,
          projectTitle: "Schweiz Urlaub",
        }),
      );
      renderSheet(70);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle("Unterkunft");

      expect(screen.queryByRole("group", { name: strings.status })).not.toBeInTheDocument();
      expect(screen.queryByText(strings.dependencies)).not.toBeInTheDocument();
      expect(screen.queryByText(strings.addOwner)).not.toBeInTheDocument();
      expect(
        within(
          document.querySelector(".task-detail-reference-header") as HTMLElement,
        ).getByRole("link", { name: /camping-wang\.ch/ }),
      ).toHaveAttribute("href", "https://camping-wang.ch/");
      expect(
        screen.getByRole("button", { name: strings.makeAction }),
      ).toBeInTheDocument();
    });

    it("promotes a reference to an action via the detail sheet", async () => {
      mockedApi.getTask.mockResolvedValue(
        makeTask({ id: 71, kind: "reference", title: "Fahrplan" }),
      );
      renderSheet(71);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle("Fahrplan");

      await userEvent.click(screen.getByRole("button", { name: strings.makeAction }));

      await waitFor(() => expect(mockedApi.makeTaskAction).toHaveBeenCalledWith(71, 1));
    });

    it("resolves re-clarification from details without changing an active task's status", async () => {
      const task = makeTask({
        id: 72,
        title: "Geplante Aufgabe erneut klären",
        status: "actionable",
        needsClarification: true,
        scheduledDate: "2026-10-12",
      });
      mockedApi.getTask.mockResolvedValue(task);
      mockedApi.clarifyTask.mockResolvedValue({ ...task, revision: 2, needsClarification: false });
      renderSheet(72);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle("Geplante Aufgabe erneut klären");

      await openDetailActions();
      expect(screen.getByRole("button", { name: "Später klären" })).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Jetzt klären" }));
      await waitFor(() => expect(mockedApi.clarifyTask).toHaveBeenCalledWith(72, 1));
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Jetzt klären" })).not.toBeInTheDocument();
    });

    it("defers only the clarification reminder from details and leaves cancellation untouched", async () => {
      const task = makeTask({
        id: 73,
        title: "Geplante Aufgabe später klären",
        status: "actionable",
        needsClarification: true,
        scheduledDate: "2026-10-12",
        reminders: [{ id: 9, kind: "absolute", at: "2026-10-13T08:00:00.000Z" }],
      });
      mockedApi.getTask.mockResolvedValue(task);
      mockedApi.deferTaskClarification.mockResolvedValue({
        ...task,
        revision: 2,
        clarificationRevisitDate: "2999-01-01",
      });
      renderSheet(73);
      await userEvent.click(screen.getByText("open"));
      await waitForTaskTitle("Geplante Aufgabe später klären");
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: "Später klären" }));

      const dialog = screen.getByRole("dialog", { name: "Klärung zurückstellen" });
      expect(within(dialog).getByText(/Die Aufgabe bleibt wie geplant/)).toBeInTheDocument();
      const dateInput = within(dialog).getByLabelText("Erneut in den Eingang aufnehmen am");
      await userEvent.clear(dateInput);
      await userEvent.type(dateInput, "2999-01-01");
      await userEvent.click(within(dialog).getByRole("button", { name: "Abbrechen" }));
      expect(mockedApi.deferTaskClarification).not.toHaveBeenCalled();

      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: "Später klären" }));
      const reopenedDialog = screen.getByRole("dialog", { name: "Klärung zurückstellen" });
      const reopenedDateInput = within(reopenedDialog).getByLabelText("Erneut in den Eingang aufnehmen am");
      await userEvent.clear(reopenedDateInput);
      await userEvent.type(reopenedDateInput, "2999-01-01");
      await userEvent.click(within(reopenedDialog).getByRole("button", { name: "Speichern" }));
      await waitFor(() => expect(mockedApi.deferTaskClarification).toHaveBeenCalledWith(73, "2999-01-01", 1));
      expect(mockedApi.updateTask).not.toHaveBeenCalledWith(73, expect.objectContaining({ revisitAt: expect.anything() }));
    });
  });
});
