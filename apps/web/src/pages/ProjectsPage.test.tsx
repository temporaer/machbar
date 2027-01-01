import { useLocation } from "react-router-dom";
import { useState } from "react";
import { useProjectActions } from "../lib/useProjectActions";
import { useRefresh } from "../lib/refresh";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "../test/testUtils";
import { ProjectsPage } from "./ProjectsPage";
import { IdentitySelector } from "../components/IdentitySelector";
import { TaskDetailSheet } from "../components/TaskDetailSheet";
import { TaskWorkflowHost } from "../components/TaskWorkflowHost";
import { useTaskDetail } from "../lib/taskDetailContext";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { CompletionFeedbackOwnerProvider, TaskCommandEligibilityProvider } from "../lib/useTaskActions";
import { api, ApiError } from "../lib/api";
import { makeCriterion, makeMember, makeProject, makeTag, makeTask } from "../test/fixtures";
import "../styles/index.css";
import "../components/ProjectStoryRow.css";

vi.mock("../lib/api", async () => ({
  ApiError: (await vi.importActual<typeof import("../lib/api")>("../lib/api")).ApiError,
  api: {
    getMembers: vi.fn(),
    getHomeAssistantStatus: vi.fn(),
    getProjects: vi.fn(),
    getTask: vi.fn(),
    searchTasks: vi.fn(),
    getTags: vi.fn().mockResolvedValue([]),
    createProject: vi.fn(),
    updateProject: vi.fn(),
    updateTask: vi.fn(),
    activateProject: vi.fn(),
    transitionTaskStatus: vi.fn(),
    completeTask: vi.fn(),
    cancelTask: vi.fn(),
    returnProjectToBacklog: vi.fn(),
    completeProject: vi.fn(),
    acknowledgeProjectReview: vi.fn(),
    reopenProject: vi.fn(),
    archiveProject: vi.fn(),
    addCriterion: vi.fn(),
    checkCriterion: vi.fn(),
    updateCriterion: vi.fn(),
    reorderCriteria: vi.fn(),
    removeCriterion: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);
afterEach(() => { vi.useRealTimers(); });

async function flushMicrotasks(times = 3) {
  for (let i = 0; i < times; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
}

function swipeRow(row: HTMLElement, deltaX: number) {
  const content = row.querySelector(".story-row-content") as HTMLElement;
  fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
  fireEvent.pointerMove(content, { clientX: deltaX, pointerId: 1 });
  fireEvent.pointerUp(content, { clientX: deltaX, pointerId: 1 });
}

function swipeTaskRow(row: HTMLElement, deltaX: number) {
  const content = row.querySelector(".task-row-content") as HTMLElement;
  fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
  fireEvent.pointerMove(content, { clientX: deltaX, pointerId: 1 });
  fireEvent.pointerUp(content, { clientX: deltaX, pointerId: 1 });
}

function rowFor(container: HTMLElement, title: string): HTMLElement {
  const rows = [...container.querySelectorAll<HTMLElement>(".story-row")];
  const row = rows.find((r) => r.textContent?.includes(title));
  if (!row) throw new Error(`Keine Zeile für "${title}" gefunden`);
  return row;
}

function visibleListOptionLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLButtonElement>(".list-option-button")]
    .filter((button) => {
      let element: HTMLElement | null = button;
      while (element && element !== container) {
        if (getComputedStyle(element).display === "none") return false;
        element = element.parentElement;
      }
      return true;
    })
    .map((button) => button.textContent ?? "");
}

function RefreshTrigger({ onRefresh }: { onRefresh?: () => void }) {
  const refresh = useRefresh();
  return (
    <button
      type="button"
      onClick={() => {
        onRefresh?.();
        void refresh.bump();
      }}
    >
      Refresh reads
    </button>
  );
}

function DetailHost() {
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

function WorkflowControls() {
  const workflow = useTaskWorkflow();
  return <button onClick={workflow.close}>Close workflow</button>;
}

describe("ProjectsPage – Scrum workflow on every row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.searchTasks.mockResolvedValue([]);
    window.localStorage.clear();
    window.sessionStorage.clear();
    // The default "Meine & offen" scope only shows the selected member's own
    // stories plus unassigned ones (see the dedicated filtering describe
    // block below) — this whole suite is about the workflow gestures, not
    // filtering, so it selects Mira up front to keep every fixture visible.
    window.localStorage.setItem("machbar:identity-member-id", "1");
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" })]);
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
      contexts: [],
      people: [],
    });
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 70,
        title: "Backlog-Geschichte",
        status: "backlog",
        ownerMemberId: null,
        acceptanceCriteria: [makeCriterion({ id: 1, projectId: 70, checked: true })],
      }),
      makeProject({
        id: 71,
        title: "Aktive Geschichte",
        status: "active",
        ownerMemberId: 1,
        openCount: 0,
        doneCount: 1,
        nextAction: makeTask({ id: 710, title: "Nächster Schritt" }),
      }),
      makeProject({
        id: 72,
        title: "Fertige Geschichte",
        status: "completed",
        ownerMemberId: 1,
        nextAction: makeTask({ projectId: 72 }),
      }),
      makeProject({ id: 73, title: "Archivierte Geschichte", status: "archived", ownerMemberId: 1 }),
    ]);
  });

  it("shows backlog projects in a collapsed later section without page help", async () => {
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");

    const hint =
      "Projekte halten ein gewünschtes Ergebnis und den Weg dorthin zusammen. Aktiv sind sie nur mit einem nächsten Schritt oder bewusstem Warten.";
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Hinweise zu dieser Seite/ })).not.toBeInTheDocument();
    const badges = [...container.querySelectorAll(".story-row-status-badge")].map((b) => b.textContent);
    const backlogSection = container.querySelector<HTMLDetailsElement>(
      '[data-project-section="later"]',
    );
    expect(backlogSection).not.toBeNull();
    expect(backlogSection).not.toHaveAttribute("open");
    const backlogHeading = screen.getByRole("heading", { name: "Später (1)" });
    expect(backlogHeading).toBeInTheDocument();
    expect(screen.getByText("Backlog-Geschichte")).not.toBeVisible();
    await userEvent.click(backlogHeading);
    expect(screen.getByText("Backlog-Geschichte")).toBeVisible();
    expect(badges).toEqual(["Aktiv", "Später", "Abgeschlossen", "Archiviert"]);
  });

  it("offers the Aufräumrunde shortcut only when the Home Assistant AI Task is ready", async () => {
    mockedApi.getHomeAssistantStatus.mockResolvedValueOnce({
      connected: true,
      instanceId: "ha-1",
      protocolVersion: 3,
      connectedAt: null,
      lastUpdateAt: null,
      stale: false,
      supportedProtocolVersion: 3,
      protocolOutdated: false,
      lastRequestPollAt: null,
      workerOnline: true,
      intake: null,
      intakeReady: true,
      contexts: [],
      people: [],
    });
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");
    const shortcut = screen.getByRole("link", { name: "Aufräumrunde starten" });
    expect(shortcut).toHaveAttribute("href", "/more/cleanup-round");
    expect(shortcut).toHaveClass("cleanup-round-shortcut");
    expect(screen.queryByRole("button", { name: "Runde starten" })).not.toBeInTheDocument();
  });

  it("hides the Aufräumrunde shortcut when the Home Assistant AI Task is unavailable", async () => {
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");
    expect(
      screen.queryByRole("link", { name: "Aufräumrunde starten" }),
    ).not.toBeInTheDocument();
  });

  it("creates a title-only inactive project and opens its document, preserving the title after a failure", async () => {
    mockedApi.createProject.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(makeProject({ id: 87, title: "Only a title", status: "backlog" }));
    function Location() { const location = useLocation(); return <output aria-label="location">{location.pathname}{JSON.stringify(location.state)}</output>; }
    renderWithProviders(<><ProjectsPage /><Location /></>, { initialEntries: ["/projects"] });
    await screen.findByText("Aktive Geschichte");
    await userEvent.click(screen.getByRole("button", { name: "Projekt anlegen" }));
    const dialog = screen.getByRole("dialog", { name: "Neues Projekt" });
    await userEvent.type(within(dialog).getByLabelText("Projekttitel"), "Only a title");
    await userEvent.click(within(dialog).getByRole("button", { name: "Projekt anlegen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
    expect(within(dialog).getByDisplayValue("Only a title")).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: "Projekt anlegen" }));
    await waitFor(() => expect(screen.getByLabelText("location")).toHaveTextContent('/projects/87{"createdProjectId":87}'));
    expect(mockedApi.createProject).toHaveBeenLastCalledWith({ title: "Only a title" }, expect.any(Object));
    expect(screen.queryByRole("dialog", { name: "Aufgaben hinzufügen" })).not.toBeInTheDocument();
  });

  it("opens project creation from the bottom-right plus button", async () => {
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");

    const addButton = screen.getByRole("button", { name: "Projekt anlegen" });
    expect(addButton).toHaveClass("quick-add-fab");
    expect(addButton).toHaveTextContent("+");
    expect(container.querySelector(".page-header")).not.toContainElement(addButton);

    await userEvent.click(addButton);
    expect(screen.getByRole("heading", { name: "Neues Projekt" })).toBeInTheDocument();
  });

  it("changes a status only through named buttons, never through a status dropdown", async () => {
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");

    expect(screen.queryAllByRole("combobox")).toHaveLength(0);
    expect(container.querySelector("select")).toBeNull();

    // Every row exposes its next workflow step as an explicitly labelled
    // control, and the status badge itself is not interactive. Terminal
    // statuses (completed/archived) have no primary/forward action — their
    // transitions live in the lifecycle rail instead.
    const expected: [string, string | null][] = [
      ["Aktive Geschichte", "Abschließen"],
      ["Fertige Geschichte", null],
      ["Archivierte Geschichte", null],
    ];
    for (const [title, label] of expected) {
      const row = rowFor(container, title);
      const primary = row.querySelector(".story-row-primary") as HTMLElement;
      if (label) {
        expect(primary).toHaveAttribute("aria-label", label);
        expect(primary).not.toBeDisabled();
      } else {
        expect(primary).toHaveAttribute("aria-label", "Workflow-Schritt");
        expect(primary).toBeDisabled();
      }
      const badge = row.querySelector(".story-row-status-badge") as HTMLElement;
      expect(badge.tagName).toBe("SPAN");
      expect(badge).not.toHaveAttribute("role");
      expect(badge).not.toHaveAttribute("tabindex");
      fireEvent.click(within(row).getByRole("button", { name: "Weitere Aktionen" }));
      if (label) {
        const chips = within(row).getByRole("group", { name: "Weitere Aktionen" });
        expect(within(chips).queryAllByRole("button").length).toBeLessThanOrEqual(3);
        expect(within(chips).queryAllByRole("combobox")).toHaveLength(0);
      } else {
        const chips = within(row).getByRole("group", { name: "Weitere Aktionen" });
        expect(chips.querySelector(".rail-main-grid")).toBeNull();
        expect(within(chips).getByRole("status")).toBeInTheDocument();
      }
    }
  });

  it("completes an active project from the right-swipe lifecycle rail, straight from the Projekte tab", async () => {
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");
    mockedApi.completeProject.mockResolvedValue(
      makeProject({ id: 71, title: "Aktive Geschichte", status: "completed", ownerMemberId: 1 }),
    );

    swipeRow(rowFor(container, "Aktive Geschichte"), 100);
    const lifecycle = within(rowFor(container, "Aktive Geschichte")).getByRole("group", { name: "Status" });
    expect(within(lifecycle).getByRole("button", { name: "Aktiv" })).toHaveAttribute("aria-current", "true");
    fireEvent.click(within(lifecycle).getByRole("button", { name: "Abschließen" }));
    await act(async () => {
      await flushMicrotasks();
    });

    expect(mockedApi.completeProject).toHaveBeenCalledWith(71, {
      expectedRevision: 1,
    });
    expect(rowFor(container, "Aktive Geschichte").querySelector(".story-row-status-badge")).toHaveTextContent(
      "Aktiv",
    );
  });

  it("keeps lifecycle-only terminal projects out of the contextual left rail", async () => {
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Archivierte Geschichte");

    const row = rowFor(container, "Archivierte Geschichte");
    swipeRow(row, -100);
    const actions = within(row).getByRole("group", { name: "Weitere Aktionen" });
    expect(actions.querySelector(".rail-main-grid")).toBeNull();
    expect(within(actions).getByRole("status")).toBeInTheDocument();

    swipeRow(row, 100);
    const lifecycle = within(row).getByRole("group", { name: "Status" });
    expect(within(lifecycle).getByRole("button", { name: "Zurück zu Später" })).toBeInTheDocument();
    expect(within(lifecycle).queryByRole("button", { name: "Projekt starten" })).not.toBeInTheDocument();
    expect(within(lifecycle).queryByRole("button", { name: "Archivieren" })).not.toBeInTheDocument();
  });

  it("removes a project when its successful command refetch omits it", async () => {
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Fertige Geschichte");
    mockedApi.reopenProject.mockResolvedValue(
      makeProject({ id: 72, title: "Fertige Geschichte", status: "active", ownerMemberId: 1 }),
    );
    // The next refetch drops the story from the list entirely.
    mockedApi.getProjects.mockResolvedValue([]);

    swipeRow(rowFor(container, "Fertige Geschichte"), 100);
    const lifecycle = within(rowFor(container, "Fertige Geschichte")).getByRole("group", { name: "Status" });
    fireEvent.click(within(lifecycle).getByRole("button", { name: "Wieder öffnen" }));
    await act(async () => {
      await flushMicrotasks();
    });

    expect(mockedApi.reopenProject).toHaveBeenCalledWith(72, {
      expectedRevision: 1,
    });
    await waitFor(() => expect(screen.queryByText("Fertige Geschichte")).not.toBeInTheDocument());
  });

  it("naturally regroups a project after its tag command is confirmed", async () => {
    const oldTag = makeTag({ id: 91, name: "Original area", kind: "area" });
    const newTag = makeTag({ id: 92, name: "New area", kind: "area" });
    const project = makeProject({ id: 90, title: "Retag held project", status: "active", ownerMemberId: 1,
      effectiveTags: [oldTag], nextAction: makeTask({ id: 900 }) });
    const held = { ...project, revision: 2, reviewedAt: "2026-10-25T12:30:00Z" };
    const updated = { ...held, revision: 3, effectiveTags: [newTag] };
    let phase = 0;
    mockedApi.getProjects.mockImplementation(async () => [phase === 0 ? project : phase === 1 ? held : updated]);
    mockedApi.acknowledgeProjectReview.mockImplementation(async () => { phase = 1; return held; });
    mockedApi.updateProject.mockImplementation(async () => { phase = 2; return updated; });
    function Controls() {
      const actions = useProjectActions();
      return <>
        <button onClick={() => void actions.acknowledgeReview(project)}>Hold project</button>
        <button onClick={() => void actions.update(held, { tagIds: [newTag.id] })}>Retag in workflow</button>
      </>;
    }
    renderWithProviders(<><ProjectsPage /><Controls /></>);
    await screen.findByText(project.title);
    fireEvent.click(screen.getByRole("button", { name: /Gruppierung.*Keine/ }));
    fireEvent.click(within(screen.getByRole("group", { name: "Gruppieren nach" })).getByRole("button", { name: "Bereich" }));
    const originalGroup = screen.getByRole("heading", { name: oldTag.name }).closest(".collapsible-group")!;
    const originalRow = screen.getByText(project.title).closest("li")!;
    fireEvent.click(screen.getByRole("button", { name: "Hold project" }));
    await waitFor(() => expect(phase).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Retag in workflow" }));
    await screen.findByRole("heading", { name: newTag.name });
    expect(originalGroup).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: newTag.name })).toBeInTheDocument();
    expect(screen.getAllByText(project.title)).toHaveLength(1);
  });

  it("uses equal-revision project data to refresh derived next-action fields during a hold", async () => {
    const project = makeProject({
      id: 93,
      title: "Project with refreshed guidance",
      status: "active",
      ownerMemberId: 1,
      nextAction: makeTask({ id: 930, title: "Old next action" }),
    });
    const held = { ...project, revision: 2, reviewedAt: "2026-10-25T12:30:00Z" };
    const refreshed = { ...held, nextAction: makeTask({ id: 931, title: "Fresh next action" }), stuckReason: null };
    let phase = 0;
    mockedApi.getProjects.mockImplementation(async () => [phase === 0 ? project : phase === 1 ? held : refreshed]);
    mockedApi.acknowledgeProjectReview.mockImplementation(async () => { phase = 1; return held; });
    function Controls() {
      const actions = useProjectActions();
      const refresh = useRefresh();
      return <>
        <button onClick={() => void actions.acknowledgeReview(project)}>Hold project</button>
        <button onClick={() => { phase = 2; refresh.bump(); }}>Refresh derived project data</button>
      </>;
    }
    renderWithProviders(<><ProjectsPage /><Controls /></>);
    await screen.findByText(/Old next action/);

    fireEvent.click(screen.getByRole("button", { name: "Hold project" }));
    await waitFor(() => expect(mockedApi.getProjects.mock.calls.length).toBeGreaterThan(1));
    fireEvent.click(screen.getByRole("button", { name: "Refresh derived project data" }));

    expect(await screen.findByText(/Fresh next action/)).toBeInTheDocument();
    expect(screen.queryByText(/Old next action/)).not.toBeInTheDocument();
  });

  it("offers tag types instead of tag values and groups stories by the selected type", async () => {
    const phone = makeTag({ id: 91, name: "Telefon", kind: "area" });
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 90,
        title: "Anruf erledigen",
        status: "active",
        effectiveTags: [phone],
        nextAction: makeTask({ id: 900, title: "Nummer wählen" }),
      }),
      makeProject({
        id: 92,
        title: "Ohne Kontext",
        status: "active",
        nextAction: makeTask({ id: 920, title: "Nächster Schritt" }),
      }),
    ]);

    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Anruf erledigen");

    const scopeToggle = within(
      document.querySelector(".page-header") as HTMLElement,
    ).getByRole("button", { name: "Projekte aller Personen anzeigen" });
    const groupingTrigger = screen.getByRole("button", { name: /Gruppierung.*Keine/ });
    const controls = groupingTrigger.closest(".projects-controls") as HTMLElement;
    expect(getComputedStyle(controls).marginBottom).toBe("12px");
    expect(scopeToggle).toHaveAttribute("aria-pressed", "false");
    expect(groupingTrigger).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById(groupingTrigger.getAttribute("aria-controls")!)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Filter/ })).not.toBeInTheDocument();
    expect(document.getElementById("project-filter-options")).toBeNull();
    expect(screen.queryByRole("group", { name: "Gruppieren nach" })).not.toBeInTheDocument();

    fireEvent.click(scopeToggle);
    expect(scopeToggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(groupingTrigger);
    const grouping = screen.getByRole("group", { name: "Gruppieren nach" });
    expect(groupingTrigger).toHaveAttribute("aria-expanded", "true");
    expect(visibleListOptionLabels(controls)).toEqual([
      "Keine",
      "Person",
      "Bereich",
    ]);
    expect(screen.queryByRole("button", { name: "Telefon" })).not.toBeInTheDocument();

    fireEvent.click(within(grouping).getByRole("button", { name: "Bereich" }));
    expect(groupingTrigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: "Gruppieren nach" })).not.toBeInTheDocument();
    expect(groupingTrigger).toHaveFocus();
    expect(screen.getByRole("heading", { name: "Telefon" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Ohne Bereich" })).toBeInTheDocument();
  });
});

describe("ProjectsPage – search, visibility scope and sort", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.searchTasks.mockResolvedValue([]);
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" }), makeMember({ id: 2, name: "Theo" })]);
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 1,
        title: "Miras aktive Geschichte",
        status: "active",
        ownerMemberId: 1,
        nextAction: makeTask({ id: 10, title: "Nächster Schritt" }),
        waitingOn: ["Antwort vom Bauamt"],
      }),
      makeProject({
        id: 2,
        title: "Festgefahrene Geschichte",
        status: "active",
        ownerMemberId: 1,
        stuckReason: "no_next_action",
      }),
      makeProject({
        id: 3,
        title: "Küche renovieren",
        status: "active",
        ownerMemberId: null,
        acceptanceCriteria: [makeCriterion({ id: 30, projectId: 3, text: "Fliesen sind café-farben lackiert" })],
      }),
      makeProject({
        id: 4,
        title: "Theos Geschichte",
        status: "active",
        ownerMemberId: 2,
        nextAction: makeTask({ id: 40, title: "Nächster Schritt" }),
      }),
      makeProject({
        id: 5,
        title: "Backlog Küche",
        status: "backlog",
        ownerMemberId: null,
      }),
    ]);
  });

  it("defaults the scope to the selected member's stories plus unassigned ones ('Meine & offen')", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Miras aktive Geschichte");

    expect(screen.getByText("Festgefahrene Geschichte")).toBeInTheDocument();
    expect(screen.getByText("Küche renovieren")).toBeInTheDocument();
    expect(screen.getByText("Backlog Küche")).toBeInTheDocument();
    expect(screen.queryByText("Theos Geschichte")).not.toBeInTheDocument();
  });

  it("shows only unassigned stories in the default scope when no identity is selected", async () => {
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Küche renovieren");

    expect(screen.queryByText("Miras aktive Geschichte")).not.toBeInTheDocument();
    expect(screen.queryByText("Festgefahrene Geschichte")).not.toBeInTheDocument();
    expect(screen.queryByText("Theos Geschichte")).not.toBeInTheDocument();
  });

  it("re-evaluates visibility immediately when the selected identity changes", async () => {
    renderWithProviders(
      <>
        <IdentitySelector />
        <ProjectsPage />
      </>,
    );
    await screen.findByText("Küche renovieren");
    expect(screen.queryByText("Theos Geschichte")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("option", { name: /Theo/ }));

    await waitFor(() => expect(screen.getByText("Theos Geschichte")).toBeInTheDocument());
    expect(screen.queryByText("Miras aktive Geschichte")).not.toBeInTheDocument();
    expect(screen.getByText("Küche renovieren")).toBeInTheDocument();
  });

  it("switches between my and all projects from the compact header toggle", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Küche renovieren");

    const header = container.querySelector<HTMLElement>(".page-header")!;
    const toggle = within(header).getByRole("button", {
      name: "Projekte aller Personen anzeigen",
    });
    expect(toggle).toHaveClass("page-header-button", "projects-scope-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText("Theos Geschichte")).not.toBeInTheDocument();

    await userEvent.click(toggle);
    await waitFor(() => expect(screen.getByText("Theos Geschichte")).toBeInTheDocument());
    expect(screen.getByText("Miras aktive Geschichte")).toBeInTheDocument();
    expect(screen.getByText("Festgefahrene Geschichte")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(toggle);
    await waitFor(() =>
      expect(screen.queryByText("Theos Geschichte")).not.toBeInTheDocument(),
    );
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(toggle);
    await waitFor(() =>
      expect(toggle).toHaveAttribute("aria-pressed", "false"),
    );
  });

  it("shares the scope selection with the rest of the app via session storage", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    window.sessionStorage.setItem("machbar:today-scope", "work");
    renderWithProviders(<ProjectsPage />);

    const toggle = await screen.findByRole("button", {
      name: "Nur eigene Projekte anzeigen",
    });
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(toggle);
    await waitFor(() =>
      expect(window.sessionStorage.getItem("machbar:today-scope")).toBe(
        "mine",
      ),
    );
  });

  it("searches title, criteria, and waiting reasons case-insensitively and diacritic-tolerantly", async () => {
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Küche renovieren");
    fireEvent.click(
      screen.getByRole("button", {
        name: "Projekte aller Personen anzeigen",
      }),
    );
    await screen.findByText("Theos Geschichte");

    const searchInput = screen.getByLabelText("Suchen");
    fireEvent.change(searchInput, { target: { value: "cafe" } });

    await waitFor(() => {
      expect(screen.getByText("Küche renovieren")).toBeInTheDocument();
      expect(screen.queryByText("Theos Geschichte")).not.toBeInTheDocument();
      expect(screen.queryByText("Miras aktive Geschichte")).not.toBeInTheDocument();
    });

    fireEvent.change(searchInput, { target: { value: "bauamt" } });

    await waitFor(() => {
      expect(screen.getByText("Miras aktive Geschichte")).toBeInTheDocument();
      expect(screen.queryByText("Küche renovieren")).not.toBeInTheDocument();
    });
  });

  it("shows a hint when the current search only matches projects hidden by the scope toggle", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Küche renovieren");

    fireEvent.change(screen.getByLabelText("Suchen"), {
      target: { value: "Theo" },
    });

    expect(
      await screen.findByText("1 weiterer Treffer bei anderen Personen"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Alle anzeigen" })).toBeInTheDocument();
    expect(screen.queryByText("Theos Geschichte")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Alle anzeigen" }));
    await waitFor(() =>
      expect(screen.getByText("Theos Geschichte")).toBeInTheDocument(),
    );
    expect(
      screen.queryByText("1 weiterer Treffer bei anderen Personen"),
    ).not.toBeInTheDocument();
  });

  it("sorts active-stuck stories after actionable ones and before active waiting", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Miras aktive Geschichte");

    const titles = [...container.querySelectorAll(".story-row-title")].map((n) => n.childNodes[0]?.textContent);
    expect(titles).toEqual([
      "Miras aktive Geschichte",
      "Festgefahrene Geschichte",
      "Küche renovieren",
      "Backlog Küche",
    ]);
  });

  it("distinguishes 'no projects at all' from 'no projects match the filter'", async () => {
    mockedApi.getProjects.mockResolvedValue([]);
    renderWithProviders(<ProjectsPage />);
    expect(await screen.findByText("Keine Projekte oder späteren Einzelaufgaben vorhanden.")).toBeInTheDocument();
  });

  it("shows the filtered-empty state when stories exist but none match the current search", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Miras aktive Geschichte");

    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "nichts passt hier" } });

    expect(await screen.findByText("Keine Projekte oder späteren Einzelaufgaben für Suche/Filter.")).toBeInTheDocument();
    expect(screen.queryByText("Miras aktive Geschichte")).not.toBeInTheDocument();
  });

  it("distinguishes a search-hidden standalone Later task from an empty inventory", async () => {
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([
      makeTask({ id: 501, title: "Later task", status: "someday" }),
    ]);
    renderWithProviders(<ProjectsPage />);
    await screen.findByRole("heading", { name: "Später (1)" });
    const reads = mockedApi.searchTasks.mock.calls.length;

    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "no match" } });
    expect(screen.getByText("Keine Projekte oder späteren Einzelaufgaben für Suche/Filter.")).toBeInTheDocument();
    expect(screen.queryByText("Keine Projekte oder späteren Einzelaufgaben vorhanden.")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "" } });
    expect(screen.getByRole("heading", { name: "Später (1)" })).toBeInTheDocument();
    expect(mockedApi.searchTasks).toHaveBeenCalledTimes(reads);
  });

  it("distinguishes a scope-hidden standalone Later task and restores it", async () => {
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([
      makeTask({ id: 502, title: "Work Later task", status: "someday", scope: "work" }),
    ]);
    renderWithProviders(<ProjectsPage />);
    expect(await screen.findByText("Keine Projekte oder späteren Einzelaufgaben für Suche/Filter.")).toBeInTheDocument();
    const reads = mockedApi.searchTasks.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "Projekte aller Personen anzeigen" }));
    fireEvent.click(screen.getByRole("button", { name: "Nur eigene Arbeitsprojekte anzeigen" }));
    expect(screen.getByRole("heading", { name: "Später (1)" })).toBeInTheDocument();
    expect(mockedApi.searchTasks).toHaveBeenCalledTimes(reads);
  });

  it("finds another household member's Later task without exposing it in mine scope", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([
      makeTask({ id: 504, title: "Other Later task", status: "someday", effectiveOwnerId: 2 }),
    ]);
    renderWithProviders(<ProjectsPage />);
    expect(await screen.findByText("Keine Projekte oder späteren Einzelaufgaben für Suche/Filter.")).toBeInTheDocument();
    expect(screen.queryByText("Other Later task")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Projekte aller Personen anzeigen" }));
    expect(screen.getByRole("heading", { name: "Später (1)" })).toBeInTheDocument();
  });

  it("does not count an active standalone task as Plans inventory", async () => {
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([
      makeTask({ id: 503, status: "actionable", effectivelyDeferred: false }),
    ]);
    renderWithProviders(<ProjectsPage />);
    expect(await screen.findByText("Keine Projekte oder späteren Einzelaufgaben vorhanden.")).toBeInTheDocument();
  });

  it("keeps a retained row subject to the same filter/search and never duplicates it against a refetch", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Miras aktive Geschichte");
    mockedApi.completeProject.mockResolvedValue(
      makeProject({ id: 1, title: "Miras aktive Geschichte", status: "completed", ownerMemberId: 1 }),
    );
    // The refetch after completion still returns the same story — the
    // retained (optimistic) and refetched copies must not both render.
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 1, title: "Miras aktive Geschichte", status: "completed", ownerMemberId: 1 }),
      makeProject({
        id: 2,
        title: "Festgefahrene Geschichte",
        status: "active",
        ownerMemberId: 1,
        stuckReason: "no_next_action",
      }),
      makeProject({ id: 3, title: "Küche renovieren", status: "backlog", ownerMemberId: null }),
    ]);

    swipeRow(rowFor(container, "Miras aktive Geschichte"), 100);
    const lifecycle = within(rowFor(container, "Miras aktive Geschichte")).getByRole("group", { name: "Status" });
    fireEvent.click(within(lifecycle).getByRole("button", { name: "Abschließen" }));
    await act(async () => {
      await flushMicrotasks();
    });

    expect(mockedApi.completeProject).toHaveBeenCalledWith(1, {
      expectedRevision: 1,
    });
    expect(screen.getAllByText("Miras aktive Geschichte")).toHaveLength(1);
  });
});

describe("ProjectsPage – workflow sections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.searchTasks.mockResolvedValue([]);
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.localStorage.setItem("machbar:identity-member-id", "1");
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" })]);
  });

  it("shows deferred project and standalone task roots together with a root-only count", async () => {
    const laterProject = makeProject({
      id: 80,
      title: "Deferred plan",
      status: "backlog",
      effectivelyDeferred: true,
    });

    const nestedProject = makeProject({
      id: 81,
      title: "Nested deferred plan",
      status: "active",
      parentId: laterProject.id,
      effectivelyDeferred: true,
    });
    const deferredChild = makeTask({
      id: 91,
      title: "Deferred child",
      parentTaskId: 90,
      status: "someday",
      effectivelyDeferred: true,
    });
    const deferredTask = makeTask({
      id: 90,
      title: "Deferred standalone root",
      status: "someday",
      effectivelyDeferred: true,
      children: [deferredChild],
    });
    const activeTask = makeTask({
      id: 92,
      title: "Available standalone task",
      status: "actionable",
      effectivelyDeferred: false,
    });
    mockedApi.getProjects.mockResolvedValue([laterProject, nestedProject]);
    mockedApi.searchTasks.mockResolvedValue([deferredTask, deferredChild, activeTask]);

    const { container } = renderWithProviders(<ProjectsPage />);
    const laterHeading = await screen.findByRole("heading", { name: "Später (2)" });
    const laterSection = container.querySelector<HTMLDetailsElement>(
      '[data-project-section="later"]',
    );

    expect(laterSection).not.toHaveAttribute("open");
    expect(screen.queryByText("Available standalone task")).not.toBeInTheDocument();
    await userEvent.click(laterHeading);
    expect(screen.getByRole("heading", { name: "Projekte (1)" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Einzelaufgaben (1)" })).toBeInTheDocument();
    expect(screen.getByText("Deferred plan")).toBeVisible();
    expect(screen.getByText("Deferred standalone root")).toBeVisible();
    expect(screen.getByText("Deferred child")).toBeVisible();
    expect(screen.queryByText("Nested deferred plan")).not.toBeInTheDocument();
  });

  it("keeps known standalone tasks visible but marks the inventory incomplete when projects fail", async () => {
    const standalone = makeTask({ id: 501, title: "Known standalone", status: "someday" });
    const projectTask = makeTask({
      id: 502,
      title: "Unknown project task",
      projectId: 999,
      status: "someday",
    });
    mockedApi.getProjects.mockRejectedValue(new Error("Projects unavailable"));
    mockedApi.searchTasks.mockResolvedValue([standalone, projectTask]);

    renderWithProviders(<ProjectsPage />);

    expect(await screen.findByRole("heading", { name: "Später (Bestand unvollständig)" })).toBeVisible();
    expect(await screen.findByText(standalone.title)).toBeInTheDocument();
    expect(screen.queryByText(projectTask.title)).not.toBeInTheDocument();
    expect(screen.getByText("Ein Teil des Bestands konnte nicht geladen werden; angezeigte Einträge und Anzahl sind möglicherweise unvollständig.")).toBeVisible();
    expect(screen.getByText("Projects unavailable")).toBeVisible();
    await userEvent.type(screen.getByRole("textbox", { name: "Suchen" }), projectTask.title);
    expect(screen.getByText(projectTask.title)).toBeVisible();
    expect(screen.getByRole("heading", { name: "Später (Bestand unvollständig)" })).toBeVisible();
  });

  it.each(["projects", "tasks"] as const)("does not claim an empty inventory when the %s read fails", async (failed) => {
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([]);
    if (failed === "projects") mockedApi.getProjects.mockRejectedValue(new Error("Read unavailable"));
    else mockedApi.searchTasks.mockRejectedValue(new Error("Read unavailable"));

    renderWithProviders(<ProjectsPage />);
    expect(await screen.findByText("Read unavailable")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Später (Bestand unvollständig)" })).toBeVisible();
    expect(screen.queryByText("Keine Projekte oder späteren Einzelaufgaben vorhanden.")).not.toBeInTheDocument();
    expect(screen.queryByText("Keine Projekte oder späteren Einzelaufgaben für Suche/Filter.")).not.toBeInTheDocument();
  });

  it("shows project refresh failures and restores a fresh complete inventory on retry", async () => {
    const project = makeProject({ id: 503, title: "Stale plan", status: "backlog" });
    let failRefresh = false;
    mockedApi.getProjects.mockImplementation(async () => {
      if (failRefresh) throw new Error("Project refresh unavailable");
      return [project];
    });
    mockedApi.searchTasks.mockResolvedValue([]);

    renderWithProviders(
      <>
        <ProjectsPage />
        <RefreshTrigger onRefresh={() => { failRefresh = true; }} />
      </>,
    );
    expect(await screen.findByText(project.title)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    expect(await screen.findByText("Project refresh unavailable")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Später (Bestand unvollständig)" })).toBeVisible();
    expect(screen.getByText(project.title)).toBeInTheDocument();
    const section = screen.getByRole("heading", { name: "Später (Bestand unvollständig)" }).closest("details")!;
    await userEvent.click(screen.getByRole("heading", { name: "Später (Bestand unvollständig)" }));
    expect(section).toHaveAttribute("open");

    failRefresh = false;
    const retries = screen.getAllByRole("button", { name: "Erneut versuchen" });
    await userEvent.click(retries[0]!);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Später (1)" })).toBeVisible());
    expect(section).toHaveAttribute("open");
    expect(screen.queryByText("Der angezeigte Bestand ist veraltet; angezeigte Einträge und Anzahl können veraltet sein.")).not.toBeInTheDocument();
  });

  it("does not classify a task as standalone against stale project membership", async () => {
    const staleProject = makeProject({ id: 512, title: "Previously loaded plan", status: "backlog" });
    const newlyProjectOwnedTask = makeTask({
      id: 513,
      title: "Task in an unseen project",
      projectId: 999,
      status: "someday",
    });
    let failRefresh = false;
    mockedApi.getProjects.mockImplementation(async () => {
      if (failRefresh) throw new Error("Project refresh unavailable");
      return [staleProject];
    });
    mockedApi.searchTasks.mockImplementation(async () => failRefresh ? [newlyProjectOwnedTask] : []);

    renderWithProviders(
      <>
        <ProjectsPage />
        <RefreshTrigger onRefresh={() => { failRefresh = true; }} />
      </>,
    );
    expect(await screen.findByText(staleProject.title)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    expect(await screen.findByText("Project refresh unavailable")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Später (Bestand unvollständig)" })).toBeVisible();
    expect(screen.queryByText(newlyProjectOwnedTask.title)).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: "Suchen" }), "Task in an unseen project");
    expect(screen.getByText(newlyProjectOwnedTask.title)).toBeVisible();
    expect(screen.getByRole("heading", { name: "Später (Bestand unvollständig)" })).toBeVisible();
    failRefresh = false;
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await screen.findByRole("heading", { name: "Später (1)" });
    expect(screen.getByText(newlyProjectOwnedTask.title)).toBeVisible();
  });

  it.each(["projects", "tasks"] as const)("preserves an opened Later disclosure when the delayed %s read finishes", async (delayed) => {
    const project = makeProject({ id: 521, title: "Partial plan", status: "backlog" });
    const task = makeTask({ id: 522, title: "Partial task", status: "someday" });
    let finish!: () => void;
    const hold = new Promise<void>(resolve => { finish = resolve; });
    mockedApi.getProjects.mockImplementation(async () => { if (delayed === "projects") await hold; return [project]; });
    mockedApi.searchTasks.mockImplementation(async () => { if (delayed === "tasks") await hold; return [task]; });

    const { container } = renderWithProviders(<ProjectsPage />);
    const heading = await screen.findByRole("heading", { name: "Später (Bestand unvollständig)" });
    await screen.findByText(delayed === "projects" ? task.title : project.title);
    const section = container.querySelector<HTMLDetailsElement>('[data-project-section="later"]')!;
    expect(section).not.toHaveAttribute("open");
    await userEvent.click(heading);
    expect(section).toHaveAttribute("open");
    await act(async () => { finish(); });
    await screen.findByRole("heading", { name: "Später (2)" });
    expect(section).toHaveAttribute("open");
  });

  it("keeps Later task lifecycle commands unavailable after a stale task refresh", async () => {
    const task = makeTask({ id: 504, title: "Stale deferred task", status: "someday" });
    let failRefresh = false;
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(async () => {
      if (failRefresh) throw new Error("Task refresh unavailable");
      return [task];
    });
    mockedApi.completeTask.mockResolvedValue(task);

    renderWithProviders(
      <>
        <ProjectsPage />
        <RefreshTrigger onRefresh={() => { failRefresh = true; }} />
      </>,
    );
    const row = (await screen.findByText(task.title)).closest("li")!;
    await userEvent.click(screen.getByRole("heading", { name: "Später (1)" }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    expect(await screen.findByText("Task refresh unavailable")).toBeVisible();

    fireEvent.click(within(row).getByRole("button", { name: "Erledigt" }));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.transitionTaskStatus).not.toHaveBeenCalled();
  });

  it("retires an open Later child decision on access loss and restores it after a successful read", async () => {
    const child = makeTask({ id: 506, title: "Open child", status: "actionable", parentTaskId: 505 });
    const parent = makeTask({
      id: 505,
      title: "Deferred parent",
      status: "someday",
      children: [child],
    });
    let access: "granted" | "denied" = "granted";
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(async () => {
      if (access === "denied") throw new ApiError(403, "Task access revoked");
      return [parent, child];
    });
    mockedApi.completeTask.mockResolvedValue(parent);

    renderWithProviders(
      <>
        <ProjectsPage />
        <RefreshTrigger onRefresh={() => { access = "denied"; }} />
      </>,
    );
    const parentRow = (await screen.findByText(parent.title)).closest("li")!;
    await userEvent.click(screen.getByRole("heading", { name: "Später (1)" }));
    fireEvent.click(parentRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(screen.getAllByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).not.toBeInTheDocument();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();

    access = "granted";
    await userEvent.click(screen.getAllByRole("button", { name: "Erneut versuchen" })[0]!);
    const restoredRow = (await screen.findByText(parent.title)).closest("li")!;
    fireEvent.click(restoredRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await userEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
  });

  it("retains the compact read but retires an open decision when scope changes", async () => {
    const parent = { ...makeTask({ id: 516, title: "Compact parent", status: "someday" }), inventoryParentId: null };
    const child = { ...makeTask({ id: 517, title: "Compact child", status: "actionable", parentTaskId: parent.id }), inventoryParentId: parent.id };
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child]);

    renderWithProviders(<ProjectsPage />);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    const row = screen.getByText(parent.title).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeVisible();
    const reads = mockedApi.searchTasks.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Projekte aller Personen anzeigen" }));
    expect(mockedApi.searchTasks).toHaveBeenCalledTimes(reads);
    expect(screen.getByText(parent.title)).toBeVisible();
    expect(screen.getByRole("heading", { name: "Später (1)" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).not.toBeInTheDocument();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("retires a pending child decision when the effective search changes without rereading", async () => {
    const parent = makeTask({ id: 551, title: "Café parent", status: "someday" });
    const child = makeTask({ id: 552, title: "Child", parentTaskId: parent.id });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child]);
    renderWithProviders(<ProjectsPage />);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "cafe" } });
    fireEvent.click(screen.getByText(parent.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeVisible();
    const reads = mockedApi.searchTasks.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: " CAFÉ " } });
    expect(screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeVisible();
    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "parent" } });
    expect(screen.queryByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).not.toBeInTheDocument();
    expect(mockedApi.searchTasks).toHaveBeenCalledTimes(reads);
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it.each(["settled", "pending"] as const)("retires %s cancellation feedback when search changes", async (order) => {
    const task = makeTask({ id: 553, title: "Search cancellation", status: "someday" });
    let commit!: (value: typeof task) => void;
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.cancelTask.mockImplementation(() => new Promise(resolve => { commit = resolve; }));
    renderWithProviders(<ProjectsPage />);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    const row = screen.getByText(task.title).closest("li")!;
    swipeTaskRow(row, 140);
    fireEvent.click(within(row).getByRole("button", { name: "Verworfen" }));
    await waitFor(() => expect(commit).toBeDefined());
    if (order === "settled") {
      await act(async () => { commit({ ...task, status: "cancelled" }); });
      await screen.findByText(/Search cancellation.*verworfen/i);
      fireEvent.click(screen.getByRole("button", { name: /Gruppierung.*Keine/ }));
      fireEvent.click(within(screen.getByRole("group", { name: "Gruppieren nach" })).getByRole("button", { name: "Bereich" }));
      expect(screen.getByText(/Search cancellation.*verworfen/i)).toBeVisible();
    }
    const reads = mockedApi.searchTasks.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "unrelated" } });
    expect(screen.queryByText(/Search cancellation.*verworfen/i)).not.toBeInTheDocument();
    expect(mockedApi.searchTasks).toHaveBeenCalledTimes(reads);
    if (order === "pending") {
      await act(async () => { commit({ ...task, status: "cancelled" }); });
      await waitFor(() => expect(mockedApi.searchTasks.mock.calls.length).toBeGreaterThan(reads));
      expect(screen.queryByText(/Search cancellation.*verworfen/i)).not.toBeInTheDocument();
    }
    expect(mockedApi.cancelTask).toHaveBeenCalledOnce();
  });

  it.each(["before", "after"] as const)("preserves inline completion across search changes %s commit until the shared read catches up", async order => {
    const task = makeTask({ id: 554, title: "Search completion", status: "someday" });
    let commit!: (value: typeof task) => void;
    let releaseRead!: (value: typeof task[]) => void;
    let completed = false;
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(async () => completed
      ? new Promise(resolve => { releaseRead = resolve; })
      : [task]);
    mockedApi.completeTask.mockImplementation(() => new Promise(resolve => { commit = resolve; }));
    const { container } = renderWithProviders(<ProjectsPage />);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-workitem-id="554"] .task-row-checkbox')!);
    await waitFor(() => expect(commit).toBeDefined());
    const reads = mockedApi.searchTasks.mock.calls.length;
    const changeSearch = () => {
      fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "unrelated" } });
      fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "" } });
    };
    if (order === "before") changeSearch();
    completed = true;
    await act(async () => { commit({ ...task, status: "done", revision: task.revision + 1 }); });
    await waitFor(() => expect(container.querySelector(".task-row-state-done")).toBeInTheDocument());
    if (order === "after") changeSearch();
    expect(mockedApi.searchTasks).toHaveBeenCalledTimes(reads);
    const checkbox = container.querySelector<HTMLButtonElement>('[data-workitem-id="554"] .task-row-checkbox')!;
    expect(checkbox).toBeDisabled();
    fireEvent.click(checkbox);
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
    await waitFor(() => expect(releaseRead).toBeDefined(), { timeout: 5000 });
    await act(async () => { releaseRead([{ ...task, status: "done", revision: task.revision + 1 }]); });
    await waitFor(() => expect(container.querySelector('[data-workitem-id="554"]')).not.toBeInTheDocument());
  }, 8000);

  it("retires a row decision when a successful refresh removes its last Later task", async () => {
    const parent = makeTask({ id: 523, title: "Removed parent", status: "someday" });
    const child = makeTask({ id: 524, title: "Removed child", parentTaskId: parent.id });
    const replacement = makeTask({ id: 525, title: "New Later task", status: "someday" });
    let rows = [parent, child];
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(async () => rows);
    renderWithProviders(<><ProjectsPage /><RefreshTrigger /></>);

    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.click(screen.getByText(parent.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toBeVisible();
    rows = [];
    fireEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    await waitFor(() => expect(screen.queryByText(parent.title)).not.toBeInTheDocument());
    rows = [replacement];
    fireEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    await screen.findByText(replacement.title);
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(0);
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it.each(["revision", "descendants"] as const)("retires a Later decision when its refreshed %s changes", async changed => {
    const parent = makeTask({ id: 535, title: "Refreshed parent", status: "someday" });
    const child = makeTask({ id: 536, title: "Old child", parentTaskId: parent.id });
    const replacement = makeTask({ id: 537, title: "New child", parentTaskId: parent.id });
    let rows = [parent, child];
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(async () => rows);
    mockedApi.completeTask.mockResolvedValue({ ...parent, revision: 3, status: "done" });
    renderWithProviders(<><ProjectsPage /><RefreshTrigger /></>);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.click(screen.getByText(parent.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    rows = changed === "revision" ? [{ ...parent, revision: parent.revision + 1 }, child] : [parent, replacement];
    fireEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    await waitFor(() => expect(document.querySelectorAll("#child-policy-title")).toHaveLength(0));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(parent.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await userEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    expect(mockedApi.completeTask.mock.calls[0]).toContain(rows[0]!.revision);
  });

  it.each([
    ["Aufgabe abschließen", "Nur diese Aufgabe erledigen", "complete"],
    ["Verwerfen", "Nur diese Aufgabe verwerfen", "cancel"],
  ] as const)("owns one detail prompt for %s and commits once after an explicit choice", async (action, choice, kind) => {
    const child = makeTask({ id: 527, title: "Detail child", parentTaskId: 526 });
    const parent = makeTask({ id: 526, title: "Detail parent", status: "someday", children: [child] });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child]);
    mockedApi.getTask.mockResolvedValue(parent);
    mockedApi.completeTask.mockResolvedValue({ ...parent, status: "done" });
    mockedApi.cancelTask.mockResolvedValue({ ...parent, status: "cancelled" });

    renderWithProviders(<><ProjectsPage /><DetailHost /></>);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.click(screen.getByText(parent.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-main")!);
    await waitFor(() => expect(document.querySelector(".detail-meta-status-button")).toBeInTheDocument());
    const openDecision = () => {
      fireEvent.click(document.querySelector<HTMLButtonElement>(".detail-meta-status-button")!);
      fireEvent.click(screen.getByRole("button", { name: action }));
    };
    openDecision();
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    let prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await userEvent.click(within(prompt).getByRole("button", { name: "Abbrechen" }));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.cancelTask).not.toHaveBeenCalled();

    openDecision();
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await userEvent.click(within(prompt).getByRole("button", { name: new RegExp(choice) }));
    const mutation = kind === "complete" ? mockedApi.completeTask : mockedApi.cancelTask;
    await waitFor(() => expect(mutation).toHaveBeenCalledOnce());
    expect(mutation.mock.calls[0]?.[0]).toBe(parent.id);
    expect(mutation.mock.calls[0]).toContain(parent.revision);
  });

  it("retires a split-sheet decision when its workflow closes", async () => {
    const grandchild = makeTask({ id: 540, title: "Closing grandchild", parentTaskId: 539 });
    const child = makeTask({ id: 539, title: "Closing child", parentTaskId: 538, children: [grandchild] });
    const parent = makeTask({ id: 538, title: "Closing split parent", status: "someday", children: [child] });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child, grandchild]);
    mockedApi.getTask.mockResolvedValue(parent);
    renderWithProviders(<><ProjectsPage /><DetailHost /><TaskWorkflowHost /><WorkflowControls /></>);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.click(screen.getByText(parent.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-main")!);
    fireEvent.click(await within(await screen.findByRole("dialog", { name: "Details" }))
      .findByRole("button", { name: "Aufgabe aufteilen" }));
    const sheet = await screen.findByRole("dialog", { name: "Aufgabe aufteilen" });
    fireEvent.click(within(sheet).getByText(child.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    fireEvent.click(screen.getByText("Close workflow"));
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(0);
    fireEvent.click(await within(await screen.findByRole("dialog", { name: "Details" }))
      .findByRole("button", { name: "Aufgabe aufteilen" }));
    await screen.findByRole("dialog", { name: "Aufgabe aufteilen" });
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(0);
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("retires a split decision when the same child's descendants refresh", async () => {
    const grandchild = makeTask({ id: 543, title: "Old split grandchild", parentTaskId: 542 });
    const replacement = makeTask({ id: 544, title: "New split grandchild", parentTaskId: 542 });
    const child = makeTask({ id: 542, title: "Refreshed split child", parentTaskId: 541, children: [grandchild] });
    const parent = makeTask({ id: 541, title: "Refreshed split parent", status: "someday", children: [child] });
    let updated = false;
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child, grandchild]);
    mockedApi.getTask.mockImplementation(async () => updated
      ? { ...parent, children: [{ ...child, children: [replacement] }] }
      : parent);
    mockedApi.completeTask.mockResolvedValue({ ...child, status: "done" });
    renderWithProviders(<><ProjectsPage /><DetailHost /><TaskWorkflowHost />
      <RefreshTrigger onRefresh={() => { updated = true; }} /></>);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.click(screen.getByText(parent.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-main")!);
    fireEvent.click(await within(await screen.findByRole("dialog", { name: "Details" }))
      .findByRole("button", { name: "Aufgabe aufteilen" }));
    const sheet = await screen.findByRole("dialog", { name: "Aufgabe aufteilen" });
    fireEvent.click(within(sheet).getByText(child.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    fireEvent.click(screen.getByText("Refresh reads"));
    await within(sheet).findByText(replacement.title);
    await waitFor(() => expect(document.querySelectorAll("#child-policy-title")).toHaveLength(0));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByText(child.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await userEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
  });

  it.each([
    ["visible", false, "complete"],
    ["filtered", true, "cancel"],
  ] as const)("owns one split-sheet child decision when the child is %s in Later", async (_label, filtered, action) => {
    const grandchild = makeTask({ id: 534, title: "Split grandchild", parentTaskId: 533 });
    const child = makeTask({ id: 533, title: "Split child", parentTaskId: 532, children: [grandchild] });
    const parent = makeTask({ id: 532, title: "Findable split parent", status: "someday", children: [child] });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child, grandchild]);
    mockedApi.getTask.mockResolvedValue(parent);
    mockedApi.completeTask.mockResolvedValue({ ...child, status: "done" });
    mockedApi.cancelTask.mockResolvedValue({ ...child, status: "cancelled" });
    renderWithProviders(<><ProjectsPage /><DetailHost /><TaskWorkflowHost /></>);
    await screen.findByRole("heading", { name: "Später (1)" });
    if (filtered) fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: parent.title } });
    else await userEvent.click(screen.getByRole("heading", { name: "Später (1)" }));
    const row = screen.getByText(parent.title).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-main")!);
    const detail = await screen.findByRole("dialog", { name: "Details" });
    fireEvent.click(await within(detail).findByRole("button", { name: "Aufgabe aufteilen" }));
    const sheet = await screen.findByRole("dialog", { name: "Aufgabe aufteilen" });
    const childRow = within(sheet).getByText(child.title).closest("li")!;
    if (action === "complete") {
      fireEvent.click(childRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    } else {
      swipeTaskRow(childRow, 140);
      fireEvent.click(within(childRow).getByRole("button", { name: "Verworfen" }));
    }
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    const prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await userEvent.click(within(prompt).getByRole("button", {
      name: action === "complete" ? /Nur diese Aufgabe erledigen/ : /Nur diese Aufgabe verwerfen/,
    }));
    const mutation = action === "complete" ? mockedApi.completeTask : mockedApi.cancelTask;
    await waitFor(() => expect(mutation).toHaveBeenCalledOnce());
    expect(mutation.mock.calls[0]).toContain(child.revision);
  });

  it("keeps a detail child's decision when search hides that child from Later", async () => {
    const grandchild = makeTask({ id: 530, title: "Hidden grandchild", parentTaskId: 529 });
    const child = makeTask({ id: 529, title: "Hidden detail child", parentTaskId: 528, children: [grandchild] });
    const parent = makeTask({ id: 528, title: "Findable parent", status: "someday", children: [child] });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child, grandchild]);
    mockedApi.getTask.mockResolvedValue(parent);
    mockedApi.completeTask.mockResolvedValue({ ...child, status: "done" });

    renderWithProviders(<><ProjectsPage /><DetailHost /></>);
    await screen.findByRole("heading", { name: "Später (1)" });
    await userEvent.type(screen.getByRole("textbox", { name: "Suchen" }), parent.title);
    fireEvent.click(screen.getByText(parent.title).closest("li")!.querySelector<HTMLButtonElement>(".task-row-main")!);
    const childButton = await screen.findByRole("button", { name: child.title });
    fireEvent.click(childButton.closest("li")!.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    expect(document.querySelectorAll("#child-policy-title")).toHaveLength(1);
    const prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await userEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    expect(mockedApi.completeTask.mock.calls[0]?.[0]).toBe(child.id);
    expect(mockedApi.completeTask.mock.calls[0]).toContain(child.revision);
  });

  it("removes deferral metadata while an inline completion is acknowledged", async () => {
    const task = { ...makeTask({ id: 518, title: "Deferred completion", status: "someday", effectivelyDeferred: true }), inventoryParentId: null };
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.completeTask.mockResolvedValue({ ...task, status: "done" });

    const { container } = renderWithProviders(<ProjectsPage />);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    const row = container.querySelector<HTMLElement>('[data-workitem-id="518"]')!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(row.querySelector(".task-row-state-done")).toHaveTextContent("Erledigt"));
    expect(row.querySelector(".task-row-meta")).not.toHaveTextContent("Später");
    expect(row.querySelector(".task-row-meta")).not.toHaveTextContent("Durch Hierarchie zurückgestellt");
    expect(row.querySelector(".task-row-main")).toHaveAttribute("aria-label", task.title);
  });

  it.each(["before", "after"] as const)("keeps a completed task inert across a scope change %s the response until its read catches up", async (order) => {
    const task = { ...makeTask({ id: 519, title: "Completion across scopes", status: "someday" }), inventoryParentId: null };
    let commit!: (value: typeof task) => void;
    let releaseRead!: (value: typeof task[]) => void;
    let completed = false;
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(async () => completed
      ? new Promise(resolve => { releaseRead = resolve; })
      : [task]);
    mockedApi.completeTask.mockImplementation(() => new Promise(resolve => { commit = resolve; }));

    const { container } = renderWithProviders(<ProjectsPage />);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    const row = container.querySelector<HTMLElement>('[data-workitem-id="519"]')!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    if (order === "before") await userEvent.click(screen.getByRole("button", { name: "Projekte aller Personen anzeigen" }));
    completed = true;
    await act(async () => { commit({ ...task, status: "done", revision: task.revision + 1 }); });
    await waitFor(() => expect(row.querySelector(".task-row-state-done")).toHaveTextContent("Erledigt"));
    if (order === "after") await userEvent.click(screen.getByRole("button", { name: "Projekte aller Personen anzeigen" }));
    expect(row.querySelector(".task-row-state-done")).toHaveTextContent("Erledigt");
    expect(row.querySelector<HTMLButtonElement>(".task-row-checkbox")).toBeDisabled();
    await waitFor(() => expect(releaseRead).toBeDefined(), { timeout: 5000 });
    expect(row.querySelector<HTMLButtonElement>(".task-row-checkbox")).toBeDisabled();
    await act(async () => { releaseRead([{ ...task, status: "done", revision: task.revision + 1 }]); });
    await waitFor(() => expect(container.querySelector('[data-workitem-id="519"]')).not.toBeInTheDocument());
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
  }, 8000);

  it("does not restore a stale row when a pre-completion read returns after the write", async () => {
    const task = { ...makeTask({ id: 518, title: "Held pre-write read", status: "someday" }), inventoryParentId: null };
    let releaseOld!: (value: typeof task[]) => void;
    let releaseFresh!: (value: typeof task[]) => void;
    let holding = false;
    let heldReads = 0;
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(() => {
      if (!holding) return Promise.resolve([task]);
      heldReads += 1;
      return new Promise(resolve => {
        if (heldReads === 1) releaseOld = resolve;
        else releaseFresh = resolve;
      });
    });
    mockedApi.completeTask.mockResolvedValue({ ...task, status: "done", revision: task.revision + 1 });
    const { container } = renderWithProviders(<><ProjectsPage /><RefreshTrigger onRefresh={() => { holding = true; }} /></>);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    await waitFor(() => expect(releaseOld).toBeDefined());
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-workitem-id="518"] .task-row-checkbox')!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
    await act(async () => { releaseOld([task]); });
    await waitFor(() => expect(releaseFresh).toBeDefined());
    const checkbox = container.querySelector<HTMLButtonElement>('[data-workitem-id="518"] .task-row-checkbox');
    expect(checkbox === null || checkbox.disabled).toBe(true);
    if (checkbox) fireEvent.click(checkbox);
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
    await act(async () => { releaseFresh([{ ...task, status: "done", revision: task.revision + 1 }]); });
    await waitFor(() => expect(container.querySelector('[data-workitem-id="518"]')).not.toBeInTheDocument());
  });

  it("does not restore completion feedback after access is lost before the response", async () => {
    const task = makeTask({ id: 531, title: "Access lost completion", status: "someday" });
    let commit!: (value: typeof task) => void;
    let denied = false;
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(async () => {
      if (denied) throw new ApiError(403, "Task access revoked");
      return [task];
    });
    mockedApi.completeTask.mockImplementation(() => new Promise(resolve => { commit = resolve; }));
    const { container } = renderWithProviders(<><ProjectsPage /><RefreshTrigger onRefresh={() => { denied = true; }} /></>);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-workitem-id="531"] .task-row-checkbox')!);
    fireEvent.click(screen.getByRole("button", { name: "Refresh reads" }));
    await screen.findByRole("alert");
    await act(async () => { commit({ ...task, status: "done", revision: task.revision + 1 }); });
    expect(container.querySelector(".task-row-state-done")).not.toBeInTheDocument();
    expect(screen.queryByText(/Access lost completion.*erledigt/i)).not.toBeInTheDocument();
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
  });

  it("owns one child-policy prompt across grouped Later task outlines", async () => {
    const areaA = makeTag({ id: 507, name: "Area A", kind: "area" });
    const areaB = makeTag({ id: 508, name: "Area B", kind: "area" });
    const child = makeTask({ id: 510, title: "Open child", status: "actionable", parentTaskId: 509 });
    const parent = makeTask({
      id: 509,
      title: "Deferred parent",
      status: "someday",
      effectiveTags: [areaA],
      children: [child],
    });
    const other = makeTask({
      id: 511,
      title: "Other deferred task",
      status: "someday",
      effectiveTags: [areaB],
    });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child, other]);
    mockedApi.completeTask.mockResolvedValue(parent);

    renderWithProviders(<ProjectsPage />);
    await screen.findByRole("heading", { name: "Später (2)" });
    fireEvent.click(screen.getByRole("button", { name: /Gruppierung.*Keine/ }));
    fireEvent.click(within(screen.getByRole("group", { name: "Gruppieren nach" })).getByRole("button", { name: "Bereich" }));
    const parentRow = screen.getByText(parent.title).closest("li")!;
    fireEvent.click(parentRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);

    const prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    expect(screen.getAllByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toHaveLength(1);
    fireEvent.click(screen.getByRole("heading", { name: "Area A" }));
    expect(prompt).toBeInTheDocument();
    await userEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
  });

  it("locks the Later policy prompt during a write and shows a retryable failure", async () => {
    const child = makeTask({ id: 550, parentTaskId: 549 });
    const parent = makeTask({ id: 549, title: "Later policy parent", status: "someday", revision: 7, children: [child] });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([parent, child]);
    let reject!: (error: Error) => void;
    mockedApi.completeTask.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }))
      .mockResolvedValueOnce({ ...parent, status: "done" });
    renderWithProviders(<ProjectsPage />);
    const row = (await screen.findByText(parent.title)).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const prompt = await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    fireEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(1));
    for (const button of within(prompt).getAllByRole("button")) expect(button).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(prompt).toBeInTheDocument();
    await act(async () => reject(new Error("Later policy failed")));
    expect(await within(prompt).findByRole("alert")).toHaveTextContent("Later policy failed");
    fireEvent.click(within(prompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.completeTask).toHaveBeenNthCalledWith(2, parent.id, "leave_open", undefined, 7);
  });

  it("uses the authorized descendant tree for a parent matched without its child", async () => {
    const hiddenChild = makeTask({ id: 515, title: "Nonmatching open child", status: "actionable", parentTaskId: 514 });
    const matchingParent = makeTask({
      id: 514,
      title: "Matching deferred parent",
      status: "someday",
      children: [hiddenChild],
    });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([matchingParent, hiddenChild]);
    mockedApi.completeTask.mockResolvedValue(matchingParent);

    const { container } = renderWithProviders(<ProjectsPage />);
    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "matching deferred parent" } });
    await screen.findByRole("heading", { name: "Später (1)" });
    expect(screen.queryByText(hiddenChild.title)).not.toBeInTheDocument();
    const row = container.querySelector<HTMLElement>('[data-workitem-id="514"]')!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);

    const prompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    expect(screen.getAllByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).toHaveLength(1);
    await userEvent.click(within(prompt).getByRole("button", { name: /^Abbrechen$/ }));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();

    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const nextPrompt = screen.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await userEvent.click(within(nextPrompt).getByRole("button", { name: /Nur diese Aufgabe erledigen/ }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledOnce());
  });

  it("shows inherited deferral without changing active status and groups deferred task roots", async () => {
    const area = makeTag({ id: 82, name: "Later area", kind: "area" });
    const inheritedProject = makeProject({
      id: 82,
      title: "Inherited deferred project",
      status: "active",
      effectivelyDeferred: true,
      nextAction: makeTask({ id: 820, title: "Project next action" }),
    });
    const inheritedChild = makeTask({
      id: 831,
      title: "Inherited active child",
      parentTaskId: 830,
      status: "actionable",
      effectivelyDeferred: true,
    });
    const deferredRoot = makeTask({
      id: 830,
      title: "Deferred task root",
      status: "someday",
      effectivelyDeferred: true,
      effectiveTags: [area],
      children: [inheritedChild],
    });
    mockedApi.getProjects.mockResolvedValue([inheritedProject]);
    mockedApi.searchTasks.mockResolvedValue([deferredRoot, inheritedChild]);

    const { container } = renderWithProviders(<ProjectsPage />);
    const laterHeading = await screen.findByRole("heading", { name: "Später (2)" });
    fireEvent.click(screen.getByRole("button", { name: /Gruppierung.*Keine/ }));
    fireEvent.click(within(screen.getByRole("group", { name: "Gruppieren nach" })).getByRole("button", { name: "Bereich" }));
    await userEvent.click(laterHeading);

    const projectRow = rowFor(container, inheritedProject.title);
    expect(projectRow.querySelector(".story-row-status-badge")).toHaveTextContent("Aktiv");
    expect(within(projectRow).getByText("Durch Hierarchie zurückgestellt")).toBeInTheDocument();
    expect(projectRow).toHaveClass("story-row-accent-backlog");
    expect(within(projectRow).getByRole("button", { name: "Abschließen" })).toBeEnabled();

    expect(screen.getByRole("heading", { name: "Einzelaufgaben (1)" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: area.name })).toBeInTheDocument();
    const childRow = container.querySelector<HTMLElement>('[data-workitem-id="831"]');
    expect(childRow).toBeInTheDocument();
    expect(childRow?.querySelector(".task-row-main")).toHaveAttribute(
      "aria-label",
      "Inherited active child — Durch Hierarchie zurückgestellt",
    );
    expect(screen.getByRole("heading", { name: "Später (2)" })).toBeInTheDocument();
  });

  it("does not render nested task descendants hidden by search or owner scope", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    const matchingChild = makeTask({ id: 841, title: "Needle child", parentTaskId: 840 });
    const hiddenOwnerChild = makeTask({
      id: 842,
      parentTaskId: 840,
      title: "Needle other owner",
      status: "someday",
      effectiveOwnerId: 2,
    });
    const unmatchedChild = makeTask({
      id: 843,
      parentTaskId: 840,
      title: "Unmatched child",
      status: "someday",
    });
    const root = makeTask({
      id: 840,
      title: "Needle deferred root",
      status: "someday",
      children: [matchingChild, hiddenOwnerChild, unmatchedChild],
    });
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([
      root,
      matchingChild,
      hiddenOwnerChild,
      unmatchedChild,
    ]);

    const { container } = renderWithProviders(<ProjectsPage />);
    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "needle" } });
    await screen.findByRole("heading", { name: "Später (1)" });

    expect(screen.getByText("Needle child")).toBeVisible();
    expect(screen.queryByText("Needle other owner")).not.toBeInTheDocument();
    expect(screen.queryByText("Unmatched child")).not.toBeInTheDocument();
    expect(container.querySelectorAll('[data-workitem-id="840"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-workitem-id="841"]')).toHaveLength(1);
  });

  it("removes a reactivated standalone task from Later after the canonical read refresh", async () => {
    const deferred = makeTask({
      id: 93,
      title: "Reactivate this task",
      status: "someday",
      effectivelyDeferred: true,
    });
    const activated = { ...deferred, status: "actionable" as const, effectivelyDeferred: false };
    let taskReads = 0;
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockImplementation(async () => {
      taskReads += 1;
      return mockedApi.updateTask.mock.calls.length > 0 ? [activated] : [deferred];
    });
    mockedApi.updateTask.mockResolvedValue(activated);

    const { container } = renderWithProviders(<ProjectsPage />);
    await userEvent.click(await screen.findByRole("heading", { name: "Später (1)" }));
    const row = container.querySelector<HTMLElement>(
      '[data-workitem-id="93"]',
    )!;
    swipeTaskRow(row, 140);
    await userEvent.click(within(row).getByRole("button", { name: "Machbar" }));

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(
        deferred.id,
        { status: "actionable", expectedRevision: deferred.revision },
      ),
    );
    await waitFor(() => expect(taskReads).toBeGreaterThan(1));
    expect(screen.queryByRole("heading", { name: "Später (1)" })).not.toBeInTheDocument();
  });

  it("keeps project actions available when the supplemental task inventory read fails and retries it", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 94,
        title: "Available project despite task read failure",
        status: "active",
        ownerMemberId: 1,
        nextAction: makeTask({ id: 940, title: "Continue the project" }),
      }),
    ]);
    let taskReadUnavailable = true;
    mockedApi.searchTasks.mockImplementation(async () => {
      if (taskReadUnavailable) throw new Error("task inventory unavailable");
      return [];
    });

    const { container } = renderWithProviders(<ProjectsPage />);
    const projectTitle = "Available project despite task read failure";
    await screen.findByText(projectTitle);
    const row = rowFor(container, projectTitle);
    expect(within(row).getByRole("button", { name: "Abschließen" })).toBeEnabled();

    const readError = screen.getByRole("alert");
    expect(readError).toHaveTextContent("task inventory unavailable");
    taskReadUnavailable = false;
    const readsBeforeRetry = mockedApi.searchTasks.mock.calls.length;
    await userEvent.click(within(readError).getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(mockedApi.searchTasks.mock.calls.length).toBeGreaterThan(readsBeforeRetry));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText(projectTitle)).toBeVisible();
  });

  it("renders active/stuck, counted waiting, visible backlog, and terminal sections", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 1, title: "Backlog", status: "backlog", ownerMemberId: null }),
      makeProject({
        id: 2,
        title: "Wartet gesund B",
        status: "active",
        ownerMemberId: 1,
        position: 2,
        nextAction: null,
        stuckReason: null,
        waitingOn: ["Rückruf vom Vermieter"],
      }),
      makeProject({ id: 3, title: "Archiv", status: "archived", ownerMemberId: 1 }),
      makeProject({
        id: 4,
        title: "Machbar",
        status: "active",
        ownerMemberId: 1,
        nextAction: makeTask({ id: 40, title: "Jetzt tun" }),
        stuckReason: null,
      }),
      makeProject({
        id: 5,
        title: "Festgefahren",
        status: "active",
        ownerMemberId: 1,
        stuckReason: "no_next_action",
        nextAction: null,
      }),
      makeProject({
        id: 6,
        title: "Wartet gesund A",
        status: "active",
        ownerMemberId: 1,
        position: 1,
        nextAction: null,
        stuckReason: null,
        waitingOn: ["Angebot der Schreinerei"],
      }),
      makeProject({
        id: 7,
        title: "Späterer nächster Schritt",
        status: "active",
        ownerMemberId: 1,
        position: 3,
        nextAction: null,
        deferredNextAction: makeTask({
          id: 70,
          title: "Morgen beginnen",
          notBeforeDate: "2099-01-02",
        }),
        stuckReason: null,
      }),
      makeProject({
        id: 8,
        title: "Erst nächste Woche",
        status: "active",
        ownerMemberId: 1,
        position: 4,
        nextAction: makeTask({
          id: 80,
          title: "Nächste Woche beginnen",
          scheduledDate: "2099-01-02",
        }),
        stuckReason: null,
      }),
    ]);

    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Machbar");

    expect(
      [...container.querySelectorAll<HTMLElement>("[data-project-section]")]
        .map((section) => section.dataset.projectSection),
    ).toEqual(["active", "quiet", "later", "terminal"]);
    expect(screen.getByRole("region", { name: "Aktiv & festgefahren" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Wartet / geplant (4)" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Später (1)" })).toBeInTheDocument();
    expect(rowFor(container, "Machbar").closest("[data-project-section]")).toHaveAttribute(
      "data-project-section",
      "active",
    );
    expect(rowFor(container, "Festgefahren").closest("[data-project-section]")).toHaveAttribute(
      "data-project-section",
      "active",
    );
    expect(
      rowFor(container, "Späterer nächster Schritt").closest("[data-project-section]"),
    ).toHaveAttribute("data-project-section", "quiet");
    expect(
      rowFor(container, "Späterer nächster Schritt").closest('[data-project-section="active"]'),
    ).toBeNull();
    expect(rowFor(container, "Erst nächste Woche").closest("[data-project-section]")).toHaveAttribute(
      "data-project-section",
      "quiet",
    );
    expect(rowFor(container, "Wartet gesund A").closest("[data-project-section]")).toHaveAttribute(
      "data-project-section",
    "quiet",
    );
    expect(
      within(rowFor(container, "Wartet gesund A")).getByText(
        "Wartet auf: Angebot der Schreinerei",
      ),
    ).toBeInTheDocument();
  });

  it("groups by tag separately inside active, quiet, later, and terminal sections", async () => {
    const phone = makeTag({ id: 91, name: "Telefon", kind: "area" });
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 1,
        title: "Aktiver Anruf",
        status: "active",
        ownerMemberId: 1,
        effectiveTags: [phone],
        nextAction: makeTask({ id: 10, title: "Anrufen" }),
      }),
      makeProject({
        id: 2,
        title: "Wartet auf Rückruf",
        status: "active",
        ownerMemberId: 1,
        effectiveTags: [phone],
        nextAction: null,
        stuckReason: null,
      }),
      makeProject({
        id: 3,
        title: "Später anrufen",
        status: "backlog",
        ownerMemberId: null,
        effectiveTags: [phone],
      }),
      makeProject({
        id: 4,
        title: "Anruf abgeschlossen",
        status: "completed",
        ownerMemberId: 1,
        effectiveTags: [phone],
      }),
    ]);

    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktiver Anruf");
    fireEvent.click(screen.getByRole("button", { name: /Gruppierung.*Keine/ }));
    fireEvent.click(within(screen.getByRole("group", { name: "Gruppieren nach" }))
      .getByRole("button", { name: "Bereich" }));

    expect(screen.getAllByRole("heading", { name: "Telefon" })).toHaveLength(4);
    for (const sectionName of ["active", "quiet", "later", "terminal"]) {
      const section = container.querySelector<HTMLElement>(
        `[data-project-section="${sectionName}"]`,
      );
      expect(section).not.toBeNull();
      expect(within(section!).getByRole("heading", { name: "Telefon" })).toBeInTheDocument();
    }
  });

  it("filters before partitioning and updates the quiet count from search results", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 1,
        title: "Aktives Dach",
        status: "active",
        ownerMemberId: 1,
        nextAction: makeTask({ id: 10, title: "Dach prüfen" }),
      }),
      makeProject({
        id: 2,
        title: "Wartet auf Angebot",
        status: "active",
        ownerMemberId: 1,
        nextAction: null,
        stuckReason: null,
        waitingUntil: "2099-01-01",
        activationReadiness: {
          ready: true,
          hasDriver: true,
          hasViableProgressPath: false,
          hasHealthyFutureWaiting: true,
        },
      }),
      makeProject({
        id: 3,
        title: "Wartet auf Freigabe",
        status: "active",
        ownerMemberId: 1,
        nextAction: null,
        stuckReason: null,
        waitingUntil: "2099-01-01",
        activationReadiness: {
          ready: true,
          hasDriver: true,
          hasViableProgressPath: false,
          hasHealthyFutureWaiting: true,
        },
      }),
    ]);

    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByRole("heading", { name: "Wartet / geplant (2)" });
    expect(container.querySelector('[data-project-section="quiet"]')).not.toHaveAttribute("open");

    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "Freigabe" } });

    expect(await screen.findByRole("heading", { name: "Wartet / geplant (1)" })).toBeInTheDocument();
    expect(container.querySelector('[data-project-section="quiet"]')).toHaveAttribute("open");
    expect(screen.getByText("Wartet auf Freigabe")).toBeInTheDocument();
    expect(screen.queryByText("Wartet auf Angebot")).not.toBeInTheDocument();
    expect(container.querySelector('[data-project-section="active"]')).toBeNull();

    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "Dach" } });

    await waitFor(() => {
      expect(screen.getByText("Aktives Dach")).toBeInTheDocument();
      expect(container.querySelector('[data-project-section="quiet"]')).toBeNull();
    });
  });
});

describe("ProjectsPage – completed/archived stories fold into one counted section", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.searchTasks.mockResolvedValue([]);
    window.localStorage.clear();
    window.localStorage.setItem("machbar:identity-member-id", "1");
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" })]);
  });

  it("keeps active stories primary, shows backlog separately, and folds terminal stories", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 1,
        title: "Aktive Geschichte",
        status: "active",
        ownerMemberId: 1,
        nextAction: makeTask({ id: 10, title: "Nächster Schritt" }),
      }),
      makeProject({ id: 2, title: "Backlog-Geschichte", status: "backlog", ownerMemberId: null }),
      makeProject({ id: 3, title: "Fertige Geschichte", status: "completed", ownerMemberId: 1 }),
      makeProject({ id: 4, title: "Archivierte Geschichte", status: "archived", ownerMemberId: 1 }),
    ]);
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");

    // Active rows are not nested inside the terminal <details> fold.
    expect(rowFor(container, "Aktive Geschichte").closest("details")).toBeNull();
    const backlogDetails = rowFor(container, "Backlog-Geschichte").closest("details");
    expect(backlogDetails).toHaveAttribute("data-project-section", "later");
    expect(backlogDetails).not.toHaveAttribute("open");

    const summary = screen.getByText("Abgeschlossen & archiviert (2)");
    const details = summary.closest("details");
    expect(details).not.toBeNull();
    expect(summary.closest("summary")).toHaveClass("disclosure-summary");
    // Folded by default — no search is active.
    expect(details).not.toHaveAttribute("open");
    expect(rowFor(container, "Fertige Geschichte").closest("details")).toBe(details);
    expect(rowFor(container, "Archivierte Geschichte").closest("details")).toBe(details);
  });

  it("shows only the folded section, with no empty primary list, when every matching story is terminal", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 3, title: "Fertige Geschichte", status: "completed", ownerMemberId: 1 }),
      makeProject({ id: 4, title: "Archivierte Geschichte", status: "archived", ownerMemberId: 1 }),
    ]);
    const { container } = renderWithProviders(<ProjectsPage />);

    await screen.findByText("Abgeschlossen & archiviert (2)");
    const lists = container.querySelectorAll(".story-row-list");
    expect(lists).toHaveLength(1);
    expect(lists[0]?.closest("details")).not.toBeNull();
  });

  it("auto-opens the folded section when a non-empty search matches a terminal story", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 1,
        title: "Aktive Geschichte",
        status: "active",
        ownerMemberId: 1,
        nextAction: makeTask({ id: 10, title: "Nächster Schritt" }),
      }),
      makeProject({ id: 3, title: "Küche gestrichen", status: "completed", ownerMemberId: 1 }),
    ]);
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");

    fireEvent.change(screen.getByLabelText("Suchen"), { target: { value: "gestrichen" } });

    const match = await screen.findByText("Küche gestrichen");
    expect(match.closest("details")).toHaveAttribute("open");
  });

  it("folds the section shut again once a revealing search is cleared", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 1,
        title: "Aktive Geschichte",
        status: "active",
        ownerMemberId: 1,
        nextAction: makeTask({ id: 10, title: "Nächster Schritt" }),
      }),
      makeProject({ id: 3, title: "Küche gestrichen", status: "completed", ownerMemberId: 1 }),
    ]);
    renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");

    const searchInput = screen.getByLabelText("Suchen");
    fireEvent.change(searchInput, { target: { value: "gestrichen" } });
    const match = await screen.findByText("Küche gestrichen");
    expect(match.closest("details")).toHaveAttribute("open");

    fireEvent.change(searchInput, { target: { value: "" } });

    await waitFor(() => {
      const summary = screen.getByText("Abgeschlossen & archiviert (1)");
      expect(summary.closest("details")).not.toHaveAttribute("open");
    });
  });

  it("moves a completed project to the terminal section when confirmed by the server", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 1,
        title: "Aktive Geschichte",
        status: "active",
        ownerMemberId: 1,
        nextAction: makeTask({ id: 10, title: "Nächster Schritt" }),
      }),
    ]);
    mockedApi.completeProject.mockResolvedValue(
      makeProject({ id: 1, title: "Aktive Geschichte", status: "completed", ownerMemberId: 1 }),
    );
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Aktive Geschichte");
    expect(rowFor(container, "Aktive Geschichte").closest("details")).toBeNull();

    mockedApi.getProjects.mockResolvedValue([makeProject({
      id: 1, title: "Aktive Geschichte", status: "completed", ownerMemberId: 1, revision: 2,
    })]);
    swipeRow(rowFor(container, "Aktive Geschichte"), 100);
    const lifecycle = within(rowFor(container, "Aktive Geschichte")).getByRole("group", { name: "Status" });
    fireEvent.click(within(lifecycle).getByRole("button", { name: "Abschließen" }));
    await act(async () => {
      await flushMicrotasks();
    });

    expect(mockedApi.completeProject).toHaveBeenCalledWith(1, {
      expectedRevision: 1,
    });
    await screen.findByText("Abgeschlossen & archiviert (1)");
    expect(rowFor(container, "Aktive Geschichte").closest("details")).not.toHaveAttribute("open");
  });

  it("keeps a reopened story in its original terminal section during retention", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({
        id: 1,
        title: "Wieder zu prüfende Geschichte",
        status: "completed",
        ownerMemberId: 1,
        nextAction: null,
        stuckReason: null,
        waitingUntil: "2099-01-01",
        activationReadiness: {
          ready: true,
          hasDriver: true,
          hasViableProgressPath: false,
          hasHealthyFutureWaiting: true,
        },
      }),
    ]);
    mockedApi.reopenProject.mockResolvedValue(
      makeProject({
        id: 1,
        title: "Wieder zu prüfende Geschichte",
        status: "active",
        ownerMemberId: 1,
        nextAction: null,
        stuckReason: null,
        waitingUntil: "2099-01-01",
        activationReadiness: {
          ready: true,
          hasDriver: true,
          hasViableProgressPath: false,
          hasHealthyFutureWaiting: true,
        },
      }),
    );
    const { container } = renderWithProviders(<ProjectsPage />);
    await screen.findByText("Abgeschlossen & archiviert (1)");

    swipeRow(rowFor(container, "Wieder zu prüfende Geschichte"), 100);
    const lifecycle = within(rowFor(container, "Wieder zu prüfende Geschichte")).getByRole("group", { name: "Status" });
    fireEvent.click(within(lifecycle).getByRole("button", { name: "Wieder öffnen" }));
    await act(async () => {
      await flushMicrotasks();
    });

    expect(mockedApi.reopenProject).toHaveBeenCalledWith(1, {
      expectedRevision: 1,
    });
    expect(screen.queryByRole("heading", { name: "Wartet / geplant (1)" })).not.toBeInTheDocument();
    expect(screen.getByText("Abgeschlossen & archiviert (1)")).toBeInTheDocument();
    expect(
      rowFor(container, "Wieder zu prüfende Geschichte").closest("[data-project-section]"),
    ).toHaveAttribute("data-project-section", "terminal");
  });
});
