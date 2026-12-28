import { useProjectActions } from "../lib/useProjectActions";
import { useTaskActions } from "../lib/useTaskActions";
import { useRefresh } from "../lib/refresh";
import { markdownValue, selectMarkdown, setMarkdownValue } from "../test/markdownEditor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { projectWorkflowLabel } from "../lib/projectWorkflow";
import type { Task } from "@machbar/shared";
import { Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import {
  makeCriterion,
  makeMember,
  makePhysicalContext,
  makeProject,
  makeTag,
  makeTask,
} from "../test/fixtures";
import { renderWithProviders } from "../test/testUtils";
import { ProjectDetailPage } from "./ProjectDetailPage";
import { de as strings } from "../i18n/de";
import { useTaskDetail } from "../lib/taskDetailContext";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { TaskDetailSheet } from "../components/TaskDetailSheet";
import { TaskWorkflowHost } from "../components/TaskWorkflowHost";
import { ProjectWorkflowHost } from "../components/ProjectWorkflowHost";
import { TaskDeepLinkPage } from "./TaskDeepLinkPage";

vi.mock("../lib/api", () => ({
  paperlessDocumentDownloadUrl: (id: number) =>
    `/api/integrations/paperless/documents/${id}/download`,
  paperlessDocumentPreviewUrl: (id: number) =>
    `/api/integrations/paperless/documents/${id}/preview`,
  paperlessDocumentThumbnailUrl: (id: number) =>
    `/api/integrations/paperless/documents/${id}/thumbnail`,
  api: {
    createTaskStepBatchForProject: vi.fn(),
    getMembers: vi.fn(),
    getProject: vi.fn(),
    deleteProject: vi.fn(),
    createProject: vi.fn(),
    getTags: vi.fn(),
    getProjects: vi.fn(),
    searchTasks: vi.fn(),
    getHomeAssistantStatus: vi.fn(),
    getTask: vi.fn(),
    updateTask: vi.fn(),
    checkCriterion: vi.fn(),
    updateProject: vi.fn(),
    appendProjectNotes: vi.fn(),
    completeProject: vi.fn(),
    returnProjectToBacklog: vi.fn(),
    activateProject: vi.fn(),
    acknowledgeProjectReview: vi.fn(),
    startWorkRefinement: vi.fn(),
    convertStoryToTask: vi.fn(),
    getActivity: vi.fn(),
    uploadPaperlessDocument: vi.fn(),
    searchPaperlessDocuments: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);

async function openDetailActions() {
  await screen.findByRole("heading", { level: 1 });
  await userEvent.click(detailActionsTrigger());
}

function detailActionsTrigger() {
  return within(document.querySelector<HTMLElement>(".project-page-actions")!).getByRole("button", { name: strings.detailActions });
}

async function openStatusActions() {
  await userEvent.click(screen.getByRole("button", { name: strings.changeProjectStatus }));
}


function ProjectRouteLocation() {
  const location = useLocation();
  const reviewReturn = (
    location.state as {
      reviewReturn?: { issueKey: string };
    } | null
  )?.reviewReturn;
  return (
    <output aria-label="project-route">
      {location.pathname}
      {location.search}|{reviewReturn?.issueKey ?? "none"}
    </output>
  );
}

function TaskRouteState() {
  const { openTaskId, focusField, open } = useTaskDetail();
  return (
    <>
      <output aria-label="task-route-state">
        {openTaskId ?? "none"}|{focusField ?? "none"}
      </output>
      <TaskWorkflowRouteState />
      <button type="button" onClick={() => open(8)}>Open another task</button>
      <PlanAnotherTaskControl />
    </>
  );
}

function PlanAnotherTaskControl() {
  const { open } = useTaskWorkflow();
  return (
    <button type="button" onClick={() => open("plan", 8)}>
      Plan another task
    </button>
  );
}

function TaskWorkflowRouteState() {
  const { current } = useTaskWorkflow();
  return (
    <output aria-label="task-workflow-state">
      {current?.kind ?? "none"}|{current?.taskId ?? "none"}
    </output>
  );
}

function TaskDetailHost() {
  const { openTaskId } = useTaskDetail();
  return openTaskId === null ? null : <TaskDetailSheet />;
}

function RouteControls() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  return (
    <>
      <button type="button" onClick={() => navigate(-1)}>Back</button>
      <button type="button" onClick={() => navigate(1)}>Forward</button>
      <button type="button" onClick={() => navigate("/projects")}>Leave project</button>
      <button type="button" onClick={() => navigate("/projects/43")}>
        Navigate to another project
      </button>
      <button type="button" onClick={() => navigate("/projects/42?focus=planning")}>
        Navigate to planning
      </button>
      <button
        type="button"
        onClick={() =>
          navigate("/projects/42", {
            state: {
              reviewReturn: {
                issueKey: "project:42:missing_driver:",
                issueIndex: 0,
              },
            },
          })
        }
      >
        Open from Review
      </button>
      <button
        type="button"
        onClick={() => {
          const next = new URLSearchParams(searchParams);
          next.delete("focus");
          setSearchParams(next);
        }}
      >
        Remove planning focus
      </button>
    </>
  );
}

function renderProjectRoute(entry: string, initialEntries = [entry]) {
  return renderWithProviders(
    <>
      <Routes>
        <Route path="/projects/:id" element={<ProjectDetailPage />} />
        <Route path="/projects" element={<p>Projects destination</p>} />
        <Route path="/tasks/:id" element={<TaskDeepLinkPage />} />
        <Route path="/more/review" element={<p>Review destination</p>} />
      </Routes>
      <TaskDetailHost />
      <TaskWorkflowHost />
      <ProjectWorkflowHost />
      <ProjectRouteLocation />
      <TaskRouteState />
      <RouteControls />
    </>,
    { initialEntries },
  );
}

describe("ProjectDetailPage task explanations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage?.clear();
    window.sessionStorage?.clear();
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" })]);
    mockedApi.getTags.mockResolvedValue([]);
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.getHomeAssistantStatus.mockResolvedValue({
      connected: false,
      instanceId: null,
      protocolVersion: null,
      connectedAt: null,
      lastUpdateAt: null,
      stale: false,
      supportedProtocolVersion: 3,
      protocolOutdated: false,
      lastRequestPollAt: null,
      workerOnline: false,
      intake: null,
      intakeReady: false,
      people: [],
      contexts: [],
    });
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      tasks: [makeTask({ id: 7, projectId: 42, title: "Ort reservieren" })],
    });
    mockedApi.getTask.mockImplementation(async (id) =>
      makeTask({
        id,
        projectId: 42,
        title: id === 7 ? "Ort reservieren" : "Catering bestätigen",
      }),
    );
    mockedApi.updateTask.mockImplementation(async (id, input) =>
      makeTask({ id, projectId: 42, ...(input as Partial<Task>) }),
    );
    mockedApi.getActivity.mockResolvedValue({ items: [], nextCursor: null });
    mockedApi.startWorkRefinement.mockResolvedValue({ id: "refinement-job" });
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 73,
      title: "plan",
      originalFileName: "plan.pdf",
      mimeType: "application/pdf",
    });
  });

  it.each(["success", "write-failure", "read-failure"])("keeps project status feedback through write and reload: %s", async outcome => {
    const original = { ...makeProject({ id: 42, title: "Status project", status: "active", ownerMemberId: 1 }), tasks: [] };
    const confirmed = { ...original, revision: 2, status: "completed" as const, availableActions: ["reopen", "archive"] as ("reopen" | "archive")[] };
    let finishWrite!: (project: typeof confirmed) => void;
    let failWrite!: (cause: Error) => void;
    let finishRead!: (project: typeof confirmed) => void;
    let failRead!: (cause: Error) => void;
    mockedApi.getProject.mockResolvedValueOnce(original).mockImplementation(() => new Promise((resolve, reject) => { finishRead = resolve; failRead = reject; }));
    mockedApi.completeProject.mockImplementation(() => new Promise((resolve, reject) => { finishWrite = resolve; failWrite = reject; }));
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByRole("heading", { name: original.title });
    const status = screen.getByRole("button", { name: strings.changeProjectStatus });
    expect(status).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(status);
    expect(status).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(within(screen.getByRole("group", { name: strings.status })).getByRole("button", { name: strings.completeProjectAction }));
    expect(screen.getByRole("button", { name: strings.changeProjectStatus })).toBeDisabled();
    if (outcome === "write-failure") {
      await act(async () => failWrite(new Error("Write rejected")));
      expect(await screen.findByRole("alert")).toHaveTextContent("Write rejected");
      expect(screen.getByRole("button", { name: strings.changeProjectStatus })).toBeEnabled();
      return;
    }
    await act(async () => finishWrite(confirmed));
    await waitFor(() => expect(mockedApi.getProject).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: strings.changeProjectStatus })).toBeDisabled();
    if (outcome === "read-failure") {
      await act(async () => failRead(new Error("Refresh offline")));
      expect(await screen.findByRole("alert")).toHaveTextContent(strings.detailRefreshError);
      mockedApi.getProject.mockResolvedValue(confirmed);
      await userEvent.click(screen.getByRole("button", { name: strings.retry }));
    } else await act(async () => finishRead(confirmed));
    await waitFor(() => expect(screen.getByText(strings.projectStatusLabels.completed)).toHaveClass("detail-project-status"));
    expect(screen.getByRole("button", { name: strings.changeProjectStatus })).toBeEnabled();
    expect(mockedApi.completeProject).toHaveBeenCalledOnce();
  });

  afterEach(() => { vi.useRealTimers(); });

  it.each([401, 403, 404])("ends inline project editing when a %s read revokes access", async status => {
    function RefreshControl() {
      const { bump } = useRefresh();
      return <button onClick={bump}>Refresh protected project</button>;
    }
    renderWithProviders(<><ProjectDetailPage /><RefreshControl /></>);
    const heading = await screen.findByRole("heading", { name: "Sommerfest planen" });
    await userEvent.click(within(heading.closest(".page-header")!).getByRole("button", { name: "Bearbeiten" }));
    await userEvent.type(screen.getByDisplayValue("Sommerfest planen"), " private draft");
    mockedApi.getProject.mockRejectedValue(Object.assign(new Error("Access denied"), { name: "ApiError", status }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh protected project" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert")).toHaveTextContent(strings.error);
    expect(screen.queryByDisplayValue(/private draft/)).not.toBeInTheDocument();
    expect(screen.queryByText("Sommerfest planen")).not.toBeInTheDocument();
  });

  it("preserves authored project drafts on an ordinary network refresh failure", async () => {
    function RefreshControl() {
      const { bump } = useRefresh();
      return <button onClick={bump}>Refresh draft project</button>;
    }
    renderWithProviders(<><ProjectDetailPage /><RefreshControl /></>);
    const heading = await screen.findByRole("heading", { name: "Sommerfest planen" });
    await userEvent.click(within(heading.closest(".page-header")!).getByRole("button", { name: "Bearbeiten" }));
    const input = screen.getByDisplayValue("Sommerfest planen");
    await userEvent.type(input, " authored draft");
    mockedApi.getProject.mockRejectedValue(new Error("Offline"));
    await userEvent.click(screen.getByRole("button", { name: "Refresh draft project" }));
    await waitFor(() => expect(mockedApi.getProject.mock.calls.length).toBeGreaterThan(1));
    expect(input).toHaveValue("Sommerfest planen authored draft");
  });

  it("renders refreshed persisted notes while preserving an open draft until cancel", async () => {
    function RefreshControl() {
      const { bump } = useRefresh();
      return <button onClick={bump}>Refresh project notes</button>;
    }
    const initial = { ...makeProject({ id: 42, title: "Notes project", notes: "Initial persisted notes" }), tasks: [] };
    const refreshed = { ...initial, revision: 2, notes: "Refreshed persisted notes" };
    const newest = { ...refreshed, revision: 3, notes: "Latest persisted notes" };
    mockedApi.getProject
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(refreshed)
      .mockResolvedValueOnce(newest);
    renderWithProviders(<><ProjectDetailPage /><RefreshControl /></>);

    await screen.findByRole("heading", { name: initial.title });
    const section = screen.getByRole("heading", { name: strings.notes }).closest("section")!;
    expect(within(section).getByText(initial.notes)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Refresh project notes" }));
    await screen.findByText(refreshed.notes);

    await userEvent.click(within(section).getByRole("button", { name: strings.edit }));
    const input = within(section).getByRole("textbox");
    setMarkdownValue(input, "Unsaved authored draft");
    expect(markdownValue(input)).toBe("Unsaved authored draft");
    await userEvent.click(screen.getByRole("button", { name: "Refresh project notes" }));
    await waitFor(() => expect(mockedApi.getProject).toHaveBeenCalledTimes(3));
    expect(markdownValue(input)).toBe("Unsaved authored draft");

    await userEvent.click(screen.getByRole("button", { name: strings.cancel }));
    expect(await within(section).findByText(newest.notes)).toBeVisible();
    expect(within(section).queryByText("Unsaved authored draft")).not.toBeInTheDocument();
  });

  it("retires a project notes draft when navigating to another project", async () => {
    const first = { ...makeProject({ id: 42, title: "First project", notes: "First persisted notes" }), tasks: [] };
    const second = { ...makeProject({ id: 43, title: "Second project", notes: "Second persisted notes" }), tasks: [] };
    mockedApi.getProject.mockImplementation(async id => id === first.id ? first : second);
    renderProjectRoute("/projects/42");

    await screen.findByText(first.notes);
    const section = screen.getByRole("heading", { name: strings.notes }).closest("section")!;
    await userEvent.click(within(section).getByRole("button", { name: strings.edit }));
    setMarkdownValue(within(section).getByRole("textbox"), "Retired private draft");
    await userEvent.click(screen.getByRole("button", { name: "Navigate to another project" }));

    expect(await screen.findByText(second.notes)).toBeVisible();
    const nextSection = screen.getByRole("heading", { name: strings.notes }).closest("section")!;
    expect(within(nextSection).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(nextSection).queryByText("Retired private draft")).not.toBeInTheDocument();
  });

  it("saves checklist changes from the persisted project notes", async () => {
    let current = { ...makeProject({ id: 42, title: "Checklist project", notes: "- [ ] Keep checklist" }), tasks: [] };
    mockedApi.getProject.mockImplementation(async () => current);
    mockedApi.updateProject.mockImplementation(async (_id, input) => {
      current = { ...current, ...input, revision: current.revision + 1 };
      return current;
    });
    renderWithProviders(<ProjectDetailPage />);

    const checkbox = await screen.findByRole("checkbox", { name: "Keep checklist" });
    await userEvent.click(checkbox);
    await waitFor(() => expect(mockedApi.updateProject).toHaveBeenCalledWith(42, {
      notes: "- [x] Keep checklist",
      expectedRevision: 1,
    }));
    expect(await screen.findByRole("checkbox", { name: "Keep checklist" })).toBeChecked();
  });

  it.each(
    (["title", "notes"] as const).flatMap(field => [401, 403, 404].map(status => ({ field, status }))),
  )("discards the project $field draft on mutation $status even when GET remains authorized", async ({ field, status }) => {
    const project = { ...makeProject({ id: 42, title: "Saved project title", notes: "Saved project notes" }), tasks: [] };
    mockedApi.getProject.mockResolvedValue(project);
    mockedApi.updateProject.mockRejectedValue(Object.assign(new Error("Do not display raw denial"), { name: "ApiError", status }));
    renderWithProviders(<ProjectDetailPage />);
    const heading = await screen.findByRole("heading", { name: project.title });
    const section = field === "title" ? heading.closest<HTMLElement>(".page-header")! : screen.getByRole("heading", { name: strings.notes }).closest<HTMLElement>("section")!;
    await userEvent.click(within(section).getByRole("button", { name: strings.edit }));
    if (field === "title") await userEvent.type(screen.getByLabelText(strings.projectTitle), " private draft");
    else setMarkdownValue(screen.getByLabelText(strings.notes), "private draft");
    const reads = mockedApi.getProject.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: field === "title" ? strings.save : strings.saveNotes }));

    expect(await screen.findByRole("alert")).toHaveTextContent(strings.error);
    await waitFor(() => expect(mockedApi.getProject.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByLabelText(field === "title" ? strings.projectTitle : strings.notes)).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: project.title })).toBeVisible();
    expect(screen.getByText(project.notes)).toBeVisible();
    await userEvent.click(within(section).getByRole("button", { name: strings.edit }));
    if (field === "title") expect(screen.getByLabelText(strings.projectTitle)).toHaveValue(project.title);
    else expect(markdownValue(screen.getByLabelText(strings.notes))).toBe(project.notes);
    expect(mockedApi.updateProject).toHaveBeenCalledOnce();
  });

  it.each(
    (["title", "notes"] as const).flatMap(field => ["network", "stale"].map(failure => ({ field, failure }))),
  )("preserves the project $field draft on a $failure write failure", async ({ field, failure }) => {
    const project = { ...makeProject({ id: 42, title: "Saved title", notes: "Saved notes" }), tasks: [] };
    mockedApi.getProject.mockResolvedValue(project);
    mockedApi.updateProject.mockRejectedValue(failure === "network" ? new Error("Offline") : Object.assign(new Error("Stale"), { name: "ApiError", status: 409, code: "stale_write_conflict" }));
    renderWithProviders(<ProjectDetailPage />);
    const heading = await screen.findByRole("heading", { name: project.title });
    const section = field === "title" ? heading.closest<HTMLElement>(".page-header")! : screen.getByRole("heading", { name: strings.notes }).closest<HTMLElement>("section")!;
    await userEvent.click(within(section).getByRole("button", { name: strings.edit }));
    if (field === "title") await userEvent.type(screen.getByLabelText(strings.projectTitle), " draft");
    else setMarkdownValue(screen.getByLabelText(strings.notes), "notes draft");
    await userEvent.click(screen.getByRole("button", { name: field === "title" ? strings.save : strings.saveNotes }));
    await screen.findByRole("alert");
    if (field === "title") expect(screen.getByLabelText(strings.projectTitle)).toHaveValue(`${project.title} draft`);
    else expect(markdownValue(screen.getByLabelText(strings.notes))).toBe("notes draft");
  });

  it("ignores an old denied content write after navigating to another project editor", async () => {
    const original = { ...makeProject({ id: 42, title: "First project" }), tasks: [] };
    const next = { ...makeProject({ id: 43, title: "Next project" }), tasks: [] };
    mockedApi.getProject.mockImplementation(async id => id === original.id ? original : next);
    let deny!: (cause: unknown) => void;
    mockedApi.updateProject.mockReturnValue(new Promise((_resolve, reject) => { deny = reject; }));
    function Navigation() {
      const navigate = useNavigate();
      return <button onClick={() => navigate("/projects/43")}>Next project</button>;
    }
    renderWithProviders(<><Routes><Route path="/projects/:id" element={<ProjectDetailPage />} /></Routes><Navigation /></>, { initialEntries: ["/projects/42"] });
    const heading = await screen.findByRole("heading", { name: original.title });
    await userEvent.click(within(heading.closest(".page-header")!).getByRole("button", { name: strings.edit }));
    await userEvent.type(screen.getByLabelText(strings.projectTitle), " old draft");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));
    await userEvent.click(screen.getByRole("button", { name: "Next project" }));
    const nextHeading = await screen.findByRole("heading", { name: next.title });
    await userEvent.click(within(nextHeading.closest(".page-header")!).getByRole("button", { name: strings.edit }));
    await userEvent.type(screen.getByLabelText(strings.projectTitle), " new draft");
    await act(async () => { deny(Object.assign(new Error("Old denial"), { name: "ApiError", status: 403 })); });
    expect(screen.getByLabelText(strings.projectTitle)).toHaveValue(`${next.title} new draft`);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("uses refreshed hierarchy membership after a parent edit", async () => {
    const parent = makeTask({ id: 71, title: "Parent before edit", projectId: 42 });
    const child = makeTask({ id: 72, title: "Moved sibling", projectId: 42 });
    const renamed = { ...parent, title: "Renamed parent", revision: 2 };
    let saved = false;
    let moved = false;
    mockedApi.getProject.mockImplementation(async () => ({
      ...makeProject({ id: 42 }), tasks: moved ? [{ ...renamed, children: [child] }] : [saved ? renamed : parent, child],
    }));
    mockedApi.updateTask.mockImplementation(async () => { saved = true; return renamed; });
    function Controls() {
      const actions = useTaskActions();
      const { bump } = useRefresh();
      return <>
        <button onClick={() => void actions.update(parent, { title: renamed.title })}>Rename parent</button>
        <button onClick={() => { moved = true; bump(); }}>Load moved hierarchy</button>
      </>;
    }
    renderWithProviders(<><Routes><Route path="/projects/:id" element={<ProjectDetailPage />} /></Routes><Controls /></>,
      { initialEntries: ["/projects/42"] });
    await screen.findByText(parent.title);
    fireEvent.click(screen.getByRole("button", { name: "Rename parent" }));
    await screen.findByText(renamed.title);
    fireEvent.click(screen.getByRole("button", { name: "Load moved hierarchy" }));
    await waitFor(() => expect(screen.getByText(child.title).closest("li")?.parentElement?.closest("li")).toHaveTextContent(renamed.title));
    expect(screen.getAllByText(child.title)).toHaveLength(1);
  });

  it("renders refreshed child projects after reviewing their parent", async () => {
    const child = makeProject({ id: 73, title: "Old child title", parentId: 42, openCount: 1, doneCount: 0 });
    const added = makeProject({ id: 74, title: "New child project", parentId: 42 });
    const parent = { ...makeProject({ id: 42, title: "Held project" }), childStories: [child] };
    const held = { ...parent, revision: 2, reviewedAt: "2026-10-25T12:00:00Z" };
    let saved = false;
    let changed = false;
    mockedApi.acknowledgeProjectReview.mockImplementation(async () => { saved = true; return held; });
    mockedApi.getProject.mockImplementation(async () => ({
      ...(saved ? held : parent), tasks: [],
      childStories: changed ? [{ ...child, title: "Fresh child title", openCount: 3, revision: 2 }, added] : [child],
    }));
    function Controls() {
      const actions = useProjectActions();
      const { bump } = useRefresh();
      return <>
        <button onClick={() => void actions.acknowledgeReview(parent)}>Hold parent project</button>
        <button onClick={() => { changed = true; bump(); }}>Refresh child projects</button>
      </>;
    }
    renderWithProviders(<><Routes><Route path="/projects/:id" element={<ProjectDetailPage />} /></Routes><Controls /></>,
      { initialEntries: ["/projects/42"] });
    await screen.findByText(child.title);
    fireEvent.click(screen.getByRole("button", { name: "Hold parent project" }));
    await waitFor(() => expect(saved).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Refresh child projects" }));
    await screen.findByText(added.title);
    expect(screen.queryByText(child.title)).not.toBeInTheDocument();
    expect(screen.getByText("Fresh child title").closest("li")).toHaveTextContent("0/3");
    expect(screen.getByText(added.title)).toBeInTheDocument();
    expect(screen.getByText(added.title)).toBeInTheDocument();
  });

  it("reconciles child project metadata before same-revision counts change", async () => {
    const child = makeProject({ id: 73, title: "Child project", parentId: 42, openCount: 1, doneCount: 0 });
    const renamed = { ...child, title: "Renamed child", revision: 2 };
    let saved = false;
    let changedCounts = false;
    mockedApi.getProject.mockImplementation(async () => ({
      ...makeProject({ id: 42 }), tasks: [],
      childStories: [saved ? { ...renamed, openCount: changedCounts ? 3 : 1 } : child],
    }));
    mockedApi.updateProject.mockImplementation(async () => { saved = true; return renamed; });
    function Controls() {
      const actions = useProjectActions();
      const { bump } = useRefresh();
      return <>
        <button onClick={() => void actions.update(child, { title: renamed.title })}>Rename child project</button>
        <button onClick={() => { changedCounts = true; bump(); }}>Load new counts</button>
      </>;
    }
    renderWithProviders(<><Routes><Route path="/projects/:id" element={<ProjectDetailPage />} /></Routes><Controls /></>,
      { initialEntries: ["/projects/42"] });
    await screen.findByText(child.title);
    await userEvent.click(screen.getByRole("button", { name: "Rename child project" }));
    await screen.findByText(renamed.title);
    await userEvent.click(screen.getByRole("button", { name: "Load new counts" }));
    await waitFor(() => expect(screen.getByText(renamed.title).closest("li")).toHaveTextContent("0/3"));
  });

  it("edits discussion nomination in project details through the canonical command", async () => {
    const project = makeProject({ id: 5, title: "Gemeinsam besprechen" });
    const confirmed = { ...project, revision: 2, discussionRequested: true };
    mockedApi.getProject.mockResolvedValueOnce({ ...project, tasks: [] }).mockResolvedValue({ ...confirmed, tasks: [] });
    mockedApi.updateProject.mockResolvedValue(confirmed);
    renderProjectRoute("/projects/5");
    await openDetailActions();
    const button = await screen.findByRole("button", { name: strings.addDiscussion });
    expect(button).toHaveTextContent(strings.addDiscussion);
    await userEvent.click(button);
    await waitFor(() => expect(mockedApi.updateProject).toHaveBeenCalledWith(5, {
      discussionRequested: true, expectedRevision: 1,
    }));
    await openDetailActions();
    expect(await screen.findByRole("button", { name: strings.removeDiscussion })).toBeVisible();
  });

  it("launches AI from the header action group and keeps controls together while editing", async () => {
    const project = { ...makeProject({ id: 42, title: "Plan a sample workshop with a long descriptive project title", revision: 6 }), tasks: [] };
    mockedApi.getProject.mockResolvedValue(project);
    renderProjectRoute("/projects/42");
    const heading = await screen.findByRole("heading", { name: project.title });
    expect(within(heading).queryByRole("button")).not.toBeInTheDocument();
    const header = heading.closest(".project-page-header") as HTMLElement;
    const actions = header.querySelector(".project-page-actions") as HTMLElement;
    const sparkles = within(actions).getByRole("button", { name: strings.workRefinement });
    expect(sparkles).toHaveAttribute("title", strings.workRefinement);
    await userEvent.click(within(actions).getByRole("button", { name: strings.edit }));
    expect(within(actions).getByRole("button", { name: strings.edit })).toBeDisabled();
    expect(within(actions).getByRole("button", { name: strings.detailActions })).toBeEnabled();
    await userEvent.click(within(header).getByRole("button", { name: strings.cancel }));
    await userEvent.click(sparkles);
    const launcher = await screen.findByRole("dialog", { name: `${strings.workRefinement}: ${project.title}` });
    await userEvent.click(within(launcher).getByRole("button", { name: strings.workRefinementGenerate }));
    await waitFor(() => expect(mockedApi.startWorkRefinement).toHaveBeenCalledWith("project", 42, { expectedRevision: 6, intent: "improve" }));
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/intake/refinement-job");
  });

  it("renders nested stories and ancestor breadcrumbs", async () => {
    mockedApi.getProject.mockImplementation(async (id: number) => {
      if (id === 3) {
        return {
          ...makeProject({ id: 3, title: "Haus verbessern" }),
          tasks: [],
        };
      }
      return {
        ...makeProject({
          id: 42,
          title: "Gästezimmer renovieren",
          parentId: 3,
        }),
        ancestors: [{ id: 3, role: "story" as const, title: "Haus verbessern" }],
        childStories: [
          makeProject({
            id: 73,
            parentId: 42,
            title: "Wände vorbereiten",
            status: "backlog",
          }),
        ],
        tasks: [],
      };
    });

    renderProjectRoute("/projects/42");

    expect(
      await screen.findByRole("heading", {
        name: "Gästezimmer renovieren",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Wände vorbereiten")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("link", { name: "Haus verbessern" }));

    expect(
      await screen.findByRole("heading", { name: "Haus verbessern" }),
    ).toBeInTheDocument();
  });

  it("renders project facts with contextual ownership and a read-only status beside its explicit action", async () => {
    const office = makeTag({ id: 10, name: "büro" });
    mockedApi.getTags.mockResolvedValue([office]);
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        status: "active",
        ownerMemberId: 1,
        dueDate: "2026-09-15",
        scheduledDate: "2026-09-10",
        tags: [office],
        contexts: [
          makePhysicalContext({
            id: 77,
            name: "Zuhause",
          }),
        ],
        acceptanceCriteria: [
          makeCriterion({
            id: 4,
            projectId: 42,
            text: "Ort steht",
            checked: false,
          }),
        ],
      }),
      tasks: [],
    });

    renderProjectRoute("/projects/42");

    const overview = await screen.findByLabelText(strings.projectOverview);
    const statusBadge = within(overview).getByText("Aktiv");
    expect(statusBadge).toHaveClass("detail-project-status");
    expect(statusBadge.closest("button")).toBeNull();
    expect(within(overview).getByRole("button", { name: strings.changeProjectStatus })).toBeVisible();
    expect(
      within(overview).getByRole("button", {  name: /Projektverantwortung.*Mira/ }),
    ).toBeInTheDocument();
    expect(
      within(overview).getByRole("button", { name: /Fällig.*15\.09\.2026/ }),
    ).toBeInTheDocument();
    expect(
      within(overview).queryByRole("button", {
        name: /Wieder ansehen am.*10\.09\.2026/,
      }),
    ).not.toBeInTheDocument();
    expect(
      within(overview).queryByText(/Erledigt, wenn ….*0\/1/),
    ).not.toBeInTheDocument();
    expect(within(overview).getByText("büro")).toBeInTheDocument();
    expect(within(overview).getByText("Zuhause")).toBeInTheDocument();
    const outcome = screen
      .getByRole("heading", { name: /^Ergebnis/, level: 2 })
      .closest("section")!;
    expect(within(outcome).getByText("0/1")).toBeInTheDocument();
    expect(within(outcome).getByRole("checkbox", { name: "Ort steht" })).toBeInTheDocument();
    expect(
      within(outcome).getByRole("button", {
        name: strings.structureEditOutcome,
      }),
    ).toBeInTheDocument();

    await userEvent.click(
      within(overview).getByRole("button", { name: /Fällig.*15\.09\.2026/ }),
    );

    expect(
      await screen.findByRole("heading", {
        name: "Projekt-Deadline",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Wiedervorlage")).not.toBeInTheDocument();
  });

  it("checks outcome criteria directly and opens the canonical structural editor explicitly", async () => {
    const criterion = makeCriterion({
      id: 4,
      projectId: 42,
      text: "Ort steht",
      checked: false,
    });
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      acceptanceCriteria: [criterion],
      tasks: [],
    });
    mockedApi.checkCriterion.mockResolvedValue(
      makeProject({ id: 42, acceptanceCriteria: [{ ...criterion, checked: true }] }),
    );
    renderProjectRoute("/projects/42");

    await userEvent.click(await screen.findByRole("checkbox", { name: "Ort steht" }));
    expect(mockedApi.checkCriterion).toHaveBeenCalledWith("project", 42, 4, true);

    const outcome = screen
      .getByRole("heading", { name: /^Ergebnis/, level: 2 })
      .closest("section")!;
    await userEvent.click(
      within(outcome).getByRole("button", {
        name: strings.structureEditOutcome,
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByPlaceholderText(strings.addCriterionPlaceholder)).toBeInTheDocument();
  });

  it("shows direct add affordances for unset common properties, keeping rare ones in More actions", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        ownerMemberId: null,
        dueDate: null,
        scheduledDate: null,
        tags: [],
        contexts: [],
        acceptanceCriteria: [],
      }),
      tasks: [],
    });

    renderProjectRoute("/projects/42");

    const overview = await screen.findByLabelText(strings.projectOverview);
    expect(within(overview).getByText("Aktiv").closest("button")).toBeNull();
    expect(within(overview).queryByText("Niemand zugewiesen")).not.toBeInTheDocument();
    expect(
      within(overview).getByRole("button", { name: `${strings.projectOwner} ${strings.addDriver}` }),
    ).toBeInTheDocument();
    expect(
      within(overview).getByRole("button", { name: strings.addDeadline }),
    ).toBeInTheDocument();
    expect(
      within(overview).getByRole("button", { name: strings.addTags }),
    ).toBeInTheDocument();
    expect(
      within(overview).getByRole("button", { name: strings.addContexts }),
    ).toBeInTheDocument();
    expect(
      within(overview).queryByRole("button", { name: /Fällig/ }),
    ).not.toBeInTheDocument();
    expect(
      within(overview).queryByRole("button", { name: /Wiedervorlage/ }),
    ).not.toBeInTheDocument();
  });

  it.each(["active", "backlog", "completed", "archived"] as const)("keeps %s projects role-specific, including empty outcome and next steps", async (status) => {
    const project = { ...makeProject({ id: 42, title: `Empty ${status}`, status, revisitAt: "2026-09-20T06:00:00Z" }), tasks: [], ...(status === "active" ? { stuckReason: "blocked_without_clear_path" as const } : {}) };
    mockedApi.getProject.mockResolvedValue(project);
    renderProjectRoute("/projects/42");
    await screen.findByRole("heading", { name: project.title });
    expect(screen.getByRole("button", { name: `${strings.projectOwner} ${strings.addDriver}` })).toBeVisible();
    expect(screen.getByRole("button", { name: strings.addDeadline })).toBeVisible();
    expect(screen.getByRole("button", { name: strings.addTags })).toBeVisible();
    expect(screen.getByRole("button", { name: strings.addContexts })).toBeVisible();
    expect(screen.queryByRole("button", { name: strings.detailMoreOptions })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Erst wieder anzeigen ab|Wartet auf|Erinnern am|Wiederholen alle|Priorität setzen|Kann erst beginnen nach|Geplant/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Wieder ansehen am/ }) !== null).toBe(status === "backlog");
    const outcome = screen.getByRole("heading", { name: strings.outcomeSectionTitle }).closest("section")!;
    expect(outcome).not.toHaveClass("detail-empty-content");
    expect(within(outcome).getByText(strings.outcomeSectionEmpty)).toBeVisible();
    expect(within(outcome).getByRole("button", { name: strings.structureEditOutcome })).toBeVisible();
    expect(screen.getByText(strings.projectEmptyStepsHint)).toBeVisible();
    if (status === "active") expect(screen.getByRole("heading", { name: strings.stuckProjectHeading })).toBeVisible();
    expect(screen.getByText(/Aufgaben: 0 offen/)).toBeVisible();
    expect(screen.queryByRole("button", { name: strings.projectTasksTitle }) !== null).toBe(status === "active" || status === "backlog");
    await openDetailActions();
    const menu = screen.getByRole("dialog", { name: strings.detailActions });
    for (const action of project.availableActions) {
      expect(within(menu).queryByRole("button", { name: projectWorkflowLabel(action, strings, status) })).not.toBeInTheDocument();
    }
    expect(within(menu).queryByRole("button", { name: /Priorität|Wiederholen|Erinnern|Jetzt klären|weitere nächste Aktion/ })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("button", { name: strings.detailEditStructure })).not.toBeInTheDocument();
    await userEvent.click(within(menu).getByRole("button", { name: strings.close }));
    await openStatusActions();
    const lifecycle = screen.getByRole("group", { name: strings.status });
    for (const action of project.availableActions) {
      expect(within(lifecycle).getByRole("button", {
        name: action === "complete" ? strings.completeProjectAction : projectWorkflowLabel(action, strings, status),
      })).toBeVisible();
    }
  });

  it("does not show a backlog revisit when the project is archived via archivedAt", async () => {
    mockedApi.getProject.mockResolvedValue({ ...makeProject({ id: 42, status: "backlog", archivedAt: "2026-10-20T06:00:00Z", revisitAt: "2026-10-30T06:00:00Z" }), tasks: [] });
    renderProjectRoute("/projects/42");
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("button", { name: /Wieder ansehen am/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: strings.projectTasksTitle })).not.toBeInTheDocument();
  });

  it.each(["active", "archived"] as const)("defers a %s project without withdrawing commitments", async (status) => {
    const child = makeTask({ id: 73, revision: 4, projectId: 42, scheduledDate: "2026-10-27" });
    const project = { ...makeProject({ id: 42, title: "Commitments", status, ownerMemberId: 1, revision: 3 }), tasks: [child] };
    mockedApi.getProject.mockResolvedValue(project);
    mockedApi.returnProjectToBacklog.mockResolvedValue({ ...project, status: "backlog", revision: 4, archivedAt: null });
    renderProjectRoute("/projects/42");
    await screen.findByRole("heading", { name: project.title });
    await openStatusActions();
    await userEvent.click(screen.getByRole("button", { name: status === "active" ? strings.returnToBacklogStory : strings.restoreProjectToBacklog }));
    const dialog = await screen.findByRole("dialog", { name: status === "active" ? strings.deferProject : strings.restoreProjectToBacklog });
    expect(within(dialog).getByText(strings.projectDeferQuestion)).toBeVisible();
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(mockedApi.returnProjectToBacklog).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: strings.projectDeferWithoutRevisit }));
    await waitFor(() => expect(mockedApi.returnProjectToBacklog).toHaveBeenCalledWith(42, {
      expectedRevision: 3, revisitAt: null,
    }));
    expect(mockedApi.updateProject).not.toHaveBeenCalled();
  });

  it("keeps driver decisions in the project activation workflow", async () => {
    const project = { ...makeProject({ id: 42, title: "Needs driver", status: "backlog", ownerMemberId: null }), tasks: [] };
    mockedApi.getProject.mockResolvedValue(project);
    renderProjectRoute("/projects/42");
    await screen.findByRole("heading", { name: project.title });
    await openStatusActions();
    await userEvent.click(screen.getByRole("button", { name: strings.activateStory }));
    const dialog = await screen.findByRole("dialog", { name: strings.activateStory });
    expect(within(dialog).getByRole("combobox", { name: strings.commitmentDriverFor(project.title) })).toBeVisible();
    expect(within(dialog).getByRole("button", { name: strings.activateStory })).toBeDisabled();
    expect(mockedApi.activateProject).not.toHaveBeenCalled();
  });

  it("keeps the outcome heading action operable when collapsed", async () => {
    const project = makeProject({ id: 42, title: "Collapsed project section" });
    mockedApi.getProject.mockResolvedValue({ ...project, tasks: [] });
    renderProjectRoute("/projects/42");
    await screen.findByRole("heading", { name: project.title });
    const action = screen.getByRole("button", { name: strings.structureEditOutcome });
    const details = action.closest("section")!.querySelector("details")!;
    await userEvent.click(details.querySelector("summary")!);
    expect(details).not.toHaveAttribute("open");
    expect(action).toBeVisible();
    action.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", {
      name: `${strings.criteria}: ${project.title}`,
    });
    expect(dialog).toBeVisible();
    expect(details).not.toHaveAttribute("open");
  });

  it("opens the canonical defer workflow from a backlog project's Wiedervorlage property", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        status: "backlog",
        revisitAt: "2026-09-19T22:00:00.000Z",
      }),
      tasks: [],
    });

    renderProjectRoute("/projects/42");

    const overview = await screen.findByLabelText(strings.projectOverview);
    await userEvent.click(
      within(overview).getByRole("button", {
        name: /Wieder ansehen am.*20\.09\.2026/,
      }),
    );

    expect(
      await screen.findByRole("heading", { name: strings.revisit }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: strings.projectDeadlineTitle }))
      .not.toBeInTheDocument();
  });

  it.each(["empty", "context-rich", "nested"] as const)("puts one task-entry opener beside the %s project summary without demoting context", async (kind) => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        notes: kind === "context-rich" ? "Keep the room dimensions and constraints in view." : "",
        parentId: kind === "nested" ? 3 : null,
        acceptanceCriteria: kind === "context-rich" ? [makeCriterion({ workItemId: 42 })] : [],
      }),
      ...(kind === "nested" ? {
        ancestors: [{ id: 3, role: "story" as const, title: "Haus verbessern" }],
        childStories: [makeProject({ id: 73, parentId: 42, title: "Wände vorbereiten" })],
      } : {}),
      tasks: [],
    });
    renderProjectRoute("/projects/42");

    const tasks = await screen.findByRole("heading", { name: strings.taskSummary });
    const section = tasks.closest("details")!;
    const overview = screen.getByLabelText(strings.projectOverview);
    const opener = within(overview).getByRole("button", { name: strings.projectTasksTitle });
    expect(screen.getAllByRole("button", { name: strings.projectTasksTitle })).toHaveLength(1);
    expect(opener.parentElement).toHaveTextContent(/Aufgaben: 0 offen/);
    expect(within(section).queryByRole("button", { name: strings.projectTasksTitle })).not.toBeInTheDocument();
    const notes = screen.getByRole("heading", { name: strings.notes }).closest("section")!;
    const outcome = screen.getByRole("heading", { name: new RegExp(strings.outcomeSectionTitle) }).closest("section")!;
    for (const [before, after] of [[overview, notes], [notes, outcome], [outcome, section]]) {
      expect(before!.compareDocumentPosition(after!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
    if (kind === "context-rich") {
      await within(notes).findByText("Keep the room dimensions and constraints in view.");
      expect(within(notes).getByText("Keep the room dimensions and constraints in view.")).toBeVisible();
    }
    if (kind === "nested") expect(within(section).getByText("Wände vorbereiten")).toBeVisible();
    expect(within(section).queryByRole("button", { name: strings.detailEditStructure }))
      .not.toBeInTheDocument();
  });

  it("shows nested project material with its parent and launches project-scoped capture", async () => {
    const actionBelowMaterial = makeTask({
      id: 9,
      title: "Anbieter anrufen",
      projectId: 42,
      parentTaskId: 8,
    });
    const material = makeTask({
      id: 8,
      title: "Versicherungsbedingungen",
      kind: "reference",
      projectId: 42,
      parentTaskId: 7,
      notes: "[Quelle][policy]\n\n[Dokument][document]\n\nFristen beachten.\n\n[policy]: https://www.insurance.example/policy\n[document]: paperless:8",
      children: [actionBelowMaterial],
    });
    const parent = makeTask({
      id: 7,
      title: "Versicherung prüfen",
      projectId: 42,
      children: [material],
    });
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Umzug" }),
      tasks: [parent],
    });
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 42, title: "Umzug" }),
    ]);
    mockedApi.searchTasks.mockResolvedValue([parent, material, actionBelowMaterial]);
    renderProjectRoute("/projects/42");

    const taskSection = (await screen.findByRole("button", {
      name: `${strings.openMaterial}: Versicherungsbedingungen`,
    })).closest("details")!;
    expect(within(taskSection).getByRole("button", {
      name: `${strings.openMaterial}: Versicherungsbedingungen`,
    })).toBeVisible();
    expect(within(taskSection).getByRole("article").querySelector(".material-card-icon")).toBeTruthy();
    expect(within(taskSection).getByText("Versicherung prüfen")).toBeVisible();
    expect(within(taskSection).getByRole("link", {
      name: `${strings.openLink}: Quelle, insurance.example`,
    })).toHaveAttribute("href", "https://www.insurance.example/policy");
    expect(within(taskSection).getByRole("link", { name: "Dokument" }))
      .toHaveAttribute("href", "/api/integrations/paperless/documents/8/download");
    expect(
      taskSection.querySelector(
        'img[src="/api/integrations/paperless/documents/8/thumbnail"]',
      ),
    ).toBeInTheDocument();
    expect(within(taskSection).getByText("Fristen beachten.")).toBeVisible();
    expect(await screen.findByText("Anbieter anrufen")).toBeVisible();

    const addMaterial = screen.getByRole("button", {
      name: strings.addMaterial,
    });
    await waitFor(() => expect(addMaterial).toBeEnabled());
    await userEvent.click(addMaterial);
    const dialog = await screen.findByRole("dialog", { name: strings.shareIntentMaterial });
    expect(within(dialog).getByRole("button", { name: strings.saveAsMaterial })).toBeDisabled();
    const destination = within(dialog).getByText(`${strings.shareCurrentDestination}:`);
    await waitFor(() => expect(destination).toHaveTextContent(`${strings.shareCurrentDestination}: Umzug`));
  });

  it("shows the Material section when a project contains only material", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Referenzsammlung" }),
      tasks: [
        makeTask({
          id: 8,
          title: "Lieferantenliste",
          kind: "reference",
          projectId: 42,
        }),
      ],
    });
    renderProjectRoute("/projects/42");

    const taskSection = (await screen.findByRole("button", {
      name: `${strings.openMaterial}: Lieferantenliste`,
    })).closest("details")!;
    expect(within(taskSection).getByRole("button", {
      name: `${strings.openMaterial}: Lieferantenliste`,
    })).toBeVisible();
    expect(within(taskSection).getByText(strings.materialLabel)).toBeVisible();
    expect(within(taskSection).getByRole("article").querySelector(".material-card-icon")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: strings.projectAiPromptCreate }));
    const composer = await screen.findByRole("dialog", { name: strings.projectAiPromptTitle });
    expect(within(composer).getByRole("checkbox", { name: "Lieferantenliste" })).not.toBeChecked();
  });

  it("keeps project actions on their semantically appropriate detail entry points", async () => {
    renderProjectRoute("/projects/42");

    await screen.findByRole("heading", { name: "Sommerfest planen" });
    const taskSection = screen.getByRole("heading", { name: strings.taskSummary }).closest("details")!;
    expect(within(taskSection).queryByRole("button", { name: strings.detailEditStructure }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: strings.projectTasksTitle })).toBeVisible();
    expect(screen.getByRole("button", { name: strings.structureEditOutcome })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: strings.workRefinement }));
    expect(
      await screen.findByRole("dialog", {
        name: `${strings.workRefinement}: Sommerfest planen`,
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("combobox")).toHaveValue("improve");
    await userEvent.click(screen.getByRole("button", { name: strings.cancel }));

    await openDetailActions();
    const menu = screen.getByRole("dialog", { name: strings.detailActions });
    expect(within(menu).getByRole("button", { name: strings.structureMove })).toBeVisible();
    expect(within(menu).getByRole("button", { name: strings.convertProjectToTask })).toBeVisible();
    await userEvent.click(within(menu).getByRole("button", { name: strings.structureMove }));
    expect(await screen.findByRole("dialog", { name: strings.moveProjectTitle })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: strings.cancel }));

    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.convertProjectToTask }));
    expect(await screen.findByRole("dialog", { name: strings.convertProjectToTaskTitle })).toBeVisible();
  });

  it("opens project-scoped batch entry from the summary, retaining drafts and returning focus on close", async () => {
    renderProjectRoute("/projects/42");

    const overview = await screen.findByLabelText(strings.projectOverview);
    const opener = within(overview).getByRole("button", { name: strings.projectTasksTitle });
    await userEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: strings.projectTasksTitle });
    expect(within(dialog).getByText("Ort reservieren")).toBeVisible();
    const first = within(dialog).getByPlaceholderText(strings.splitTaskRowPlaceholder);
    await userEvent.type(first, "Raum ausmessen");
    await userEvent.type(within(dialog).getAllByPlaceholderText(strings.splitTaskRowPlaceholder)[1]!, "Material bestellen");
    expect(screen.getByLabelText("project-route")).toHaveTextContent(
      "/projects/42?focus=next-action",
    );
    await userEvent.click(within(dialog).getByText(strings.close, { exact: true }));
    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.queryByRole("dialog", { name: strings.projectTasksTitle })).not.toBeInTheDocument();
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects/42|");

    await userEvent.keyboard("{Enter}");
    const reopened = await screen.findByRole("dialog", { name: strings.projectTasksTitle });
    expect(within(reopened).getByDisplayValue("Raum ausmessen")).toBeVisible();
    expect(within(reopened).getByDisplayValue("Material bestellen")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(opener).toHaveFocus());
    expect(mockedApi.createTaskStepBatchForProject).not.toHaveBeenCalled();
    expect(mockedApi.activateProject).not.toHaveBeenCalled();
  });

  it("keeps positional successor entry reachable after a long project outline", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Long project" }),
      tasks: Array.from({ length: 20 }, (_, index) => makeTask({
        id: 100 + index, projectId: 42, title: `Task ${index + 1}`, position: index,
      })),
    });
    renderProjectRoute("/projects/42");
    const heading = await screen.findByRole("heading", { name: strings.taskSummary });
    const section = heading.closest("details")!;
    const lastTaskRow = section.querySelectorAll("[data-workitem-id]").item(19) as HTMLElement;
    await userEvent.click(within(lastTaskRow).getByRole("button", { name: strings.moreActions }));
    await userEvent.click(within(section).getByRole("button", { name: strings.insertSuccessorLabel }));
    const successor = within(section).getByRole("form", { name: strings.addSuccessor });
    expect(within(successor).getByPlaceholderText(strings.successorPlaceholder)).toBeVisible();
    await userEvent.click(within(successor).getByRole("button", { name: strings.cancel }));
  });

  it("converts from the project action menu and replaces history with the retained task detail", async () => {
    const converted = makeTask({ id: 42, projectId: null, title: "Sommerfest planen" });
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      tasks: [],
    });
    mockedApi.getTask.mockResolvedValue(converted);
    mockedApi.convertStoryToTask.mockResolvedValue(converted);
    renderProjectRoute("/projects/42", ["/projects", "/projects/42"]);

    await screen.findByRole("heading", { name: "Sommerfest planen" });
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.convertProjectToTask }));
    const dialog = await screen.findByRole("dialog", { name: strings.convertProjectToTaskTitle });
    await userEvent.click(within(dialog).getByRole("button", { name: strings.convertProjectToTask }));

    await waitFor(() => expect(mockedApi.convertStoryToTask).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ expectedRevision: 1 }),
    ));
    expect(await screen.findByRole("dialog", { name: strings.taskDetails })).toBeVisible();
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/tasks/42|");
    expect(screen.queryByText(/Projekt nicht gefunden/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Projects destination")).toBeVisible();
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects|");
    await userEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(await screen.findByRole("dialog", { name: strings.taskDetails })).toBeVisible();
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/tasks/42|");
  });

  it("does not navigate to the converted task if the user leaves the project while conversion is pending", async () => {
    const converted = makeTask({ id: 42, projectId: null, title: "Sommerfest planen" });
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      tasks: [],
    });
    let complete!: (task: Task) => void;
    mockedApi.convertStoryToTask.mockImplementation(
      () => new Promise((resolve) => { complete = resolve; }),
    );
    renderProjectRoute("/projects/42");

    await screen.findByRole("heading", { name: "Sommerfest planen" });
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.convertProjectToTask }));
    const dialog = await screen.findByRole("dialog", { name: strings.convertProjectToTaskTitle });
    await userEvent.click(within(dialog).getByRole("button", { name: strings.convertProjectToTask }));
    await waitFor(() => expect(mockedApi.convertStoryToTask).toHaveBeenCalledOnce());

    await userEvent.click(screen.getByRole("button", { name: "Leave project" }));
    expect(await screen.findByText("Projects destination")).toBeVisible();
    await act(async () => complete(converted));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: strings.convertProjectToTaskTitle })).not.toBeInTheDocument());
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects|");
    expect(mockedApi.getTask).not.toHaveBeenCalledWith(converted.id);
  });

  it("keeps a failed project-to-task conversion on the project with actionable feedback", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      tasks: [],
    });
    mockedApi.convertStoryToTask.mockRejectedValue(new Error("Conversion unavailable"));
    renderProjectRoute("/projects/42");

    await screen.findByRole("heading", { name: "Sommerfest planen" });
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.convertProjectToTask }));
    const dialog = await screen.findByRole("dialog", { name: strings.convertProjectToTaskTitle });
    await userEvent.click(within(dialog).getByRole("button", { name: strings.convertProjectToTask }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Conversion unavailable");
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects/42|");
    expect(mockedApi.getTask).not.toHaveBeenCalledWith(42);
  });

  it("keeps task-detail loading errors on the task route after conversion succeeds", async () => {
    const converted = makeTask({ id: 42, projectId: null, title: "Sommerfest planen" });
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      tasks: [],
    });
    mockedApi.convertStoryToTask.mockResolvedValue(converted);
    mockedApi.getTask.mockRejectedValue(new Error("Task details unavailable"));
    renderProjectRoute("/projects/42");

    await screen.findByRole("heading", { name: "Sommerfest planen" });
    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: strings.convertProjectToTask }));
    const dialog = await screen.findByRole("dialog", { name: strings.convertProjectToTaskTitle });
    await userEvent.click(within(dialog).getByRole("button", { name: strings.convertProjectToTask }));

    expect(await screen.findByRole("dialog", { name: strings.taskDetails })).toBeVisible();
    expect(await screen.findByRole("alert")).toHaveTextContent("Task details unavailable");
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/tasks/42|");
    expect(screen.queryByRole("dialog", { name: strings.convertProjectToTaskTitle })).not.toBeInTheDocument();
  });

  it("leaves direct stale project URLs on the normal project error state", async () => {
    mockedApi.getProject.mockRejectedValue(new Error("Projekt nicht gefunden"));
    renderProjectRoute("/projects/42");

    expect(await screen.findByRole("alert")).toHaveTextContent("Projekt nicht gefunden");
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects/42|");
  });

  it("keeps detail-page project actions hidden for completed and archived projects", async () => {
    for (const status of ["completed", "archived"] as const) {
      mockedApi.getProject.mockResolvedValueOnce({
        ...makeProject({
          id: 42,
          title: `${status} project`,
          status,
          archivedAt: status === "archived" ? "2026-09-01T00:00:00.000Z" : null,
        }),
        tasks: [],
      });
      const { unmount } = renderProjectRoute("/projects/42");
      const tasks = await screen.findByRole("heading", { name: strings.taskSummary });
      const section = tasks.closest("details")!;
      expect(screen.queryByRole("button", { name: strings.projectTasksTitle })).not.toBeInTheDocument();
      expect(within(section).queryByRole("button", { name: strings.detailEditStructure })).not.toBeInTheDocument();
      unmount();
    }
  });

  it("loads project and recorded task activity only after opening the disclosure", async () => {
    renderWithProviders(<ProjectDetailPage />);
    expect(await screen.findByText("Ort reservieren")).toBeInTheDocument();

    expect(mockedApi.getActivity).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText("Letzte Aktivitäten"));
    await waitFor(() =>
      expect(mockedApi.getActivity).toHaveBeenCalledWith({ projectId: 42, limit: 5 }),
    );
  });

  it("preserves project tasks without generic page help", async () => {
    renderWithProviders(<ProjectDetailPage />);
    expect(await screen.findByText("Ort reservieren")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Hinweise zu dieser Seite/ })).not.toBeInTheDocument();
  });

  it("edits title and notes inline as separate explicit transactions", async () => {
    let current = {
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      tasks: [makeTask({ title: "Ort reservieren" })],
    };
    mockedApi.getProject.mockImplementation(async () => current);
    mockedApi.updateProject.mockImplementation(async (_id, input) => {
      current = { ...current, ...input, revision: current.revision + 1 };
      return current;
    });
    renderWithProviders(<ProjectDetailPage />);

    expect(await screen.findByText("Ort reservieren")).toBeInTheDocument();
    const projectHeader = screen
      .getByRole("heading", { level: 1, name: /Sommerfest planen/, hidden: true })
      .closest<HTMLElement>(".page-header")!;
    const notesSection = screen
      .getByRole("heading", { name: "Notizen" })
      .closest("section")!;
    const headerEdit = within(projectHeader).getByRole("button", {
      name: "Bearbeiten",
    });
    const notesEdit = within(notesSection).getByRole("button", {
      name: "Bearbeiten",
    });

    for (const editButton of [headerEdit, notesEdit]) {
      expect(editButton).toHaveClass("icon-action-button");
      expect(editButton).not.toHaveTextContent("Bearbeiten");
    }

    // Authored text edits in place — no editor sheet stacks over the page.
    await userEvent.click(headerEdit);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const titleInput = screen.getByDisplayValue("Sommerfest planen");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "Sommerfest 2027");
    expect(mockedApi.updateProject).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: strings.save }));

    await waitFor(() =>
      expect(mockedApi.updateProject).toHaveBeenCalledWith(42, {
        title: "Sommerfest 2027",
        expectedRevision: 1,
      }),
    );

    await screen.findByRole("heading", { name: "Sommerfest 2027" });
    await userEvent.click(
      within(notesSection).getByRole("button", { name: "Bearbeiten" }),
    );
    const notesInput = within(notesSection).getByRole("textbox");
    await userEvent.type(notesInput, "Neue Notiz");
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));

    await waitFor(() =>
      expect(mockedApi.updateProject).toHaveBeenCalledWith(42, {
        notes: "Neue Notiz",
        expectedRevision: 2,
      }),
    );
    expect(await screen.findByText("Neue Notiz")).toBeInTheDocument();
  });

  it("shows a title-save failure with the shared inline error treatment", async () => {
    mockedApi.updateProject.mockRejectedValueOnce(new Error("Speichern fehlgeschlagen"));
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Ort reservieren");

    const projectHeader = screen
      .getByRole("heading", { level: 1, name: /Sommerfest planen/, hidden: true })
      .closest<HTMLElement>(".page-header")!;
    await userEvent.click(
      within(projectHeader).getByRole("button", { name: "Bearbeiten" }),
    );
    const titleInput = screen.getByDisplayValue("Sommerfest planen");
    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, "Sommerfest 2027");
    await userEvent.click(screen.getByRole("button", { name: strings.save }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Speichern fehlgeschlagen");
    expect(screen.getByRole("alert")).toHaveClass("detail-inline-error");
  });

  it("disables other mutating controls while a canonical project mutation is pending", async () => {
    let resolveUpdate: ((value: ReturnType<typeof makeProject>) => void) | undefined;
    mockedApi.updateProject.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = (value) => resolve(value);
        }),
    );
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Ort reservieren");

    const notesSection = screen
      .getByRole("heading", { name: "Notizen" })
      .closest("section")!;
    await userEvent.click(
      within(notesSection).getByRole("button", { name: "Bearbeiten" }),
    );
    const notesInput = within(notesSection).getByRole("textbox");
    await userEvent.type(notesInput, "Neue Notiz");
    await userEvent.click(screen.getByRole("button", { name: strings.saveNotes }));

    // While the canonical notes save is in flight, other mutating controls
    // for the same project are locked — but navigation stays usable.
    expect(
      screen.getByRole("button", {  name: /Projektverantwortung/ }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: strings.changeProjectStatus }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Ort reservieren" })).toBeEnabled();
    expect(screen.getByRole("button", { name: strings.workRefinement })).toBeDisabled();
    const opener = within(screen.getByLabelText(strings.projectOverview)).getByRole("button", { name: strings.projectTasksTitle });
    expect(opener).toBeDisabled();
    await userEvent.click(opener);
    expect(screen.queryByRole("dialog", { name: strings.projectTasksTitle })).not.toBeInTheDocument();

    resolveUpdate?.({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      notes: "Neue Notiz",
      revision: 2,
    });

    await waitFor(() =>
      expect(
        screen.getByRole("button", {  name: /Projektverantwortung/ }),
      ).toBeEnabled(),
    );
    expect(opener).toBeEnabled();
  });

  it("marks the derived canonical Next Action, an eligible additional one, and a merely-marked-but-blocked task distinctly", async () => {
    const canonical = makeTask({ id: 7, projectId: 42, title: "Ort reservieren" });
    const additional = makeTask({
      id: 8,
      projectId: 42,
      title: "Menü abstimmen",
      additionalNextAction: true,
    });
    const markedButBlocked = makeTask({
      id: 9,
      projectId: 42,
      title: "Getränke bestellen",
      additionalNextAction: true,
      externalWait: { waitingFor: "Lieferant", revisitDate: null },
    });
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      tasks: [canonical, additional, markedButBlocked],
      nextAction: canonical,
      additionalNextActions: [additional],
    });

    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Ort reservieren");

    const canonicalRow = screen.getByText("Ort reservieren").closest("li")!;
    expect(within(canonicalRow).getByText(strings.nextActionBadgeCanonical)).toBeInTheDocument();

    const additionalRow = screen.getByText("Menü abstimmen").closest("li")!;
    expect(
      within(additionalRow).getByText(strings.nextActionBadgeAdditional),
    ).toBeInTheDocument();

    const blockedRow = screen.getByText("Getränke bestellen").closest("li")!;
    expect(within(blockedRow).getByText(strings.nextActionBadgeMarked)).toBeInTheDocument();
    expect(
      within(blockedRow).queryByText(strings.nextActionBadgeCanonical),
    ).not.toBeInTheDocument();
    expect(
      within(blockedRow).queryByText(strings.nextActionBadgeAdditional),
    ).not.toBeInTheDocument();
  });

  it("restores a cancelled draft without writing", async () => {
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Ort reservieren");

    const notesSection = screen
      .getByRole("heading", { name: "Notizen" })
      .closest("section")!;
    await userEvent.click(
      within(notesSection).getByRole("button", { name: "Bearbeiten" }),
    );
    await userEvent.type(
      within(notesSection).getByRole("textbox"),
      "Verworfen",
    );
    await userEvent.click(screen.getByRole("button", { name: strings.cancel }));

    expect(mockedApi.updateProject).not.toHaveBeenCalled();
    expect(screen.queryByText("Verworfen")).not.toBeInTheDocument();
    expect(within(notesSection).queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("reveals legal transitions only through the explicit Change status control", async () => {
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Ort reservieren");

    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: strings.status })).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: strings.changeProjectStatus }),
    );

    const statuses = screen.getByRole("group", { name: strings.status });
    expect(
      within(statuses).getByRole("button", { name: strings.completeProjectAction }),
    ).toBeInTheDocument();
    expect(
      within(statuses).queryByRole("button", { name: strings.reopen }),
    ).not.toBeInTheDocument();
  });

  it("asks explicitly whether to keep or delete tasks before deleting a project", async () => {
    mockedApi.deleteProject.mockResolvedValue(undefined);
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Ort reservieren");

    await userEvent.click(
      detailActionsTrigger(),
    );
    const deleteButton = screen.getByRole("button", { name: strings.deleteProject });
    await userEvent.click(deleteButton);

    const dialog = await screen.findByRole("dialog", {
      name: strings.deleteProjectChoiceTitle,
    });
    expect(mockedApi.deleteProject).not.toHaveBeenCalled();

    await userEvent.click(
      within(dialog).getByRole("button", { name: new RegExp(strings.deleteProjectOnlyLabel) }),
    );
    await waitFor(() =>
      expect(mockedApi.deleteProject).toHaveBeenCalledWith(42, { deleteTasks: false }),
    );
  });

  it("deletes a project's tasks too when that choice is made explicitly", async () => {
    mockedApi.deleteProject.mockResolvedValue(undefined);
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Ort reservieren");

    await userEvent.click(
      detailActionsTrigger(),
    );
    await userEvent.click(screen.getByRole("button", { name: strings.deleteProject }));

    const dialog = await screen.findByRole("dialog", {
      name: strings.deleteProjectChoiceTitle,
    });
    await userEvent.click(
      within(dialog).getByRole("button", {
        name: new RegExp(strings.deleteProjectWithTasksLabel),
      }),
    );
    await waitFor(() =>
      expect(mockedApi.deleteProject).toHaveBeenCalledWith(42, { deleteTasks: true }),
    );
  });

  it("renders deletion as a regular red action row, not a separate dialog-like button", async () => {
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Ort reservieren");
    await openDetailActions();
    expect(screen.getByRole("button", { name: strings.deleteProject })).toHaveClass("action-tile", "action-tile-danger");
    expect(screen.getByRole("button", { name: strings.deleteProject })).not.toHaveClass("btn-danger");
  });

  it("shows Calendar export beside Share only for a dated Project", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        ownerMemberId: 1,
        dueDate: "2026-09-15",
      }),
      tasks: [],
    });
    renderWithProviders(<ProjectDetailPage />);

    await openDetailActions();
    expect(
      await screen.findByRole("button", { name: "Teilen" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "In Kalender" }),
    ).toBeInTheDocument();
    const titleRow = screen
      .getByRole("heading", { level: 1, name: /Sommerfest planen/, hidden: true })
      .closest(".project-page-title-row");
    const actions = titleRow?.querySelector(".project-page-actions");
    expect(titleRow).toHaveClass("project-page-title-row");
    expect(actions).toHaveClass("project-page-actions");
    expect(within(actions as HTMLElement).getAllByRole("button", { hidden: true })).toHaveLength(3);
  });

  it("does not show Calendar export for a Project without a deadline", async () => {
    renderWithProviders(<ProjectDetailPage />);

    await openDetailActions();
    expect(
      await screen.findByRole("button", { name: "Teilen" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "In Kalender" }),
    ).not.toBeInTheDocument();
  });

  it("keeps sharing feedback visible in the header action menu", async () => {
    Object.defineProperty(navigator, "share", { configurable: true, value: undefined });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderWithProviders(<ProjectDetailPage />);

    await openDetailActions();
    const shareButton = await screen.findByRole("button", { name: "Teilen" });
    await userEvent.click(shareButton);

    expect(within(screen.getByRole("dialog", { name: strings.detailActions })).getByRole("status")).toHaveTextContent("In die Zwischenablage kopiert");
    expect(shareButton.closest(".native-share-control")?.querySelector("[role='status']")).toBeVisible();
  });

  it("returns focus to Actions after opening and cancelling an attachment", async () => {
    mockedApi.getProject.mockResolvedValue({ ...makeProject({ id: 42, title: "Attachment focus" }), tasks: [] });
    renderProjectRoute("/projects/42");
    await screen.findByRole("heading", { name: "Attachment focus" });
    const trigger = detailActionsTrigger();
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
    const attachment = await screen.findByRole("dialog", { name: "Anhang" });
    expect(screen.queryByRole("dialog", { name: strings.detailActions })).not.toBeInTheDocument();
    await userEvent.click(within(attachment).getByRole("button", { name: "Schließen" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(mockedApi.updateProject).not.toHaveBeenCalled();
  });

  it("inserts a header attachment at the active notes cursor without saving", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        ownerMemberId: 1,
        notes: "Vorher Nachher",
      }),
      tasks: [],
    });
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Sommerfest planen");

    const notesSection = screen
      .getByRole("heading", { name: "Notizen" })
      .closest("section")!;
    await userEvent.click(
      within(notesSection).getByRole("button", { name: "Bearbeiten" }),
    );
    const notes = within(notesSection).getByRole("textbox") as HTMLElement;
    selectMarkdown(notes, 7);

    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Datei auswählen"),
      new File(["pdf"], "receipt.pdf", { type: "application/pdf" }),
    );

    await waitFor(() =>
      expect(markdownValue(notes)).toBe("Vorher [receipt.pdf](paperless:73)Nachher"),
    );
    expect(mockedApi.updateProject).not.toHaveBeenCalled();
  });

  it("appends attachments through canonical project actions", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        ownerMemberId: 1,
        notes: "Bestehende Notiz",
      }),
      tasks: [],
    });
    mockedApi.updateProject.mockImplementation(async () => {
      const confirmed = makeProject({
        id: 42,
        title: "Sommerfest planen",
        ownerMemberId: 1,
        notes: "Bestehende Notiz\n\n[plan.pdf](paperless:73)",
        revision: 2,
      });
      mockedApi.getProject.mockResolvedValue({ ...confirmed, tasks: [] });
      return confirmed;
    });
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByText("Sommerfest planen");

    await openDetailActions();
    await userEvent.click(screen.getByRole("button", { name: "Anhang hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Datei auswählen"),
      new File(["pdf"], "plan.pdf", { type: "application/pdf" }),
    );

    await waitFor(() =>
      expect(mockedApi.updateProject).toHaveBeenCalledWith(42, {
        notes: "Bestehende Notiz\n\n[plan.pdf](paperless:73)",
        expectedRevision: 1,
      }),
    );
    expect(await screen.findByLabelText("1 Anhang")).toBeInTheDocument();
  });

  it.each(["append", "attachment"] as const)("ends project %s authoring on denied write while GET stays authorized", async kind => {
    const project = { ...makeProject({ id: 42, title: "Saved project", notes: "Saved notes" }), tasks: [] };
    mockedApi.getProject.mockResolvedValue(project);
    const cause = Object.assign(new Error("Raw denial"), { name: "ApiError", status: 403 });
    mockedApi.appendProjectNotes.mockRejectedValue(cause);
    mockedApi.updateProject.mockRejectedValue(cause);
    renderWithProviders(<ProjectDetailPage />);
    await screen.findByRole("heading", { name: project.title });
    if (kind === "append") {
      await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
      setMarkdownValue(screen.getByRole("textbox", { name: strings.appendNote }), "Private append");
      await userEvent.click(screen.getByRole("button", { name: strings.appendNote }));
    } else {
      await openDetailActions();
      await userEvent.click(screen.getByRole("button", { name: strings.attach }));
      await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "plan.pdf", { type: "application/pdf" }));
    }
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Anhang" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole("textbox", { name: strings.appendNote })).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: project.title })).toBeVisible();
    expect(screen.getByText(project.notes)).toBeVisible();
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

  it("returns full project details to the originating Review item", async () => {
    renderProjectRoute("/more/review");

    await userEvent.click(
      screen.getByRole("button", { name: "Open from Review" }),
    );
    expect(await screen.findByText("Sommerfest planen")).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("link", { name: `← ${strings.reviewTitle}` }),
    );

    expect(screen.getByText("Review destination")).toBeInTheDocument();
    expect(screen.getByLabelText("project-route")).toHaveTextContent(
      "/more/review|project:42:missing_driver:",
    );
  });

  it("opens the focused outcome editor on direct navigation and clears only the focus query when closed", async () => {
    renderProjectRoute("/projects/42?focus=outcome");

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(`${strings.criteria}: Sommerfest planen`)).toBeInTheDocument();
    expect(within(dialog).getByPlaceholderText(strings.addCriterionPlaceholder)).toHaveFocus();

    await userEvent.click(
      within(dialog).getAllByRole("button", { name: strings.close })[0]!,
    );
    expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects/42");
    expect(screen.getByLabelText("project-route")).not.toHaveTextContent("focus=");
  });

  it("routes a driver repair link to the one assign-driver workflow", async () => {
    renderProjectRoute("/projects/42?focus=driver");

    const dialog = await screen.findByRole("dialog", {
      name: `${strings.assignDriver}: Sommerfest planen`,
    });
    const control = within(dialog).getByRole("button", { name: "Mira" });
    await waitFor(() => expect(control).toHaveFocus());
  });

  it("routes a household backlog driver repair link through activation", async () => {
    const project = { ...makeProject({ id: 42, title: "Parked shared project", status: "backlog", scope: "household", ownerMemberId: null }), tasks: [] };
    mockedApi.getProject.mockResolvedValue(project);
    renderProjectRoute("/projects/42?focus=driver");

    expect(await screen.findByRole("dialog", { name: strings.activateStory })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: `${strings.assignDriver}: ${project.title}` })).not.toBeInTheDocument();
  });

  it("routes a completion repair link to unmet criteria before completing", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        ownerMemberId: 1,
        acceptanceCriteria: [
          makeCriterion({ id: 1, text: "Location gebucht", checked: false }),
        ],
      }),
      tasks: [],
    });
    renderProjectRoute("/projects/42?focus=completion");

    // `story.complete` resolves its own prerequisite: with an open criterion
    // the repair link lands in the focused completion checklist, never in
    // the structural criteria editor or a status form.
    const dialog = await screen.findByRole("dialog", {
      name: `${strings.completeWithCriteriaTitle}: Sommerfest planen`,
    });
    expect(within(dialog).getByRole("checkbox", { name: "Location gebucht" })).not.toBeChecked();
    expect(
      within(dialog).getByRole("button", { name: strings.completeProjectAction }),
    ).toBeDisabled();
    expect(mockedApi.updateProject).not.toHaveBeenCalled();
    expect(mockedApi.completeProject).not.toHaveBeenCalled();
  });

  it("completes directly from a completion repair link once criteria are met", async () => {
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({
        id: 42,
        title: "Sommerfest planen",
        ownerMemberId: 1,
        acceptanceCriteria: [
          makeCriterion({ id: 1, text: "Location gebucht", checked: true }),
        ],
      }),
      tasks: [],
    });
    renderProjectRoute("/projects/42?focus=completion");

    await waitFor(() =>
      expect(mockedApi.completeProject).toHaveBeenCalledWith(42, {
        expectedRevision: 1,
      }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens the project-scoped task capture sheet for a next-action repair link", async () => {
    renderProjectRoute("/projects/42?focus=next-action");

    const input = await screen.findByPlaceholderText(strings.splitTaskRowPlaceholder);
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByLabelText("project-route")).toHaveTextContent(
      "/projects/42?focus=next-action",
    );
  });

  it("opens the one focused planning workflow on the initial planning target", async () => {
    renderProjectRoute("/projects/42?focus=planning");

    // A planning repair link is the `task.plan` intent, so it must reach the
    // same focused workflow as the rail, keyboard and detail value — not a
    // route-specific inspector or a focus field inside the task details.
    const dialog = await screen.findByRole("dialog", {
      name: strings.planning,
    });
    expect(within(dialog).getByLabelText(strings.planningScheduledFor)).toHaveFocus();
    expect(dialog.querySelectorAll(".task-planning-editor:not([hidden])")).toHaveLength(1);
    expect(screen.getByLabelText("task-workflow-state")).toHaveTextContent("plan|7");
    expect(screen.getByLabelText("task-route-state")).toHaveTextContent("none|none");
  });

  it("skips an unplanned reference and plans the first unplanned action instead", async () => {
    mockedApi.getTask.mockImplementation(async (id) =>
      makeTask({
        id,
        projectId: 42,
        title: id === 71 ? "Moderatorin anfragen" : "Ablaufideen",
        kind: id === 70 ? "reference" : "action",
      }),
    );
    mockedApi.getProject.mockResolvedValue({
      ...makeProject({ id: 42, title: "Sommerfest planen", ownerMemberId: 1 }),
      tasks: [
        makeTask({
          id: 70,
          projectId: 42,
          kind: "reference",
          title: "Ablaufideen",
          children: [
            makeTask({
              id: 71,
              projectId: 42,
              parentTaskId: 70,
              title: "Moderatorin anfragen",
            }),
          ],
        }),
      ],
    });

    renderProjectRoute("/projects/42?focus=planning");

    expect(
      await screen.findByRole("dialog", {
        name: strings.planning,
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("dialog", { name: strings.planning })).toHaveLength(1);
    expect(screen.getByLabelText("task-workflow-state")).toHaveTextContent("plan|71");
  });

  it("keeps the initial planning target open until its planning workflow commits", async () => {
    mockedApi.updateTask.mockImplementation(async (id, input) =>
      makeTask({ id, projectId: 42, ...(input as Partial<Task>) }),
    );

    renderProjectRoute("/projects/42?focus=planning");

    const dialog = await screen.findByRole("dialog", {
      name: strings.planning,
    });
    await userEvent.click(
      within(dialog).getByRole("button", {
        name: strings.scheduleShortcutLabels.today,
      }),
    );
    expect(dialog).toBeInTheDocument();

    await userEvent.click(
      within(dialog).getByRole("button", { name: strings.save }),
    );

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(7, {
        scheduledDate: expect.any(String),
        expectedRevision: 1,
      }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("task-workflow-state")).toHaveTextContent(
        "none|none",
      ),
    );
    expect(mockedApi.getTask).not.toHaveBeenCalledWith(8);
  });

  it.each([
    ["focus removal", ["/projects/42?focus=planning"], "Remove planning focus"],
    ["Back navigation", ["/projects", "/projects/42?focus=planning"], "Back"],
  ])("closes its route-owned planning workflow on %s", async (_name, entries, action) => {
    renderProjectRoute(entries.at(-1)!, entries);

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: action }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(screen.getByLabelText("task-workflow-state")).toHaveTextContent("none|none");
    if (action === "Back") {
      expect(screen.getByText("Projects destination")).toBeInTheDocument();
    } else {
      expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects/42");
      expect(screen.getByLabelText("project-route")).not.toHaveTextContent("focus=");
    }
  });

  it("ends a user-opened task sheet on planning navigation and does not resurrect it on Back", async () => {
    renderProjectRoute("/projects", ["/projects"]);

    await userEvent.click(screen.getByRole("button", { name: "Open another task" }));
    await screen.findByRole("dialog", { name: strings.taskDetails });
    expect(
      await screen.findByText("Catering bestätigen", {
        selector: "h1",
      }),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Navigate to planning" }));
    expect(await screen.findByText("Sommerfest planen")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: strings.taskDetails })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Projects destination")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: strings.taskDetails })).not.toBeInTheDocument();
    expect(screen.getByLabelText("task-workflow-state")).toHaveTextContent("none|none");
  });

  it("does not resurrect a route-owned planner after leaving and using Back or Forward", async () => {
    renderProjectRoute("/projects", ["/projects"]);

    await userEvent.click(screen.getByRole("button", { name: "Navigate to planning" }));
    await screen.findByRole("dialog", { name: strings.planning });
    await userEvent.click(screen.getByRole("button", { name: "Leave project" }));
    expect(await screen.findByText("Projects destination")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() =>
      expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects/42"),
    );
    expect(screen.queryByRole("dialog", { name: strings.planning })).not.toBeInTheDocument();
    expect(screen.getByLabelText("task-workflow-state")).toHaveTextContent("none|none");

    await userEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(await screen.findByText("Projects destination")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: strings.planning })).not.toBeInTheDocument();
  });

  it("does not open a pending planning intent after the project identity is replaced", async () => {
    vi.useFakeTimers();
    try {
      mockedApi.getProject.mockImplementation(async id => ({
        ...makeProject({ id, title: `Projekt ${id}`, ownerMemberId: 1 }),
        tasks: [makeTask({ id: id === 42 ? 7 : 43, projectId: id })],
      }));
      renderProjectRoute("/projects/42?focus=planning");
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByText("Projekt 42")).toBeInTheDocument();
      expect(screen.getByLabelText("project-route")).not.toHaveTextContent("focus=");
      fireEvent.click(screen.getByRole("button", { name: "Navigate to another project" }));
      expect(screen.getByLabelText("project-route")).toHaveTextContent("/projects/43");

      await act(async () => {
        vi.runAllTimers();
        await Promise.resolve();
      });

      expect(screen.getByLabelText("task-workflow-state")).toHaveTextContent("none|none");
      expect(screen.queryByRole("dialog", { name: strings.planning })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
