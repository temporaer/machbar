import { TaskDetailSheet } from "../components/TaskDetailSheet";
import { useRefresh } from "../lib/refresh";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReviewItem } from "@machbar/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Link, Route, Routes, useLocation } from "react-router-dom";
import { api } from "../lib/api";
import { makeProject, makeTask } from "../test/fixtures";
import { renderWithProviders } from "../test/testUtils";
import { ReviewPage } from "./ReviewPage";
import { TaskWorkflowHost } from "../components/TaskWorkflowHost";
import { useTaskDetail } from "../lib/taskDetailContext";
import {
  CompletionFeedbackOwnerProvider,
  TaskCommandEligibilityProvider,
} from "../lib/useTaskActions";

vi.mock("../lib/api", () => ({
  api: {
    getAuthStatus: vi.fn().mockResolvedValue({
      enabled: false,
      authenticated: false,
      member: null,
    }),
    getMembers: vi.fn().mockResolvedValue([]),
    getTask: vi.fn(),
    getTaskRecurrenceHistory: vi.fn().mockResolvedValue({ summary: { hitCount: 0, missCount: 0, totalCount: 0, hitRate: null }, occurrences: [] }),
    getActivity: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    getTags: vi.fn().mockResolvedValue([]),
    getPhysicalContexts: vi.fn().mockResolvedValue([]),
    getReviewItems: vi.fn(),
    getProjects: vi.fn(),
    searchTasks: vi.fn(),
    getRefinementOwners: vi.fn().mockResolvedValue([]),
    getRefinementTasks: vi.fn().mockResolvedValue([]),
    acknowledgeProjectReview: vi.fn(),
    acknowledgeTaskReview: vi.fn(),
    completeTask: vi.fn(),
    cancelTask: vi.fn(),
    updateTask: vi.fn(),
    activateProject: vi.fn(),
    returnProjectToBacklog: vi.fn(),
    completeProject: vi.fn(),
    archiveProject: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);

function TestTaskDetailHost() {
  const { getHandoff } = useTaskDetail();
  const handoff = getHandoff();
  return (
    <CompletionFeedbackOwnerProvider owner={handoff?.completionFeedbackOwner ?? null}>
      <TaskCommandEligibilityProvider scope={handoff?.commandEligibility ?? null}>
        <TaskDetailSheet />
      </TaskCommandEligibilityProvider>
    </CompletionFeedbackOwnerProvider>
  );
}

function ReviewProjectDestination() {
  const location = useLocation();
  return (
    <>
      <output aria-label="repair-location">{location.pathname}{location.search}</output>
      <Link to="/more/review" state={location.state}>Back to Review</Link>
    </>
  );
}

describe("ReviewPage", () => {
  const project = makeProject({
    id: 4,
    title: "Küche renovieren",
    status: "active",
    ownerMemberId: 1,
  });
  const task = makeTask({
    id: 8,
    title: "Alte Lampen prüfen",
    status: "someday",
  });
  const recoveredTask = makeTask({
    id: 10,
    title: "Wasserfilter wechseln",
    status: "someday",
  });
  const staleProject = makeProject({
    id: 5,
    title: "Flur neu ordnen",
    status: "active",
    ownerMemberId: 1,
    nextAction: makeTask({ id: 9, projectId: 5 }),
  });
  const reviewItems: ReviewItem[] = [
    {
      entityType: "project",
      entityId: 4,
      entityTitle: project.title,
      projectId: 4,
      projectTitle: project.title,
      category: "clarification_repair",
      reason: "no_viable_progress_path",
      suggestedAction: { code: "add_next_action" },
    },
    {
      entityType: "project",
      entityId: 5,
      entityTitle: staleProject.title,
      projectId: 5,
      projectTitle: staleProject.title,
      category: "reconsider",
      reason: "active_stale",
      suggestedAction: { code: "review_project" },
    },
    {
      entityType: "task",
      entityId: 8,
      entityTitle: task.title,
      projectId: null,
      projectTitle: null,
      category: "reconsider",
      reason: "standalone_someday_stale",
      suggestedAction: { code: "review_task" },
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.getReviewItems.mockResolvedValue(reviewItems);
    mockedApi.getProjects.mockResolvedValue([project, staleProject]);
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.acknowledgeProjectReview.mockResolvedValue({
      ...staleProject,
      revision: 2,
      reviewedAt: "2026-08-31T20:00:00.000Z",
    });

    mockedApi.acknowledgeTaskReview.mockResolvedValue({
      ...task,
      revision: 2,
      reviewedAt: "2026-08-31T20:00:00.000Z",
    });
  });

  afterEach(() => { vi.useRealTimers(); });

  it("keeps review actions unavailable until all initial reads establish the command capability", async () => {
    let resolveProjects!: (projects: typeof project[]) => void;
    mockedApi.getProjects.mockReturnValue(new Promise(resolve => { resolveProjects = resolve; }));
    mockedApi.searchTasks.mockResolvedValue([{ ...task, status: "actionable" }]);
    mockedApi.updateTask.mockRejectedValue(new Error("Write rejected"));
    renderWithProviders(<ReviewPage />);

    const card = (await screen.findByText(task.title)).closest("article")!;
    const someday = await within(card).findByRole("button", { name: "Für Später behalten" });
    expect(someday).toBeDisabled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();

    await act(async () => resolveProjects([project, staleProject]));
    await waitFor(() => expect(someday).toBeEnabled());
    await userEvent.click(someday);
    expect(await within(card).findByRole("alert")).toHaveTextContent("Write rejected");
    expect(mockedApi.updateTask).toHaveBeenCalledOnce();
    expect(document.querySelector(".view-completion-notice")).not.toBeInTheDocument();
  });

  it("offers a status-neutral project review without an automatic lifecycle change", async () => {
    mockedApi.getReviewItems.mockResolvedValue([{
      entityType: "project",
      entityId: project.id,
      entityTitle: project.title,
      projectId: project.id,
      projectTitle: project.title,
      category: "reconsider",
      reason: "project_revisit_reached",
      suggestedAction: { code: "review_project" },
    }]);
    renderWithProviders(<Routes>
      <Route path="/more/review" element={<ReviewPage />} />
      <Route path="/projects/:id" element={<ReviewProjectDestination />} />
    </Routes>, { initialEntries: ["/more/review"] });
    expect(await screen.findByText("Die Wiedervorlage dieses Projekts ist erreicht.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Details öffnen" }));
    expect(await screen.findByLabelText("repair-location")).toHaveTextContent(`/projects/${project.id}`);
    expect(mockedApi.activateProject).not.toHaveBeenCalled();
    expect(mockedApi.returnProjectToBacklog).not.toHaveBeenCalled();
  });

  it("acknowledges a reached active-project revisit without changing its lifecycle", async () => {
    const item: ReviewItem = {
      entityType: "project",
      entityId: project.id,
      entityTitle: project.title,
      projectId: project.id,
      projectTitle: project.title,
      category: "reconsider",
      reason: "project_revisit_reached",
      suggestedAction: { code: "review_project" },
    };
    let acknowledged = false;
    mockedApi.getReviewItems.mockImplementation(async () => acknowledged ? [] : [item]);
    mockedApi.acknowledgeProjectReview.mockImplementation(async () => {
      acknowledged = true;
      return { ...project, revision: project.revision + 1, reviewedAt: "2026-10-25T11:00:00.000Z" };
    });
    renderWithProviders(<ReviewPage />);
    const card = (await screen.findByText(project.title)).closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "So beibehalten" }));
    await waitFor(() => expect(card).not.toBeInTheDocument());
    expect(mockedApi.acknowledgeProjectReview).toHaveBeenCalledWith(project.id, { expectedRevision: project.revision });
    expect(mockedApi.activateProject).not.toHaveBeenCalled();
    expect(mockedApi.returnProjectToBacklog).not.toHaveBeenCalled();
    expect(mockedApi.completeProject).not.toHaveBeenCalled();
    expect(mockedApi.archiveProject).not.toHaveBeenCalled();
  });

  it("shows pending feedback and an explicit rejected decision without removing the server issue", async () => {
    let reject!: (error: Error) => void;
    mockedApi.acknowledgeTaskReview.mockImplementation(() => new Promise((_resolve, rejectCommand) => { reject = rejectCommand; }));
    renderWithProviders(<ReviewPage />);
    const card = (await screen.findByText(task.title)).closest("article")!;
    const keep = within(card).getByRole("button", { name: "So beibehalten" });
    await userEvent.click(keep);
    expect(keep).toBeDisabled();
    expect(card.querySelector("fieldset")).toHaveAttribute("aria-busy", "true");
    await act(async () => reject(new Error("Decision rejected")));
    expect(await within(card).findByRole("alert")).toHaveTextContent("Decision rejected");
    expect(keep).toBeEnabled();
    expect(card).toBeInTheDocument();
  });

  it.each(["task", "project"] as const)("removes a resolved %s issue when the server omits it", async entityType => {
    const issue = reviewItems.find(item => item.entityType === entityType && item.category === "reconsider")!;
    const entity = entityType === "task" ? task : staleProject;
    let resolved = false;
    mockedApi.getReviewItems.mockImplementation(async () => resolved ? [] : [issue]);
    mockedApi.updateTask.mockImplementation(async () => { resolved = true; return { ...task, status: "actionable", revision: 2 }; });
    mockedApi.completeProject.mockImplementation(async () => { resolved = true; return { ...staleProject, status: "completed", revision: 2 }; });
    renderWithProviders(<ReviewPage />);
    const card = (await screen.findByText(entity.title)).closest("article")!;
    fireEvent.click(within(card).getByRole("button", { name: entityType === "task" ? "Machbar" : "Abschließen" }));
    await waitFor(() => expect(card).not.toBeInTheDocument());
    expect(resolved).toBe(true);
    expect(mockedApi.getReviewItems.mock.calls.length).toBeGreaterThan(1);
  });

  it.each([false, true])("removes a server-resolved project issue even when focused: %s", async keyboardFocused => {
    const issue = reviewItems.find(item => item.entityType === "project" && item.category === "reconsider")!;
    const confirmed = { ...staleProject, revision: 2, reviewedAt: "2026-10-25T11:00:00.000Z" };
    let acknowledged = false;
    mockedApi.getReviewItems.mockImplementation(async () => acknowledged ? [] : [issue]);
    mockedApi.getProjects.mockImplementation(async () => [acknowledged ? confirmed : staleProject]);
    mockedApi.acknowledgeProjectReview.mockImplementation(async () => { acknowledged = true; return confirmed; });
    renderWithProviders(<><ReviewPage /><button>Outside Review</button></>);
    const card = (await screen.findByText(staleProject.title)).closest("article")!;
    const keep = within(card).getByRole("button", { name: "So beibehalten" });
    if (keyboardFocused) act(() => keep.focus());
    fireEvent.click(keep);
    await waitFor(() => expect(card).not.toBeInTheDocument());
    expect(mockedApi.acknowledgeProjectReview).toHaveBeenCalledWith(staleProject.id, { expectedRevision: 1 });
    expect(acknowledged).toBe(true);
  });

  it("removes an acknowledged task when refreshed Review no longer includes it", async () => {
    const issue = reviewItems[2]!;
    const confirmed = { ...task, revision: 2, reviewedAt: "2026-10-25T11:00:00.000Z" };
    let acknowledged = false;
    mockedApi.getReviewItems.mockImplementation(async () => acknowledged ? [] : [issue]);
    mockedApi.searchTasks.mockImplementation(async () => [acknowledged ? confirmed : task]);
    mockedApi.acknowledgeTaskReview.mockImplementation(async () => {
      acknowledged = true;
      return confirmed;
    });
    renderWithProviders(<ReviewPage />);

    const card = (await screen.findByText(task.title)).closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "So beibehalten" }));

    await waitFor(() => {
      expect(mockedApi.getReviewItems.mock.calls.length).toBeGreaterThan(1);
      expect(card).not.toBeInTheDocument();
    });
  });

  it.each(["keyboard", "details"] as const)("lets Review regroup independently of %s interaction", async interaction => {
    let resolved = false;
    const current = { ...task, status: "actionable" as const, revision: 2 };
    mockedApi.getReviewItems.mockImplementation(async () => resolved ? [] : [reviewItems[2]!]);
    mockedApi.searchTasks.mockImplementation(async () => [resolved ? current : task]);
    mockedApi.getTask.mockResolvedValue(current);
    mockedApi.updateTask.mockImplementation(async () => { resolved = true; return current; });
    renderWithProviders(<><ReviewPage /><TaskDetailSheet /><button>Outside Review</button></>);
    const card = (await screen.findByText(task.title)).closest("article")!;
    if (interaction === "keyboard") {
      act(() => card.focus());
    } else {
      fireEvent.click(within(card).getAllByRole("button", { name: "Details öffnen" })[0]!);
      await screen.findByRole("dialog");
    }
    fireEvent.click(within(card).getByRole("button", { name: "Machbar" }));
    await waitFor(() => expect(card).not.toBeInTheDocument());
    if (interaction === "details") {
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Schließen" }));
    }
  });

  it("renders grouped decisions with reasons and keeps refinement tools optional", async () => {
    renderWithProviders(<ReviewPage />);

    expect(await screen.findByRole("heading", { name: "Fortschritt ermöglichen" }))
      .toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Bewusst bestätigen" })).toBeInTheDocument();
    expect(screen.getByText(/keinen ausführbaren nächsten Schritt/)).toBeInTheDocument();
    expect(screen.getAllByText(/länger nicht bewusst bestätigt/)).toHaveLength(2);
    const tools = screen.getByText("Optionale Planungswerkzeuge").closest("details");
    expect(tools).not.toHaveAttribute("open");
  });

  it.each([
    ["task", false],
    ["task", true],
    ["project", false],
    ["project", true],
  ] as const)("offers one self-review inspection for %s, explicit target: %s", async (entityType, explicitTarget) => {
    const source = reviewItems.find(item => item.entityType === entityType && item.category === "reconsider")!;
    const issue: ReviewItem = {
      ...source,
      suggestedAction: {
        ...source.suggestedAction,
        ...(explicitTarget ? { targetEntityType: entityType, targetEntityId: source.entityId } : {}),
      },
    };
    mockedApi.getReviewItems.mockResolvedValue([issue]);
    mockedApi.getTask.mockResolvedValue(task);
    renderWithProviders(
      <Routes>
        <Route path="/more/review" element={<><ReviewPage /><TaskDetailSheet /></>} />
        <Route path="/projects/:id" element={<ReviewProjectDestination />} />
      </Routes>,
      { initialEntries: ["/more/review"] },
    );
    const card = (await screen.findByText(issue.entityTitle)).closest("article")!;
    const details = within(card).getAllByRole("button", { name: "Details öffnen" });
    expect(details).toHaveLength(1);
    expect(within(card).getByRole("button", { name: "So beibehalten" })).toBeVisible();
    await userEvent.click(details[0]!);
    if (entityType === "task") {
      const dialog = await screen.findByRole("dialog");
      expect(mockedApi.getTask).toHaveBeenCalledWith(issue.entityId);
      await userEvent.click(within(dialog).getByRole("button", { name: "Schließen" }));
    } else {
      expect(screen.getByLabelText("repair-location")).toHaveTextContent(`/projects/${issue.entityId}`);
      await userEvent.click(screen.getByRole("link", { name: "Back to Review" }));
    }
    await waitFor(() => expect(screen.getByText(issue.entityTitle).closest("article")).toHaveFocus());
    expect(mockedApi.acknowledgeProjectReview).not.toHaveBeenCalled();
    expect(mockedApi.acknowledgeTaskReview).not.toHaveBeenCalled();
  });

  it.each([
    { source: 2, action: { code: "review_task", targetEntityId: 99 } },
    { source: 2, action: { code: "review_task", targetEntityType: "project" } },
    { source: 1, action: { code: "review_project", targetEntityId: 99 } },
    { source: 1, action: { code: "review_project", targetEntityType: "task" } },
    { source: 1, action: { code: "review_task" } },
    { source: 1, projectId: 99, action: { code: "review_project" } },
  ] satisfies { source: number; projectId?: number; action: ReviewItem["suggestedAction"] }[])(
    "retains non-equivalent inspection choices: %j",
    async ({ source, action, ...overrides }) => {
      const issue = { ...reviewItems[source]!, ...overrides, suggestedAction: action };
      mockedApi.getReviewItems.mockResolvedValue([issue]);
      renderWithProviders(<ReviewPage />);
      const card = (await screen.findByText(issue.entityTitle)).closest("article")!;
      expect(within(card).getAllByRole("button", { name: "Details öffnen" })).toHaveLength(2);
    },
  );

  it("reveals the preserved sizing and assignment tools only on demand", async () => {
    mockedApi.getRefinementOwners.mockResolvedValue([
      { ownerId: null, ownerName: null, S: 1, M: 0, L: 0, XL: 0, unestimated: 0, total: 1 },
    ]);
    mockedApi.getRefinementTasks.mockResolvedValue([
      {
        id: 19,
        revision: 1,
        parentTaskId: null,
        title: "Werkzeug sortieren",
        status: "actionable",
        size: "S",
        projectId: null,
        projectTitle: null,
        ownerMemberId: null,
        ownerInheritanceMode: "inherit",
        effectiveOwnerId: null,
        effectiveOwnerSource: "none",
        inheritedOwnerId: null,
        position: 0,
        updatedAt: "2026-08-31T00:00:00.000Z",
        blocked: false,
        executable: true,
        externalWait: null,
        nextBlockerAttentionDate: null,
        blockers: [],
        dependencies: [],
        effectiveTags: [],
      },
    ]);
    // Exercise the real page-level scope instead of the test harness fallback:
    // refinement rows consume InteractionScope when opened.
    renderWithProviders(<ReviewPage />, { interactionScope: false });

    await userEvent.click(
      await screen.findByText("Optionale Planungswerkzeuge"),
    );

    expect(await screen.findByText("Werkzeug sortieren")).toBeInTheDocument();
    expect(screen.getByText("Aufwand überblicken")).toBeInTheDocument();
  });

  it("acknowledges projects and tasks only from explicit decisions", async () => {
    renderWithProviders(<ReviewPage />);
    const projectCard = (await screen.findByText(project.title)).closest("article")!;
    const staleProjectCard = screen.getByText(staleProject.title).closest("article")!;
    const taskCard = screen.getByText(task.title).closest("article")!;

    expect(mockedApi.acknowledgeProjectReview).not.toHaveBeenCalled();
    expect(within(projectCard).queryByRole("button", { name: "So beibehalten" }))
      .not.toBeInTheDocument();
    await userEvent.click(
      within(staleProjectCard).getByRole("button", { name: "So beibehalten" }),
    );
    await userEvent.click(within(taskCard).getByRole("button", { name: "So beibehalten" }));

    await waitFor(() =>
      expect(mockedApi.acknowledgeProjectReview).toHaveBeenCalledWith(5, {
        expectedRevision: 1,
      }),
    );
    expect(mockedApi.acknowledgeTaskReview).toHaveBeenCalledWith(8, 1);
    expect(within(staleProjectCard).queryByText("Für jetzt bestätigt")).not.toBeInTheDocument();
    expect(within(taskCard).queryByText("Für jetzt bestätigt")).not.toBeInTheDocument();
  });

  it("offers only activate, reschedule, and archive for a reached backlog revisit", async () => {
    const reached = makeProject({
      id: 6,
      title: "Urlaubsplanung wieder ansehen",
      status: "backlog",
      availableActions: ["activate", "archive"],
    });
    mockedApi.getProjects.mockResolvedValue([reached]);
    mockedApi.getReviewItems.mockResolvedValue([
      {
        entityType: "project",
        entityId: reached.id,
        entityTitle: reached.title,
        projectId: reached.id,
        projectTitle: reached.title,
        category: "reconsider",
        reason: "backlog_revisit_reached",
        suggestedAction: {
          code: "defer_project",
          targetEntityType: "project",
          targetEntityId: reached.id,
        },
      },
    ]);

    renderWithProviders(<ReviewPage />);
    const card = (await screen.findByText(reached.title)).closest("article")!;

    expect(within(card).getByRole("button", { name: "Projekt aktivieren" }))
      .toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Wiedervorlage verschieben" }))
      .toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Archivieren" }))
      .toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "So beibehalten" }))
      .not.toBeInTheDocument();
  });

  it("reuses the canonical task lifecycle action for a Someday decision", async () => {
    mockedApi.updateTask.mockResolvedValue({ ...task, status: "actionable", revision: 2 });
    renderWithProviders(<ReviewPage />);
    const taskCard = (await screen.findByText(task.title)).closest("article")!;

    await userEvent.click(within(taskCard).getByRole("button", { name: "Machbar" }));

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(8, {
        status: "actionable",
        expectedRevision: 1,
      }),
    );
  });

  it("uses newer nested task data for Review decisions despite a retained edit", async () => {
    let current = task;
    mockedApi.searchTasks.mockImplementation(async () => [makeTask({ id: 100, children: [current] })]);
    mockedApi.updateTask.mockImplementation(async () => {
      current = { ...task, status: "actionable", revision: current.revision + 1 };
      return current;
    });
    function RefreshNewest() {
      const { bump } = useRefresh();
      return <button onClick={() => { current = { ...task, revision: 3 }; bump(); }}>Load newest revision</button>;
    }
    renderWithProviders(<><ReviewPage /><RefreshNewest /></>);
    const card = (await screen.findByText(task.title)).closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "Machbar" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, { status: "actionable", expectedRevision: 1 }));
    await userEvent.click(screen.getByRole("button", { name: "Load newest revision" }));
    const classify = await within(card).findByRole("button", { name: "Machbar" });
    await userEvent.click(classify);
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenLastCalledWith(task.id, { status: "actionable", expectedRevision: 3 }));
  });

  it("disables stale Review decisions when the queue refresh fails", async () => {
    let refreshFailed = false;
    let currentTask = task;
    mockedApi.getReviewItems.mockImplementation(async () => {
      if (refreshFailed) throw new Error("Review refresh failed");
      return [reviewItems[2]!];
    });
    mockedApi.searchTasks.mockImplementation(async () => [currentTask]);
    function FailRefresh() {
      const { bump } = useRefresh();
      return (
        <button
          type="button"
          onClick={() => {
            currentTask = { ...task, status: "done", revision: 2 };
            refreshFailed = true;
            void bump().catch(() => {});
          }}
        >
          Fail Review refresh
        </button>
      );
    }

    renderWithProviders(<><ReviewPage /><FailRefresh /></>);
    const card = (await screen.findByText(task.title)).closest("article")!;
    expect(within(card).getByRole("button", { name: "Machbar" })).toBeEnabled();

    await userEvent.click(screen.getByRole("button", { name: "Fail Review refresh" }));
    await screen.findByText(/Review refresh failed/);

    expect(within(card).getByRole("button", { name: "Machbar" })).toBeDisabled();
  });

  it("dismisses a pending child-policy decision when Review becomes stale", async () => {
    let refreshFailed = false;
    const taskWithChild = makeTask({
      ...task,
      children: [makeTask({ id: 11, parentTaskId: task.id, status: "actionable" })],
    });
    mockedApi.getReviewItems.mockImplementation(async () => {
      if (refreshFailed) throw new Error("Review refresh failed");
      return [reviewItems[2]!];
    });
    mockedApi.searchTasks.mockResolvedValue([taskWithChild]);
    function FailRefresh() {
      const { bump } = useRefresh();
      return (
        <button
          type="button"
          onClick={() => {
            refreshFailed = true;
            void bump().catch(() => {});
          }}
        >
          Fail Review refresh
        </button>
      );
    }

    renderWithProviders(<><ReviewPage /><FailRefresh /></>);
    const card = (await screen.findByText(task.title)).closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "Verwerfen" }));
    expect(await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Fail Review refresh" }));
    await screen.findByText(/Review refresh failed/);
    expect(screen.queryByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).not.toBeInTheDocument();

    refreshFailed = false;
    await userEvent.click(screen.getByRole("button", { name: /^Erneut versuchen$/ }));
    await waitFor(() => expect(within(card).getByRole("button", { name: "Verwerfen" })).toBeEnabled());
    expect(screen.queryByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).not.toBeInTheDocument();
  });

  it("locks the Review policy prompt during a write and shows a retryable failure", async () => {
    const parent = makeTask({ ...task, revision: 7, children: [makeTask({ id: 11, parentTaskId: task.id })] });
    mockedApi.getReviewItems.mockResolvedValue([reviewItems[2]!]);
    mockedApi.searchTasks.mockResolvedValue([parent]);
    let reject!: (error: Error) => void;
    mockedApi.cancelTask.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }))
      .mockResolvedValueOnce({ ...parent, status: "cancelled" });
    renderWithProviders(<ReviewPage />);
    const card = (await screen.findByText(task.title)).closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "Verwerfen" }));
    const prompt = await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    fireEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe verwerfen/ }));
    await waitFor(() => expect(mockedApi.cancelTask).toHaveBeenCalledTimes(1));
    for (const button of within(prompt).getAllByRole("button")) expect(button).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(prompt).toBeInTheDocument();
    await act(async () => reject(new Error("Review policy failed")));
    expect(await within(prompt).findByRole("alert")).toHaveTextContent("Review policy failed");
    fireEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe verwerfen/ }));
    await waitFor(() => expect(mockedApi.cancelTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.cancelTask).toHaveBeenNthCalledWith(2, parent.id, "leave_open", 7);
  });

  it.each([
    ["Aufgabe abschließen", "Nur diese Aufgabe erledigen", "complete"],
    ["Verwerfen", "Nur diese Aufgabe verwerfen", "cancel"],
  ] as const)("uses one detail-owned child decision for %s", async (action, choice, kind) => {
    const parent = makeTask({
      ...task,
      children: [makeTask({ id: 11, parentTaskId: task.id, status: "actionable" })],
    });
    mockedApi.getReviewItems.mockResolvedValue([reviewItems[2]!]);
    mockedApi.searchTasks.mockResolvedValue([parent]);
    mockedApi.getTask.mockResolvedValue(parent);
    mockedApi.completeTask.mockResolvedValue({ ...parent, status: "done" });
    mockedApi.cancelTask.mockResolvedValue({ ...parent, status: "cancelled" });
    renderWithProviders(<><ReviewPage /><TestTaskDetailHost /></>);
    const card = (await screen.findByText(task.title)).closest("article")!;
    fireEvent.click(within(card).getAllByRole("button", { name: "Details öffnen" })[0]!);
    await waitFor(() => expect(document.querySelector(".detail-meta-status-button")).toBeInTheDocument());
    const openDecision = () => {
      fireEvent.click(document.querySelector<HTMLButtonElement>(".detail-meta-status-button")!);
      fireEvent.click(within(screen.getByRole("dialog", { name: "Details" })).getByRole("button", { name: action }));
    };
    openDecision();
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    await userEvent.click(within(screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." }))
      .getByRole("button", { name: "Abbrechen" }));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.cancelTask).not.toHaveBeenCalled();
    openDecision();
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    await userEvent.click(within(screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." }))
      .getByRole("button", { name: new RegExp(choice) }));
    const mutation = kind === "complete" ? mockedApi.completeTask : mockedApi.cancelTask;
    await waitFor(() => expect(mutation).toHaveBeenCalledOnce());
    expect(mutation.mock.calls[0]).toContain(parent.revision);
  });

  it("rejects detail completion after a supporting Review read fails", async () => {
    let refreshFailed = false;
    mockedApi.getProjects.mockImplementation(async () => {
      if (refreshFailed) throw new Error("Projects refresh failed");
      return [project, staleProject];
    });
    mockedApi.getReviewItems.mockResolvedValue(reviewItems);
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.getTask.mockResolvedValue(task);
    mockedApi.completeTask.mockResolvedValue({ ...task, status: "done", revision: 2 });
    function FailSupportingRefresh() {
      const { bump } = useRefresh();
      return (
        <button type="button" onClick={() => {
          refreshFailed = true;
          void bump().catch(() => {});
        }}>
          Fail Projects refresh
        </button>
      );
    }

    renderWithProviders(<><ReviewPage /><TestTaskDetailHost /><FailSupportingRefresh /></>);
    const card = (await screen.findByText(task.title)).closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "Details öffnen" }));
    const detail = await screen.findByRole("dialog", { name: "Details" });
    await userEvent.click(screen.getByRole("button", { name: "Fail Projects refresh" }));
    await screen.findByText(/Projects refresh failed/);
    await userEvent.click(within(detail).getByRole("button", { name: /^Status / }));
    await userEvent.click(within(detail).getByRole("button", { name: /^Aufgabe abschließen$/ }));

    expect(mockedApi.completeTask).not.toHaveBeenCalled();

    refreshFailed = false;
    await userEvent.click(screen.getByRole("button", { name: /^Erneut versuchen$/ }));
    await waitFor(() => expect(screen.queryByText(/Projects refresh failed/)).not.toBeInTheDocument());
    await userEvent.click(within(detail).getByRole("button", { name: /^Status / }));
    await userEvent.click(within(detail).getByRole("button", { name: /^Aufgabe abschließen$/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
  });

  it("keeps the completion notice when a supporting refresh fails after the commit", async () => {
    let refreshFailed = false;
    mockedApi.getProjects.mockImplementation(async () => {
      if (refreshFailed) throw new Error("Projects refresh failed");
      return [project, staleProject];
    });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.completeTask.mockResolvedValue({ ...task, status: "done", revision: 2 });
    mockedApi.getTask.mockImplementation(async () => task);
    function FailSupportingRefresh() {
      const { bump } = useRefresh();
      return (
        <button
          type="button"
          onClick={() => {
            refreshFailed = true;
            void bump().catch(() => {});
          }}
        >
          Fail Projects refresh
        </button>
      );
    }
    renderWithProviders(<><ReviewPage /><TestTaskDetailHost /><FailSupportingRefresh /></>);

    const card = (await screen.findByText(task.title)).closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "Details öffnen" }));
    const detail = await screen.findByRole("dialog", { name: "Details" });
    await userEvent.click(within(detail).getByRole("button", { name: /^Status / }));
    await userEvent.click(within(detail).getByRole("button", { name: /^Aufgabe abschließen$/ }));
    await waitFor(() => expect(document.querySelector(".view-completion-notice")).toHaveTextContent(task.title));

    await userEvent.click(screen.getByRole("button", { name: "Fail Projects refresh" }));
    await screen.findByText(/Projects refresh failed/);
    expect(document.querySelector(".view-completion-notice")).toHaveTextContent(task.title);
  });

  it("keeps commands disabled during initial reads and preserves the view owner after loading", async () => {
    let releaseProjects!: (value: typeof project[]) => void;
    mockedApi.getProjects.mockReturnValueOnce(new Promise(resolve => {
      releaseProjects = resolve;
    }));
    mockedApi.getReviewItems.mockResolvedValue([
      ...reviewItems,
      {
        entityType: "task",
        entityId: recoveredTask.id,
        entityTitle: recoveredTask.title,
        projectId: null,
        projectTitle: null,
        category: "reconsider",
        reason: "standalone_someday_stale",
        suggestedAction: { code: "review_task" },
      },
    ]);
    mockedApi.searchTasks.mockResolvedValue([task, recoveredTask]);
    mockedApi.getTask.mockImplementation(async id => id === recoveredTask.id ? recoveredTask : task);
    let commitCompletion!: (value: typeof task) => void;
    mockedApi.completeTask.mockImplementation(() => new Promise(resolve => {
      commitCompletion = resolve;
    }));
    renderWithProviders(<><ReviewPage /><TestTaskDetailHost /></>);

    const card = (await screen.findByText(task.title)).closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "Details öffnen" }));
    const detail = await screen.findByRole("dialog", { name: "Details" });
    await userEvent.click(within(detail).getByRole("button", { name: /^Status / }));
    await userEvent.click(within(detail).getByRole("button", { name: /^Aufgabe abschließen$/ }));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(document.querySelector(".view-completion-notice")).not.toBeInTheDocument();

    await act(async () => {
      releaseProjects([project, staleProject]);
    });
    await waitFor(() => expect(within(card).getByRole("button", { name: "Machbar" })).toBeEnabled());
    expect(document.querySelector(".view-completion-notice")).not.toBeInTheDocument();
    await userEvent.click(within(detail).getByRole("button", { name: /^Status / }));
    await userEvent.click(within(detail).getByRole("button", { name: /^Aufgabe abschließen$/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    await act(async () => {
      commitCompletion({ ...task, status: "done", revision: 2 });
    });
    await waitFor(() => expect(document.querySelector(".view-completion-notice")).toHaveTextContent(task.title));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Details" })).not.toBeInTheDocument());

    mockedApi.completeTask.mockResolvedValue({ ...recoveredTask, status: "done", revision: 2 });
    const recoveredCard = (await screen.findByText(recoveredTask.title)).closest("article")!;
    await userEvent.click(within(recoveredCard).getByRole("button", { name: "Details öffnen" }));
    const recoveredDetail = await screen.findByRole("dialog", { name: "Details" });
    await userEvent.click(within(recoveredDetail).getByRole("button", { name: /^Status / }));
    await userEvent.click(within(recoveredDetail).getByRole("button", { name: /^Aufgabe abschließen$/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.querySelector(".view-completion-notice")).toHaveTextContent(recoveredTask.title));
  });

  it("returns from project repair to the originating focused queue item", async () => {
    renderWithProviders(
      <Routes>
        <Route path="/more/review" element={<ReviewPage />} />
        <Route path="/projects/:id" element={<ReviewProjectDestination />} />
      </Routes>,
      { initialEntries: ["/more/review"] },
    );
    const card = (await screen.findByText(project.title)).closest("article")!;

    await userEvent.click(
      within(card).getByRole("button", { name: "Nächsten Schritt hinzufügen" }),
    );
    expect(screen.getByLabelText("repair-location")).toHaveTextContent(
      "/projects/4?focus=next-action",
    );
    await userEvent.click(screen.getByRole("link", { name: "Back to Review" }));

    await waitFor(() =>
      expect(screen.getByText(project.title).closest("article")).toHaveFocus(),
    );
  });

  it("opens the underlying project independently of its suggested repair", async () => {
    renderWithProviders(
      <Routes>
        <Route path="/more/review" element={<ReviewPage />} />
        <Route path="/projects/:id" element={<ReviewProjectDestination />} />
      </Routes>,
      { initialEntries: ["/more/review"] },
    );
    const card = (await screen.findByText(project.title)).closest("article")!;

    await userEvent.click(
      within(card).getByRole("button", { name: "Details öffnen" }),
    );

    expect(screen.getByLabelText("repair-location")).toHaveTextContent(
      "/projects/4",
    );
  });

  /**
   * Review decides *which* repair a reason calls for; it must not decide how
   * that repair is edited. Each of these dispatches a canonical command and
   * gets the same focused workflow every other entry point (rail, keyboard,
   * detail value) gets — never the large detail sheet scrolled to a field.
   */
  describe("repairs route through canonical focused workflows", () => {
    const waitingTask = makeTask({
      id: 30,
      title: "Angebot einholen",
      status: "actionable",
    });
    const xlTask = makeTask({ id: 31, title: "Umzug", status: "actionable" });
    const unplannedTask = makeTask({ id: 32, title: "Steuer", status: "actionable" });

    function repairItem(
      entityId: number,
      entityTitle: string,
      reason: ReviewItem["reason"],
      code: ReviewItem["suggestedAction"]["code"],
    ): ReviewItem {
      return {
        entityType: "task",
        entityId,
        entityTitle,
        projectId: null,
        projectTitle: null,
        category: "clarification_repair",
        reason,
        suggestedAction: { code },
      };
    }

    beforeEach(() => {
      mockedApi.getProjects.mockResolvedValue([]);
      mockedApi.searchTasks.mockResolvedValue([waitingTask, xlTask, unplannedTask]);
      mockedApi.getTask.mockImplementation(async (id: number) =>
        [waitingTask, xlTask, unplannedTask].find((candidate) => candidate.id === id)!,
      );
    });

    it("opens the canonical planning workflow for a plan_task repair", async () => {
      mockedApi.getReviewItems.mockResolvedValue([
        repairItem(32, unplannedTask.title, "backlog_planned_work", "plan_task"),
      ]);
      renderWithProviders(
        <>
          <ReviewPage />
          <TaskWorkflowHost />
        </>,
      );
      const card = (await screen.findByText(unplannedTask.title)).closest("article")!;

      await userEvent.click(within(card).getByRole("button", { name: "Planen" }));

      const sheet = await screen.findByRole("dialog");
      expect(within(sheet).getAllByText("Geplant für").length).toBeGreaterThan(0);
    });

    it("opens the canonical revisit editor for a set_followup repair", async () => {
      mockedApi.getReviewItems.mockResolvedValue([
        repairItem(30, waitingTask.title, "waiting_without_followup", "set_followup"),
      ]);
      renderWithProviders(
        <>
          <ReviewPage />
          <TaskWorkflowHost />
        </>,
      );
      const card = (await screen.findByText(waitingTask.title)).closest("article")!;

      await userEvent.click(
        within(card).getByRole("button", { name: "Wiedervorlage setzen" }),
      );

      const sheet = await screen.findByRole("dialog");
      expect(within(sheet).getByLabelText("Datum")).toHaveFocus();
      expect(sheet.querySelectorAll(".task-planning-editor:not([hidden])")).toHaveLength(1);
    });

    it("opens the canonical splitting workflow for an add_child repair", async () => {
      mockedApi.getReviewItems.mockResolvedValue([
        repairItem(31, xlTask.title, "xl_without_children", "add_child"),
      ]);
      renderWithProviders(
        <>
          <ReviewPage />
          <TaskWorkflowHost />
        </>,
      );
      const card = (await screen.findByText(xlTask.title)).closest("article")!;

      await userEvent.click(
        within(card).getByRole("button", { name: "Teilaufgabe hinzufügen" }),
      );

      const sheet = await screen.findByRole("dialog");
      expect(
        within(sheet).getByRole("heading", { name: "Aufgabe aufteilen" }),
      ).toBeInTheDocument();
    });
  });
});
