import { useTaskActions } from "../lib/useTaskActions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "../test/testUtils";
import { TodayPage } from "./TodayPage";
import { IdentitySelector } from "../components/IdentitySelector";
import { api, browserCalendarDate, type ResponsibilityHandoff } from "../lib/api";
import { makeMember, makeProject, makeTag, makeTask } from "../test/fixtures";
import {
  calendarDateForInstant,
  newDateOnlyRevisitAt,
  type Agenda,
  type Task,
} from "@machbar/shared";
import { addIsoCalendarDays } from "../lib/naturalDate";
import { TIMED_ELIGIBILITY_REFRESH_MS, useRefresh } from "../lib/refresh";

vi.mock("../lib/api", () => ({
  browserCalendarDate: vi.fn(() => {
    const now = new Date();
    return [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
    ].join("-");
  }),
  api: {
    getMembers: vi.fn(),
    getAuthStatus: vi.fn(),
    getAgenda: vi.fn(),
    searchTasks: vi.fn(),
    getResponsibilityHandoffs: vi.fn(),
    resolveResponsibilityHandoff: vi.fn(),
    getActivityDigest: vi.fn(),
    getContributionSummary: vi.fn(),
    getHomeAssistantStatus: vi.fn(),
    completeTask: vi.fn(),
    updateTask: vi.fn(),
    cancelTask: vi.fn(),
    reopenTask: vi.fn(),
    moveTask: vi.fn(),
    createTask: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);

function makeEmptyAgenda(): Agenda {
  return {
    projects: [],
    missedPlans: [],
    planned: [],
    overdue: [],
    dueToday: [],
    dueSoon: [],
    shared: [],
    unscheduled: [],
    revisit: [],
    completedToday: [],
    interventions: { running: [], review: [] },
  };
}

describe("TodayPage", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.clearAllMocks();
    mockedApi.searchTasks.mockImplementation(async () => {
      const agenda = await mockedApi.getAgenda.mock.results.at(-1)!.value as Agenda;
      const compact = (tasks: Task[], parentTaskId: number | null = null): Task[] =>
        tasks.flatMap(task => [{ ...task, parentTaskId, children: [] }, ...compact(task.children, task.id)]);
      return compact([
        ...agenda.missedPlans, ...agenda.planned, ...agenda.overdue, ...agenda.dueToday, ...agenda.dueSoon,
        ...agenda.shared, ...agenda.unscheduled, ...agenda.revisit, ...agenda.completedToday,
      ]);
    });
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1 })]);
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: false, authenticated: false, member: null });
    mockedApi.getResponsibilityHandoffs.mockResolvedValue([]);
    mockedApi.getContributionSummary.mockResolvedValue({
      windowStartedAt: "2026-08-21T10:00:00.000Z",
      windowEndedAt: "2026-08-28T10:00:00.000Z",
      sharedTotal: 0,
      sharedOnlyTotal: 0,
      sharedCategories: { completion: 0, planning: 0 },
      members: [],
      pulse: Array.from({ length: 7 }, (_, index) => ({
        startedAt: new Date(Date.UTC(2026, 7, 21 + index, 10)).toISOString(),
        endedAt: new Date(Date.UTC(2026, 7, 22 + index, 10)).toISOString(),
        level: "none" as const,
      })),
    });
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
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["complete", "cancel"] as const)("keeps %s failure on its Today row when another decision opens", async action => {
    const first = makeTask({ id: 9601, title: "Independent Today task" });
    const second = makeTask({ id: 9602, title: "Today decision", children: [
      makeTask({ id: 9603, parentTaskId: 9602 }),
    ] });
    mockedApi.getAgenda.mockResolvedValue({ ...makeEmptyAgenda(), planned: [first, second] });
    let reject!: (error: Error) => void;
    mockedApi[action === "complete" ? "completeTask" : "cancelTask"]
      .mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    renderWithProviders(<TodayPage />);
    const row = (await screen.findByText(first.title)).closest("li")!;
    if (action === "complete") {
      fireEvent.click(within(row).getByRole("button", { name: "Erledigt" }));
    } else {
      const content = row.querySelector(".task-row-content")!;
      fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
      fireEvent.pointerMove(content, { clientX: 140, pointerId: 1 });
      fireEvent.pointerUp(content, { clientX: 140, pointerId: 1 });
      fireEvent.click(within(row).getByRole("button", { name: "Verworfen" }));
    }
    const otherRow = screen.getByText(second.title).closest("li")!;
    fireEvent.click(otherRow.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const dialog = await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    await act(async () => reject(new Error("Independent Today failure")));
    expect(within(row).getByText("Independent Today failure")).toBeVisible();
    expect(within(dialog).getByText(second.title)).toBeVisible();
    expect(within(dialog).queryByText("Independent Today failure")).not.toBeInTheDocument();
  });

  it("labels parked and privacy-uncertain deadline tasks without hiding their detail path", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      dueToday: [
        makeTask({ id: 21, title: "Parked deadline", status: "someday", effectivelyDeferred: true }),
        makeTask({ id: 22, title: "Private lineage", status: "actionable", effectivelyDeferred: null }),
      ],
    });
    renderWithProviders(<TodayPage />);
    expect(await screen.findByRole("button", { name: "Parked deadline — Später" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Private lineage — Verfügbarkeit unklar" })).toBeVisible();
  });

  it.each([["de", "Suchen"], ["en", "Search"]] as const)(
    "offers keyboard-accessible inventory search in %s without changing agenda scope",
    async (locale, label) => {
      renderWithProviders(<TodayPage />, { locale });
      const search = await screen.findByRole("link", { name: label });
      expect(search).toHaveAttribute("href", "/more/all");
      expect(search).toHaveAttribute("title", label);
      expect(search.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
      const header = search.closest(".page-header")!;
      expect(header.querySelector(".page-header-actions")?.lastElementChild).toBe(search);
      expect(header.querySelector('a[href="/more/week"]')).toBeInTheDocument();
      expect(header.querySelector(".today-scope-toggle")).toBeInTheDocument();
      const user = userEvent.setup();
      for (let attempt = 0; attempt < 10 && document.activeElement !== search; attempt++) {
        await user.tab();
      }
      expect(search).toHaveFocus();
      expect(window.sessionStorage.getItem("machbar:today-scope")).toBeNull();
    },
  );

  it("settles all four queries after slow responses and sustained external invalidations", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    const pulse = await mockedApi.getContributionSummary();
    const status = await mockedApi.getHomeAssistantStatus();
    vi.clearAllMocks();
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => { resolve = done; });
      return { promise, resolve };
    }
    const agenda = deferred<Awaited<ReturnType<typeof api.getAgenda>>>();
    const digest = deferred<Awaited<ReturnType<typeof api.getActivityDigest>>>();
    const contribution = deferred<typeof pulse>();
    const integration = deferred<typeof status>();
    mockedApi.getAgenda.mockReturnValue(agenda.promise);
    mockedApi.getActivityDigest.mockReturnValue(digest.promise);
    mockedApi.getContributionSummary.mockReturnValue(contribution.promise);
    mockedApi.getHomeAssistantStatus.mockReturnValue(integration.promise);
    const rendered = renderWithProviders(<TodayPage />);
    await waitFor(() => expect(mockedApi.getActivityDigest).toHaveBeenCalledOnce());
    expect(screen.getByText("Lädt …")).toBeInTheDocument();
    const agendaCalls = mockedApi.getAgenda.mock.calls.length;
    vi.useFakeTimers();
    for (let index = 0; index < 13; index++) {
      act(() => {
        vi.advanceTimersByTime(200);
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    act(() => vi.advanceTimersByTime(1000));
    expect(mockedApi.getAgenda).toHaveBeenCalledTimes(agendaCalls);
    for (const query of [mockedApi.getActivityDigest, mockedApi.getContributionSummary, mockedApi.getHomeAssistantStatus]) {
      expect(query).toHaveBeenCalledOnce();
    }
    await act(async () => {
      agenda.resolve(makeEmptyAgenda());
      digest.resolve({ acknowledgedThroughEventId: 0, throughEventId: 1,
        totalEntryCount: 1, hiddenEntryCount: 0, entries: [{
          key: "completed", category: "progress", priority: 3, kind: "task_completed",
          params: { title: "Settled task" }, actor: null, project: null,
          primary: { type: "task", id: 1, title: "Settled task" }, related: [],
          eventIds: [1], latestEventAt: "2026-10-13T10:00:00.000Z",
        }] });
      contribution.resolve({ ...pulse, pulse: pulse.pulse.map((bucket) => ({ ...bucket, level: "high" as const })) });
      integration.resolve({ ...status, intakeReady: true });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText(/Settled task/)).toBeInTheDocument();
    expect(rendered.container.querySelectorAll(".contribution-pulse-high")).toHaveLength(7);
    expect(screen.getByRole("link", { name: /Aufräumrunde/ })).toBeInTheDocument();
    expect(screen.queryByText("Lädt …")).not.toBeInTheDocument();
    expect(mockedApi.getAgenda).toHaveBeenCalledTimes(agendaCalls + 1);
    for (const query of [mockedApi.getActivityDigest, mockedApi.getContributionSummary, mockedApi.getHomeAssistantStatus]) {
      expect(query).toHaveBeenCalledTimes(2);
    }
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(mockedApi.getAgenda).toHaveBeenCalledTimes(agendaCalls + 1);
    for (const query of [mockedApi.getActivityDigest, mockedApi.getContributionSummary, mockedApi.getHomeAssistantStatus]) {
      expect(query).toHaveBeenCalledTimes(2);
    }
    rendered.unmount();
  });

  it("shows a number-free seven-day shared contribution pulse below the header", async () => {
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    const { container } = renderWithProviders(<TodayPage />);

    const pulse = await screen.findByRole("link", {
      name: /Gemeinsame Beiträge der letzten sieben Tage\. Zur ausführlichen Ansicht\./,
    });

    expect(pulse).toHaveAttribute("href", "/more");
    expect(pulse).toHaveTextContent("Gemeinsam · 7 Tage");
    expect(pulse.querySelectorAll(".contribution-pulse-segment")).toHaveLength(
      7,
    );
    expect(pulse.querySelectorAll(".contribution-pulse-none")).toHaveLength(7);
    expect(pulse).not.toHaveTextContent(/\d+ Punkte/);

    const header = container.querySelector(".page-header")!;
    expect(
      header.compareDocumentPosition(pulse) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("does not show the empty state when Today contains intervention focus", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      interventions: {
        running: [{
          goalId: 1, goalTitle: "Sleep better", goalArea: "personal", interventionId: 2,
          revision: 1, type: "frequency_habit", commitment: "Read before bed",
          startDate: "2026-10-01", revisitDate: "2026-10-31", periodDay: 3,
          periodLength: 30, derivedState: "running", withinReviewWindow: false, backing: null,
        }],
        review: [],
      },
    });
    renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Sleep better")).toBeInTheDocument();
    expect(screen.queryByText("Für heute ist nichts geplant.")).not.toBeInTheDocument();
  });

  it("offers the Aufräumrunde shortcut only when the Home Assistant AI Task is ready", async () => {
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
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
    const { container } = renderWithProviders(<TodayPage />);
    const shortcut = await screen.findByRole("link", {
      name: "Aufräumrunde starten",
    });
    expect(shortcut).toHaveAttribute("href", "/more/cleanup-round");
    expect(shortcut).toHaveClass("cleanup-round-shortcut");
    expect(container.querySelector(".cleanup-round-card")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Runde starten" }),
    ).not.toBeInTheDocument();
  });

  it("hides the Aufräumrunde shortcut when the Home Assistant AI Task is unavailable", async () => {
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    renderWithProviders(<TodayPage />);
    await screen.findByRole("link", {
      name: /Gemeinsame Beiträge der letzten sieben Tage/,
    });
    expect(
      screen.queryByRole("link", { name: "Aufräumrunde starten" }),
    ).not.toBeInTheDocument();
  });

  it("orders deadlines, planned work, revisits, and folded low-priority sections", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      overdue: [makeTask({ id: 501, title: "Overdue task" })],
      dueToday: [makeTask({ id: 502, title: "Due today task" })],
      missedPlans: [makeTask({ id: 508, title: "Missed task", projectTitle: "House project", scheduledDate: "2020-01-02", priority: null })],
      planned: [makeTask({ id: 503, title: "Planned task" })],
      revisit: [makeTask({ id: 504, title: "Revisit task" })],
      dueSoon: [makeTask({ id: 505, title: "Due soon task" })],
      shared: [makeTask({ id: 506, title: "Additional task" })],
      completedToday: [
        makeTask({ id: 507, title: "Completed task", status: "done" }),
      ],
    });
    const { container } = renderWithProviders(<TodayPage />);
    await screen.findByText("Overdue task");

    const orderedLabels = [
      screen.getByText("Überfällig"),
      screen.getByText("Heute fällig"),
      screen.getByText("Verpasste Planung"),
      screen.getByText("Für heute geplant"),
      screen.getByText("Wiedervorlage"),
      screen.getByText("Bald fällig"),
      screen.getByText(/Weitere machbare Aufgaben/),
      screen.getByText(/Heute erledigt/),
    ];
    const missedRow = screen.getByRole("button", { name: "Missed task — House project — Verpasste Planung — Geplant für: 02.01.2020" }).closest("[data-workitem-id]")!;
    expect(missedRow).toHaveTextContent("House project");
    expect(missedRow).toHaveTextContent(/Geplant für:.*02\.01\.2020/);
    expect(missedRow).not.toHaveTextContent("Dringend");
    expect(
      orderedLabels.every(
        (label, index) =>
          index === orderedLabels.length - 1 ||
          Boolean(
            label.compareDocumentPosition(orderedLabels[index + 1]!) &
            Node.DOCUMENT_POSITION_FOLLOWING,
          ),
      ),
    ).toBe(true);
    expect(container.querySelector("details.section[open]")).toBeNull();
  });

  it("switches between my and the household agenda from the compact header toggle", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    mockedApi.getMembers.mockResolvedValue([
      makeMember({ id: 1, name: "Mira" }),
      makeMember({ id: 2, name: "Jonas" }),
    ]);
    mockedApi.getAgenda.mockImplementation(async (_memberId, scope) =>
      scope === "all"
        ? {
            ...makeEmptyAgenda(),
            dueToday: [
              makeTask({
                id: 20,
                title: "Jonas' Aufgabe",
                effectiveOwnerId: 2,
                effectiveOwnerSource: "task",
              }),
            ],
          }
        : {
            ...makeEmptyAgenda(),
            dueToday: [makeTask({ id: 10, title: "Meine Aufgabe" })],
          },
    );
    const { container } = renderWithProviders(<TodayPage />);

    const header = container.querySelector<HTMLElement>(".page-header")!;
    const toggle = within(header).getByRole("button", {
      name: "Aufgaben aller Personen anzeigen",
    });
    expect(toggle).toHaveClass("page-header-button", "today-scope-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(await screen.findByText("Meine Aufgabe")).toBeInTheDocument();

    await userEvent.click(toggle);

    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenLastCalledWith(1, "all", expect.any(String)),
    );
    expect(await screen.findByText("Jonas' Aufgabe")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).toHaveClass("today-scope-toggle");
    expect(toggle).toHaveAccessibleName("Nur eigene Arbeitsaufgaben anzeigen");

    await userEvent.click(toggle);
    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenLastCalledWith(1, "work", expect.any(String)),
    );
    expect(toggle).toHaveAccessibleName("Nur eigene Aufgaben anzeigen");

    await userEvent.click(toggle);
    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenLastCalledWith(1, "mine", expect.any(String)),
    );
  });

  it("keeps a completed checkbox in place briefly, then regroups it from server data", async () => {
    vi.mocked(browserCalendarDate).mockReturnValueOnce("2026-08-25");
    const task = makeTask({ id: 9001, title: "Bleibt kurz in Today", status: "actionable", priority: 1, dueDate: "2026-08-24" });
    const done = makeTask({ ...task, status: "done", revision: 2 });
    let completed = false;
    mockedApi.getAgenda.mockImplementation(async () => ({
      ...makeEmptyAgenda(), planned: completed ? [] : [task], completedToday: completed ? [done] : [],
    }));
    mockedApi.completeTask.mockImplementation(async () => { completed = true; return done; });
    renderWithProviders(<TodayPage />);
    const row = (await screen.findByText(task.title)).closest("li")!;
    expect(row).toHaveClass("task-row-attention-important-urgent");
    const sourceSection = row.closest(".section")!;
    fireEvent.click(within(row).getByRole("button", { name: "Erledigt" }));
    await waitFor(() => expect(row.querySelector(".task-row-title")).toHaveClass("done"));
    expect(row).toHaveClass("task-row-surface-done");
    expect(row.className).not.toContain("task-row-attention-");
    expect(within(row).getByRole("button", { name: task.title })).toBeVisible();
    expect(screen.queryByText("Heute erledigt (1)")).not.toBeInTheDocument();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 3_100)); });
    await screen.findByText("Heute erledigt (1)");
    expect(mockedApi.getAgenda.mock.calls.length).toBeGreaterThan(1);
    fireEvent.click(screen.getByText("Heute erledigt (1)"));
    expect(screen.getAllByText(task.title)).toHaveLength(1);
    expect(screen.getByText(task.title).closest(".section")).not.toBe(sourceSection);
    expect(sourceSection).not.toBeInTheDocument();
  });

  it("retires a Today policy when only a filtered descendant changes in the authorized inventory", async () => {
    const parent = makeTask({ id: 9351, title: "Pruned parent" });
    const child = makeTask({ id: 9352, parentTaskId: parent.id, title: "Filtered child" });
    mockedApi.getAgenda.mockResolvedValue({ ...makeEmptyAgenda(), planned: [parent] });
    mockedApi.searchTasks.mockResolvedValue([parent, child]);
    let refresh!: () => Promise<void>;
    function Control() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<><TodayPage /><Control /></>);
    const row = (await screen.findByText(parent.title)).closest("li")!;
    expect(screen.queryByText(child.title)).not.toBeInTheDocument();
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const prompt = await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    mockedApi.searchTasks.mockResolvedValue([parent, child, makeTask({ id: 9353, parentTaskId: parent.id })]);
    await act(async () => { await refresh(); });
    await waitFor(() => expect(prompt).not.toBeInTheDocument());
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("shows an initially successful agenda without command authority until inventory retry succeeds", async () => {
    const task = makeTask({ id: 9371, title: "Readable without inventory" });
    mockedApi.getAgenda.mockResolvedValue({ ...makeEmptyAgenda(), planned: [task] });
    mockedApi.searchTasks.mockRejectedValueOnce(new Error("Offline")).mockResolvedValue([task]);
    renderWithProviders(<TodayPage />);

    const row = (await screen.findByText(task.title)).closest("li")!;
    expect(await screen.findByText("Bitte aktualisiere die Ansicht, bevor du diese Aufgabe abschließt.")).toBeVisible();
    expect(row.closest("fieldset")).toBeDisabled();
    expect(within(row).getByRole("button", { name: /Readable without inventory/ })).toBeDisabled();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(row.closest("fieldset")).not.toBeDisabled());
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalled());
  });

  it("retires an open decision and replaces stale inventory when refresh fails", async () => {
    const parent = makeTask({ id: 9372, title: "Readable parent" });
    const child = makeTask({ id: 9373, parentTaskId: parent.id });
    const updated = { ...parent, title: "Fresh agenda despite inventory failure", revision: 2 };
    mockedApi.getAgenda.mockResolvedValue({ ...makeEmptyAgenda(), planned: [parent] });
    mockedApi.searchTasks.mockResolvedValue([parent, child]);
    let refresh!: () => Promise<void>;
    function Control() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<><TodayPage /><Control /></>);
    const row = (await screen.findByText(parent.title)).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);
    const prompt = await screen.findByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    mockedApi.getAgenda.mockResolvedValue({ ...makeEmptyAgenda(), planned: [updated] });
    mockedApi.searchTasks.mockRejectedValue(new Error("Offline"));
    await act(async () => { await refresh(); });
    expect(screen.getByText(updated.title)).toBeVisible();
    expect(prompt).not.toBeInTheDocument();
    expect(row.closest("fieldset")).toBeDisabled();
    mockedApi.searchTasks.mockResolvedValue([parent, child]);
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(mockedApi.searchTasks.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(row.closest("fieldset")).toBeDisabled();
    mockedApi.searchTasks.mockResolvedValue([updated, child]);
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(row.closest("fieldset")).not.toBeDisabled());
    expect(screen.queryByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." })).not.toBeInTheDocument();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("distinguishes an empty inventory failure from a successful empty inventory", async () => {
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    mockedApi.searchTasks.mockRejectedValueOnce(new Error("Offline")).mockResolvedValue([]);
    renderWithProviders(<TodayPage />, { locale: "en" });
    expect(await screen.findByText("Refresh this view before completing the task.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText("Refresh this view before completing the task.")).not.toBeInTheDocument());
  });

  it.each([401, 403, 404])("removes retained agenda when inventory returns %s", async status => {
    const task = makeTask({ id: 9374, title: "Access retired" });
    mockedApi.getAgenda.mockResolvedValue({ ...makeEmptyAgenda(), planned: [task] });
    mockedApi.searchTasks.mockResolvedValueOnce([task]).mockRejectedValue(
      Object.assign(new Error("Access denied"), { name: "ApiError", status }),
    );
    let refresh!: () => Promise<void>;
    function Control() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<><TodayPage /><Control /></>);
    await screen.findByText(task.title);
    await act(async () => { await refresh(); });
    await waitFor(() => expect(screen.queryByText(task.title)).not.toBeInTheDocument());
    expect(screen.getByRole("alert")).toBeVisible();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("does not publish an agenda when the inventory read aborts", async () => {
    const task = makeTask({ id: 9377, title: "Aborted selection" });
    mockedApi.getAgenda.mockResolvedValue({ ...makeEmptyAgenda(), planned: [task] });
    mockedApi.searchTasks.mockRejectedValue(Object.assign(new Error("Cancelled"), { name: "AbortError" }));
    renderWithProviders(<TodayPage />);
    await screen.findByText("Cancelled");
    expect(screen.queryByText(task.title)).not.toBeInTheDocument();
  });

  it("retires the agenda when a held inventory denial follows an ordinary agenda failure", async () => {
    const task = makeTask({ id: 9378, title: "Previously authorized" });
    mockedApi.getAgenda.mockResolvedValueOnce({ ...makeEmptyAgenda(), planned: [task] })
      .mockRejectedValue(new Error("Agenda offline"));
    let deny!: (reason: Error) => void;
    mockedApi.searchTasks.mockResolvedValueOnce([task])
      .mockImplementation(() => new Promise((_resolve, reject) => { deny = reject; }));
    let refresh!: () => Promise<void>;
    function Control() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<><TodayPage /><Control /></>);
    await screen.findByText(task.title);
    act(() => { void refresh(); });
    await waitFor(() => expect(deny).toBeDefined());
    await act(async () => { deny(Object.assign(new Error("Denied"), { name: "ApiError", status: 403 })); });
    await waitFor(() => expect(screen.queryByText(task.title)).not.toBeInTheDocument());
  });

  it.each(["agenda", "inventory"] as const)("retires promptly when %s denies access while the other read is held", async denied => {
    const task = makeTask({ id: 9379, title: "Access must retire" });
    const error = Object.assign(new Error("Denied"), { name: "ApiError", status: 403 });
    const held = new Promise<never>(() => {});
    mockedApi.getAgenda.mockResolvedValueOnce({ ...makeEmptyAgenda(), planned: [task] })
      .mockImplementation(() => denied === "agenda" ? Promise.reject(error) : held);
    mockedApi.searchTasks.mockResolvedValueOnce([task])
      .mockImplementation(() => denied === "inventory" ? Promise.reject(error) : held);
    let refresh!: () => Promise<void>;
    function Control() { refresh = useRefresh().bump; return null; }
    renderWithProviders(<><TodayPage /><Control /></>);
    await screen.findByText(task.title);
    await act(async () => { await refresh(); });
    expect(screen.queryByText(task.title)).not.toBeInTheDocument();
  });

  it("does not publish an old held inventory failure after switching scope", async () => {
    const old = makeTask({ id: 9375, title: "Old selection" });
    const current = makeTask({ id: 9376, title: "Current selection" });
    let failOld!: (reason: Error) => void;
    mockedApi.getAgenda.mockImplementation(async (_member, scope) => ({
      ...makeEmptyAgenda(), planned: [scope === "all" ? current : old],
    }));
    mockedApi.searchTasks.mockImplementationOnce(() => new Promise((_resolve, reject) => { failOld = reject; }))
      .mockResolvedValue([current]);
    renderWithProviders(<TodayPage />);
    await waitFor(() => expect(failOld).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Aufgaben aller Personen anzeigen" }));
    await screen.findByText(current.title);
    await act(async () => { failOld(new Error("Late failure")); });
    expect(screen.queryByText(old.title)).not.toBeInTheDocument();
    expect(screen.queryByText("Bitte aktualisiere die Ansicht, bevor du diese Aufgabe abschließt.")).not.toBeInTheDocument();
    expect(screen.getByText(current.title).closest("fieldset")).not.toBeDisabled();
  });

  it("renders one child-policy decision across populated Today outlines", async () => {
    const child = makeTask({ id: 9042, title: "Open child", parentTaskId: 9041 });
    const parent = makeTask({
      id: 9041,
      title: "Parent in planned work",
      children: [child],
    });
    const other = makeTask({ id: 9043, title: "Other Today work" });
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      planned: [parent],
      unscheduled: [other],
    });
    renderWithProviders(<TodayPage />);

    expect(await screen.findByText(other.title)).toBeInTheDocument();
    expect(document.querySelectorAll(".task-outline")).toHaveLength(2);
    const row = (await screen.findByText(parent.title)).closest("li")!;
    fireEvent.click(row.querySelector<HTMLButtonElement>(".task-row-checkbox")!);

    const prompts = await screen.findAllByRole("dialog", {
      name: "Diese Aufgabe hat offene Teilaufgaben.",
    });
    expect(prompts).toHaveLength(1);
    expect(document.querySelectorAll(".sheet")).toHaveLength(1);
    await userEvent.click(within(prompts[0]!).getByRole("button", { name: /^Abbrechen$/ }));
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it.each([false, true])("regroups open children independently of a completed parent, menu open: %s", async openMenu => {
    const child = makeTask({ id: 9022, title: "Child left open", parentTaskId: 9021 });
    const parent = makeTask({ id: 9021, title: "Completed parent", children: [child] });
    const done = { ...parent, status: "done" as const, revision: 2, children: [] };
    let completed = false;
    mockedApi.getAgenda.mockImplementation(async () => ({ ...makeEmptyAgenda(),
      planned: completed ? [] : [parent], unscheduled: completed ? [child] : [],
      completedToday: completed ? [{ ...done, children: [] }] : [],
    }));
    mockedApi.completeTask.mockImplementation(async () => { completed = true; return done; });
    function CompleteParent() {
      const actions = useTaskActions();
      return <button onClick={() => void actions.complete(parent, "leave_open")}>Complete parent</button>;
    }
    renderWithProviders(<><TodayPage /><CompleteParent /></>);
    await screen.findByText(child.title);
    if (openMenu) fireEvent.click(within(screen.getByText(child.title).closest("li")!).getByRole("button", { name: "Weitere Aktionen" }));
    fireEvent.click(screen.getByRole("button", { name: "Complete parent" }));
    await waitFor(() => expect(screen.getByText(child.title).closest("li")?.parentElement?.closest("li")).toBeNull());
    expect(mockedApi.completeTask).toHaveBeenCalledWith(parent.id, "leave_open", undefined, 1);
    expect(screen.getAllByText(child.title)).toHaveLength(1);
    expect(screen.getAllByText(child.title)).toHaveLength(1);
    expect(screen.getByText(child.title).closest("li")?.parentElement?.closest("li")).toBeNull();
  });

  it("renders newly attached children once in their new server attention bucket", async () => {
    const parent = makeTask({ id: 9031, title: "Parent before edit" });
    const renamed = { ...parent, title: "Held parent with new child", revision: 2 };
    const child = makeTask({ id: 9032, title: "Newly attached child" });
    let saved = false;
    let moved = false;
    mockedApi.updateTask.mockImplementation(async () => { saved = true; return renamed; });
    mockedApi.getAgenda.mockImplementation(async () => ({ ...makeEmptyAgenda(),
      planned: moved ? [] : [saved ? renamed : parent],
      dueToday: moved ? [{ ...renamed, children: [{ ...child, parentTaskId: parent.id, revision: 2 }] }] : [],
      unscheduled: moved ? [] : [child],
    }));
    function Controls() {
      const actions = useTaskActions();
      const { bump } = useRefresh();
      return <>
        <button onClick={() => void actions.update(parent, { title: renamed.title })}>Rename held parent</button>
        <button onClick={() => { moved = true; bump(); }}>Attach child and move bucket</button>
      </>;
    }
    renderWithProviders(<><TodayPage /><Controls /></>);
    const sourceSection = (await screen.findByText(parent.title)).closest(".section")!;
    fireEvent.click(screen.getByRole("button", { name: "Rename held parent" }));
    await screen.findByText(renamed.title);
    fireEvent.click(screen.getByRole("button", { name: "Attach child and move bucket" }));
    await waitFor(() => expect(sourceSection).not.toBeInTheDocument());
    const childRow = screen.getByText(child.title).closest("li")!;
    const toggle = within(childRow).getByRole("button", { name: "Weitere Aktionen" });
    fireEvent.click(toggle);
    expect(childRow).toBeInTheDocument();
    expect(childRow.closest(".section")).not.toBe(sourceSection);
    expect(within(childRow).getByRole("group", { name: "Weitere Aktionen" })).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(sourceSection).not.toBeInTheDocument();
    expect(screen.getAllByText(child.title)).toHaveLength(1);
  });

  it.each([false, true])("keeps the nested completion visible briefly, menu open: %s", async openParentMenu => {
    const child = makeTask({ id: 9012, title: "Nested retained task" });
    const parent = makeTask({ id: 9011, title: "Retained ancestor", children: [child] });
    const done = makeTask({ ...child, status: "done", revision: 2 });
    let completed = false;
    mockedApi.getAgenda.mockImplementation(async () => ({ ...makeEmptyAgenda(),
      dueToday: completed ? [] : [parent], completedToday: completed ? [done] : [],
    }));
    mockedApi.completeTask.mockImplementation(async () => { completed = true; return done; });
    renderWithProviders(<TodayPage />);
    const row = (await screen.findByText(child.title)).closest("li")!;
    if (openParentMenu) fireEvent.click(within(screen.getByText(parent.title).closest("li")!).getAllByRole("button", { name: "Weitere Aktionen" })[0]!);
    fireEvent.click(within(row).getByRole("button", { name: "Erledigt" }));
    expect(screen.getByText(parent.title)).toBeInTheDocument();
    await waitFor(() => expect(row.querySelector(".task-row-title")).toHaveClass("done"));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 3_100)); });
    await waitFor(() => expect(screen.queryByText(parent.title)).not.toBeInTheDocument());
    expect(screen.queryByText(parent.title)).not.toBeInTheDocument();
  });

  it.each(["member", "scope"])("does not expose a retained row after changing the selected %s", async selection => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    mockedApi.getMembers.mockResolvedValue([
      makeMember({ id: 1, name: "Mira" }), makeMember({ id: 2, name: "Jonas" }),
    ]);
    const child = makeTask({ id: 220, title: "Retained previous selection" });
    mockedApi.completeTask.mockResolvedValue(makeTask({ ...child, status: "done" }));
    mockedApi.getAgenda.mockImplementation(async (member, scope) => ({
      ...makeEmptyAgenda(),
      dueToday: [member === 1 && scope === "mine"
        ? makeTask({ id: 221, title: "Original attention", children: [child] })
        : makeTask({ id: 222, title: "Other selection" })],
    }));
    const { container } = renderWithProviders(<><IdentitySelector /><TodayPage /></>);
    const row = (await screen.findByText("Retained previous selection")).closest("li")!;
    await userEvent.click(within(row).getByRole("button", { name: "Erledigt" }));
    await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalled());
    expect(screen.getAllByText("Retained previous selection")).toHaveLength(1);
    if (selection === "scope") {
      await userEvent.click(within(container.querySelector<HTMLElement>(".page-header")!).getByRole("button", {
        name: "Aufgaben aller Personen anzeigen",
      }));
    } else {
      await userEvent.click(await screen.findByRole("option", { name: /Jonas/ }));
    }
    expect(await screen.findByText("Other selection")).toBeInTheDocument();
    expect(screen.queryByText("Retained previous selection")).not.toBeInTheDocument();
  });

  it("remembers the household scope while this browser tab remains open", async () => {
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    const first = renderWithProviders(<TodayPage />);

    await userEvent.click(
      await screen.findByRole("button", {
        name: "Aufgaben aller Personen anzeigen",
      }),
    );
    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenLastCalledWith(null, "all", expect.any(String)),
    );
    first.unmount();

    renderWithProviders(<TodayPage />);
    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenLastCalledWith(null, "all", expect.any(String)),
    );
    expect(
      screen.getByRole("button", {
        name: "Nur eigene Arbeitsaufgaben anzeigen",
      }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps only the latest decline actionable and surfaces a committed stale acceptance", async () => {
    const requester = makeMember({ id: 1, name: "Mira" });
    const recipient = makeMember({ id: 2, name: "Jonas" });
    const handoff = (
      id: number,
      workItemId: number,
      requestedAt: string,
      status: ResponsibilityHandoff["status"],
      direction: ResponsibilityHandoff["direction"],
      requesterMemberId = requester.id,
      recipientMemberId = recipient.id,
      title = "Shared task",
    ): ResponsibilityHandoff => ({
      id, entityType: "task", workItemId, requesterMemberId, recipientMemberId,
      requestedAt, resolvedAt: status === "pending" ? null : requestedAt,
      attentionAcknowledgedAt: null,
      status, direction, needsAttention: id === 3, item: {
        title, status: "actionable", dueDate: null, scheduledDate: null,
        revisitAt: null, currentOwnerMemberId: requester.id, inheritedTaskCount: 0,
      },
    });

    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member: requester });
    mockedApi.getMembers.mockResolvedValue([requester, recipient]);
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    window.localStorage.setItem("machbar:identity-member-id", String(requester.id));
    mockedApi.getResponsibilityHandoffs.mockResolvedValue([
      handoff(1, 77, "2026-01-01T10:00:00.000Z", "declined", "outgoing"),
      handoff(2, 77, "2026-01-02T10:00:00.000Z", "accepted", "outgoing"),
      handoff(3, 78, "2026-01-03T10:00:00.000Z", "declined", "outgoing", requester.id, recipient.id, "Latest decline"),
      handoff(4, 99, "2026-01-04T10:00:00.000Z", "pending", "incoming", recipient.id, requester.id, "Changed task"),
      handoff(5, 100, "2026-01-05T10:00:00.000Z", "declined", "incoming", recipient.id, requester.id, "Incoming decline"),
    ]);
    mockedApi.resolveResponsibilityHandoff.mockResolvedValue(
      handoff(4, 99, "2026-01-04T10:00:00.000Z", "stale", "incoming", recipient.id, requester.id, "Changed task"),
    );

    renderWithProviders(<TodayPage />);

    expect(await screen.findByText(/Jonas hat abgelehnt/)).toBeVisible();
    await userEvent.click(screen.getByText("Letzte Übergaben"));
    expect(screen.getByText("Incoming decline")).toBeVisible();
    expect(screen.getAllByText("Status: abgelehnt")).toHaveLength(2);
    expect(screen.getByText("Status: übernommen")).toBeVisible();
    expect(screen.getAllByText(/Jonas hat abgelehnt/)).toHaveLength(1);

    const staleCard = screen.getByText("Changed task").closest<HTMLElement>(".card")!;
    await userEvent.click(within(staleCard).getByRole("button", { name: "Übernehmen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Die Aufgabe hat sich geändert. Bitte frage eine neue Übergabe an.");
    expect(mockedApi.resolveResponsibilityHandoff).toHaveBeenCalledWith(4, "accept");
  });

  it("keeps each action error visible and dismissible after the handoff list empties", async () => {
    const member = makeMember({ id: 1, name: "Mira" });
    const other = makeMember({ id: 2, name: "Jonas" });
    const handoff = (id: number): ResponsibilityHandoff => ({
      id, entityType: "task", workItemId: id + 100, requesterMemberId: other.id,
      recipientMemberId: member.id, requestedAt: "2026-01-01T10:00:00.000Z",
      resolvedAt: null, attentionAcknowledgedAt: null, status: "pending",
      direction: "incoming", needsAttention: false,
      item: { title: `Task ${id}`, status: "actionable", dueDate: null, scheduledDate: null,
        revisitAt: null, currentOwnerMemberId: other.id, inheritedTaskCount: 0 },
    });
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member });
    mockedApi.getMembers.mockResolvedValue([member, other]);
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    mockedApi.getResponsibilityHandoffs.mockResolvedValue([handoff(1), handoff(2)]);
    window.localStorage.setItem("machbar:identity-member-id", String(member.id));
    mockedApi.resolveResponsibilityHandoff
      .mockRejectedValueOnce(new Error("First action failed"))
      .mockImplementationOnce(async () => {
        mockedApi.getResponsibilityHandoffs.mockResolvedValue([]);
        return { ...handoff(2), status: "stale" };
      });
    renderWithProviders(<TodayPage />);
    const first = (await screen.findByText("Task 1")).closest<HTMLElement>(".card")!;
    await userEvent.click(within(first).getByRole("button", { name: "Übernehmen" }));
    expect(await screen.findByText("First action failed")).toBeVisible();
    const second = screen.getByText("Task 2").closest<HTMLElement>(".card")!;
    await userEvent.click(within(second).getByRole("button", { name: "Übernehmen" }));
    expect(await screen.findByText("Die Aufgabe hat sich geändert. Bitte frage eine neue Übergabe an.")).toBeVisible();
    await waitFor(() => expect(screen.queryByText("Task 2")).not.toBeInTheDocument());
    expect(screen.getByText("First action failed")).toBeVisible();
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(2);
    await userEvent.click(within(alerts[0]!).getByRole("button", { name: "Schließen" }));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("keeps loaded handoffs visible and interactive when the independent agenda initially fails", async () => {
    const requester = makeMember({ id: 1, name: "Mira" });
    const recipient = makeMember({ id: 2, name: "Jonas" });
    const pending: ResponsibilityHandoff = {
      id: 32,
      entityType: "task",
      workItemId: 132,
      requesterMemberId: recipient.id,
      recipientMemberId: requester.id,
      requestedAt: "2026-01-03T10:00:00.000Z",
      resolvedAt: null,
      attentionAcknowledgedAt: null,
      status: "pending",
      direction: "incoming",
      needsAttention: false,
      item: {
        title: "Independent handoff",
        status: "actionable",
        dueDate: null,
        scheduledDate: null,
        revisitAt: null,
        currentOwnerMemberId: requester.id,
        inheritedTaskCount: 0,
      },
    };
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member: requester });
    mockedApi.getMembers.mockResolvedValue([requester, recipient]);
    mockedApi.getAgenda.mockRejectedValue(new Error("Agenda unavailable"));
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getResponsibilityHandoffs.mockResolvedValue([pending]);
    mockedApi.resolveResponsibilityHandoff.mockResolvedValue({ ...pending, status: "accepted", resolvedAt: "2026-01-03T11:00:00.000Z" });
    window.localStorage.setItem("machbar:identity-member-id", String(requester.id));

    renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Independent handoff")).toBeVisible();
    expect(screen.getByRole("button", { name: "Übernehmen" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Übernehmen" }));
    await waitFor(() => expect(mockedApi.resolveResponsibilityHandoff).toHaveBeenCalledWith(32, "accept"));
  });

  it("keeps loaded handoffs visible and interactive after an agenda scope switch fails", async () => {
    mockedApi.getAgenda.mockReset();
    const requester = makeMember({ id: 1, name: "Mira" });
    const recipient = makeMember({ id: 2, name: "Jonas" });
    const pending: ResponsibilityHandoff = {
      id: 33,
      entityType: "task",
      workItemId: 133,
      requesterMemberId: recipient.id,
      recipientMemberId: requester.id,
      requestedAt: "2026-01-03T10:00:00.000Z",
      resolvedAt: null,
      attentionAcknowledgedAt: null,
      status: "pending",
      direction: "incoming",
      needsAttention: false,
      item: {
        title: "Handoff across scope failure",
        status: "actionable",
        dueDate: null,
        scheduledDate: null,
        revisitAt: null,
        currentOwnerMemberId: requester.id,
        inheritedTaskCount: 0,
      },
    };
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member: requester });
    mockedApi.getMembers.mockResolvedValue([requester, recipient]);
    mockedApi.getAgenda.mockImplementation((_memberId, requestedScope) =>
      requestedScope === "all"
        ? Promise.reject(new Error("Scope agenda unavailable"))
        : Promise.resolve(makeEmptyAgenda()),
    );
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getResponsibilityHandoffs.mockResolvedValue([pending]);
    mockedApi.resolveResponsibilityHandoff.mockResolvedValue({ ...pending, status: "accepted", resolvedAt: "2026-01-03T11:00:00.000Z" });
    window.localStorage.setItem("machbar:identity-member-id", String(requester.id));
    renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Handoff across scope failure")).toBeVisible();
    await userEvent.click(screen.getByRole("button", {
      name: "Aufgaben aller Personen anzeigen",
    }));
    expect(await screen.findByText("Scope agenda unavailable")).toBeVisible();
    expect(screen.getByText("Handoff across scope failure")).toBeVisible();
    const acceptButton = screen.getByRole("button", { name: "Übernehmen" });
    expect(acceptButton).toBeEnabled();
    expect(acceptButton.closest("[inert]")).toBeNull();
    expect(screen.getByRole("heading", { name: "Zuständigkeitsübergaben" }).closest("[inert]")).toBeNull();
    await userEvent.click(acceptButton);
    await waitFor(() => expect(mockedApi.resolveResponsibilityHandoff).toHaveBeenCalledWith(33, "accept"));
  });

  it("keeps loaded handoffs interactive while an agenda refresh fails", async () => {
    mockedApi.getAgenda.mockReset();
    const requester = makeMember({ id: 1, name: "Mira" });
    const recipient = makeMember({ id: 2, name: "Jonas" });
    const pending: ResponsibilityHandoff = {
      id: 34,
      entityType: "task",
      workItemId: 134,
      requesterMemberId: recipient.id,
      recipientMemberId: requester.id,
      requestedAt: "2026-01-03T10:00:00.000Z",
      resolvedAt: null,
      attentionAcknowledgedAt: null,
      status: "pending",
      direction: "incoming",
      needsAttention: false,
      item: {
        title: "Handoff during refresh error",
        status: "actionable",
        dueDate: null,
        scheduledDate: null,
        revisitAt: null,
        currentOwnerMemberId: requester.id,
        inheritedTaskCount: 0,
      },
    };
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member: requester });
    mockedApi.getMembers.mockResolvedValue([requester, recipient]);
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getResponsibilityHandoffs.mockResolvedValue([pending]);
    mockedApi.resolveResponsibilityHandoff.mockResolvedValue({ ...pending, status: "accepted", resolvedAt: "2026-01-03T11:00:00.000Z" });
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      dueToday: [makeTask({ title: "Still loaded agenda" })],
    });
    window.localStorage.setItem("machbar:identity-member-id", String(requester.id));
    renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Still loaded agenda")).toBeVisible();
    expect(await screen.findByText("Handoff during refresh error")).toBeVisible();
    mockedApi.getAgenda.mockRejectedValue(new Error("Agenda refresh unavailable"));
    act(() => window.dispatchEvent(new Event("focus")));
    expect(await screen.findByText("Agenda refresh unavailable")).toBeVisible();
    expect(screen.getByText("Still loaded agenda")).toBeVisible();
    expect(screen.getByText("Still loaded agenda").closest("fieldset")).toBeDisabled();
    expect(screen.getByText("Handoff during refresh error")).toBeVisible();
    const acceptButton = screen.getByRole("button", { name: "Übernehmen" });
    expect(acceptButton).toBeEnabled();
    expect(acceptButton.closest("[inert]")).toBeNull();
    expect(screen.getByRole("heading", { name: "Zuständigkeitsübergaben" }).closest("[inert]")).toBeNull();
    await userEvent.click(acceptButton);
    await waitFor(() => expect(mockedApi.resolveResponsibilityHandoff).toHaveBeenCalledWith(34, "accept"));
  });

  it("shows a failed handoff load and lets the user retry it", async () => {
    const requester = makeMember({ id: 1, name: "Mira" });
    const recipient = makeMember({ id: 2, name: "Jonas" });
    const pending: ResponsibilityHandoff = {
      id: 31,
      entityType: "task",
      workItemId: 131,
      requesterMemberId: requester.id,
      recipientMemberId: recipient.id,
      requestedAt: "2026-01-03T10:00:00.000Z",
      resolvedAt: null,
      attentionAcknowledgedAt: null,
      status: "pending",
      direction: "incoming",
      needsAttention: false,
      item: {
        title: "Retryable handoff",
        status: "actionable",
        dueDate: null,
        scheduledDate: null,
        revisitAt: null,
        currentOwnerMemberId: requester.id,
        inheritedTaskCount: 0,
      },
    };
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member: requester });
    mockedApi.getMembers.mockResolvedValue([requester, recipient]);
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getResponsibilityHandoffs
      .mockRejectedValueOnce(new Error("Handoff read failed"))
      .mockResolvedValueOnce([pending]);
    window.localStorage.setItem("machbar:identity-member-id", String(requester.id));

    renderWithProviders(<TodayPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Handoff read failed");
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(await screen.findByText("Retryable handoff")).toBeVisible();
    expect(mockedApi.getResponsibilityHandoffs).toHaveBeenCalledTimes(2);
  });

  it("keeps loaded handoffs actionable and offers retry after a failed refresh", async () => {
    const requester = makeMember({ id: 1, name: "Mira" });
    const recipient = makeMember({ id: 2, name: "Jonas" });
    const handoff = (id: number, title: string): ResponsibilityHandoff => ({
      id,
      entityType: "task",
      workItemId: id + 100,
      requesterMemberId: requester.id,
      recipientMemberId: recipient.id,
      requestedAt: "2026-01-03T10:00:00.000Z",
      resolvedAt: null,
      attentionAcknowledgedAt: null,
      status: "pending",
      direction: "incoming",
      needsAttention: false,
      item: {
        title,
        status: "actionable",
        dueDate: null,
        scheduledDate: null,
        revisitAt: null,
        currentOwnerMemberId: requester.id,
        inheritedTaskCount: 0,
      },
    });
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member: requester });
    mockedApi.getMembers.mockResolvedValue([requester, recipient]);
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getResponsibilityHandoffs
      .mockResolvedValueOnce([handoff(41, "Previously loaded handoff")])
      .mockRejectedValueOnce(new Error("Handoff refresh failed"))
      .mockResolvedValueOnce([handoff(42, "Refreshed handoff")]);
    window.localStorage.setItem("machbar:identity-member-id", String(requester.id));

    renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Previously loaded handoff")).toBeVisible();
    act(() => window.dispatchEvent(new Event("focus")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Handoff refresh failed");
    expect(screen.getByText("Previously loaded handoff")).toBeVisible();
    expect(screen.getByRole("button", { name: "Übernehmen" })).toBeEnabled();

    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(await screen.findByText("Refreshed handoff")).toBeVisible();
    expect(screen.queryByText("Previously loaded handoff")).not.toBeInTheDocument();
  });

  it("hides loaded handoffs when authentication is retired", async () => {
    const requester = makeMember({ id: 1, name: "Mira" });
    const recipient = makeMember({ id: 2, name: "Jonas" });
    const pending: ResponsibilityHandoff = {
      id: 51,
      entityType: "task",
      workItemId: 151,
      requesterMemberId: requester.id,
      recipientMemberId: recipient.id,
      requestedAt: "2026-01-03T10:00:00.000Z",
      resolvedAt: null,
      attentionAcknowledgedAt: null,
      status: "pending",
      direction: "incoming",
      needsAttention: false,
      item: {
        title: "Mira's handoff",
        status: "actionable",
        dueDate: null,
        scheduledDate: null,
        revisitAt: null,
        currentOwnerMemberId: requester.id,
        inheritedTaskCount: 0,
      },
    };
    window.localStorage.setItem("machbar:identity-member-id", String(requester.id));
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member: requester });
    mockedApi.getMembers.mockResolvedValue([requester, recipient]);
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getResponsibilityHandoffs.mockResolvedValue([pending]);
    renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Mira's handoff")).toBeVisible();
    act(() => window.dispatchEvent(new Event("machbar:authentication-required")));
    await waitFor(() => expect(screen.queryByText("Mira's handoff")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Erneut versuchen" })).not.toBeInTheDocument();
    expect(mockedApi.getResponsibilityHandoffs).toHaveBeenCalledTimes(1);
  });

  it("keeps declines in history but only asks current owners of open work to replan", async () => {
    const requester = makeMember({ id: 1, name: "Mira" });
    const recipient = makeMember({ id: 2, name: "Jonas" });
    const row = (
      id: number,
      workItemId: number,
      title: string,
      direction: ResponsibilityHandoff["direction"],
      item: ResponsibilityHandoff["item"],
      attentionAcknowledgedAt: string | null = null,
    ): ResponsibilityHandoff => ({
      id, entityType: "task", workItemId,
      requesterMemberId: requester.id, recipientMemberId: recipient.id,
      requestedAt: `2026-01-${String(id).padStart(2, "0")}T10:00:00.000Z`,
      resolvedAt: `2026-01-${String(id).padStart(2, "0")}T10:00:00.000Z`,
      attentionAcknowledgedAt, status: "declined", direction, item, needsAttention: id === 11 && attentionAcknowledgedAt === null,
    });
    const item = (title: string, status: string, owner: number | null): ResponsibilityHandoff["item"] => ({
      title, status, dueDate: null, scheduledDate: null, revisitAt: null,
      currentOwnerMemberId: owner, inheritedTaskCount: 0,
    });
    const currentDecline = row(11, 111, "Still mine", "outgoing", item("Still mine", "actionable", requester.id));
    const reassigned = row(12, 112, "Reassigned", "outgoing", item("Reassigned", "actionable", recipient.id));
    const completed = row(13, 113, "Completed", "outgoing", item("Completed", "done", requester.id));
    const deleted = row(14, 114, "Deleted", "outgoing", null);
    const acknowledged = row(15, 115, "Kept", "outgoing", item("Kept", "actionable", requester.id), "2026-01-15T10:00:00.000Z");
    const incoming = row(16, 116, "Incoming decline", "incoming", item("Incoming decline", "actionable", requester.id));
    const retainedCurrentDecline = { ...currentDecline, attentionAcknowledgedAt: "2026-02-01T10:00:00.000Z", needsAttention: false };
    mockedApi.getAuthStatus.mockResolvedValue({ enabled: true, authenticated: true, member: requester });
    mockedApi.getMembers.mockResolvedValue([requester, recipient]);
    mockedApi.getActivityDigest.mockResolvedValue(null as never);
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    window.localStorage.setItem("machbar:identity-member-id", String(requester.id));
    mockedApi.getResponsibilityHandoffs
      .mockResolvedValueOnce([currentDecline, reassigned, completed, deleted, acknowledged, incoming])
      .mockResolvedValue([retainedCurrentDecline, reassigned, completed, deleted, acknowledged, incoming]);
    mockedApi.resolveResponsibilityHandoff.mockResolvedValue(retainedCurrentDecline);

    renderWithProviders(<TodayPage />);

    const attentionCard = (await screen.findByText("Still mine")).closest(".card")!;
    expect(attentionCard).toHaveTextContent(/Jonas hat abgelehnt/);
    expect(screen.getAllByText("Still mine")).toHaveLength(1);
    await userEvent.click(screen.getByText("Letzte Übergaben"));
    for (const title of ["Reassigned", "Completed", "Kept", "Incoming decline"]) {
      expect(screen.getByText(title)).toBeVisible();
    }
    expect(screen.queryByText("Deleted")).not.toBeInTheDocument();
    expect(screen.getByText("Privater Arbeitseintrag")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Zuständigkeit behalten" }));
    await waitFor(() => expect(mockedApi.resolveResponsibilityHandoff).toHaveBeenCalledWith(11, "retain"));
    await waitFor(() => expect((screen.getByText("Still mine").closest(".card") as HTMLElement)).not.toHaveTextContent(/Jonas hat abgelehnt/));
    expect(screen.getByText("Still mine")).toBeVisible();
  });

  it("never labels stale personal data as the household view after a failed switch", async () => {
    mockedApi.getMembers.mockResolvedValue([]);
    mockedApi.getAgenda
      .mockResolvedValueOnce({
        ...makeEmptyAgenda(),
        dueToday: [makeTask({ title: "Nur meine Aufgabe" })],
      })
      .mockRejectedValueOnce(new Error("Netzwerkfehler"));
    renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Nur meine Aufgabe")).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", {
        name: "Aufgaben aller Personen anzeigen",
      }),
    );

    expect(screen.queryByText("Nur meine Aufgabe")).not.toBeInTheDocument();
    expect(await screen.findByText("Netzwerkfehler")).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Nur eigene Arbeitsaufgaben anzeigen",
      }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the loaded agenda stable during a background refresh", async () => {
    let resolveRefresh!: (agenda: Agenda) => void;
    const refresh = new Promise<Agenda>((resolve) => {
      resolveRefresh = resolve;
    });
    mockedApi.getAgenda
      .mockResolvedValueOnce({
        ...makeEmptyAgenda(),
        dueToday: [makeTask({ title: "Bleibt sichtbar" })],
      })
      .mockReturnValueOnce(refresh);
    const { container } = renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Bleibt sichtbar")).toBeInTheDocument();
    expect(container.querySelector(".loading-state")).not.toBeInTheDocument();

    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(mockedApi.getAgenda).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Bleibt sichtbar")).toBeInTheDocument();
    expect(container.querySelector(".loading-state")).not.toBeInTheDocument();

    act(() =>
      resolveRefresh({
        ...makeEmptyAgenda(),
        dueToday: [makeTask({ title: "Frisch geladen" })],
      }),
    );
    expect(await screen.findByText("Frisch geladen")).toBeInTheDocument();
    expect(screen.queryByText("Bleibt sichtbar")).not.toBeInTheDocument();
  });

  it("keeps urgency on the loaded projection date until a refreshed agenda replaces it", async () => {
    let resolveRefresh!: (agenda: Agenda) => void;
    const refresh = new Promise<Agenda>((resolve) => {
      resolveRefresh = resolve;
    });
    const task = makeTask({
      id: 4981,
      title: "Deadline crossing projection day",
      dueDate: "2026-08-28",
    });
    vi.mocked(browserCalendarDate)
      .mockReturnValueOnce("2026-08-24")
      .mockReturnValueOnce("2026-08-25");
    mockedApi.getAgenda
      .mockResolvedValueOnce({
        ...makeEmptyAgenda(),
        unscheduled: [task],
      })
      .mockImplementationOnce((_memberId, _scope, date) => {
        expect(date).toBe("2026-08-25");
        return refresh;
      });
    const { container } = renderWithProviders(<TodayPage />);

    await screen.findByText("Deadline crossing projection day");
    const row = container.querySelector('[data-workitem-id="4981"]')!;
    expect(row).toHaveClass("task-row-attention-neutral");

    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(mockedApi.getAgenda).toHaveBeenCalledTimes(2));
    expect(container.querySelector('[data-workitem-id="4981"]')).toHaveClass("task-row-attention-neutral");

    await act(async () => resolveRefresh({
      ...makeEmptyAgenda(),
      dueSoon: [task],
    }));
    await waitFor(() => expect(
      container.querySelector('[data-workitem-id="4981"]'),
    ).toHaveClass("task-row-attention-urgent"));
  });

  it("revalidates visible Today when time-based eligibility can have changed", async () => {
    vi.useFakeTimers();
    mockedApi.getAgenda
      .mockResolvedValueOnce(makeEmptyAgenda())
      .mockResolvedValueOnce({
        ...makeEmptyAgenda(),
        unscheduled: [makeTask({ title: "Jetzt machbar" })],
      });
    renderWithProviders(<TodayPage />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(
      screen.getByText("Für heute ist nichts geplant."),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TIMED_ELIGIBILITY_REFRESH_MS);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });

    expect(mockedApi.getAgenda).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Jetzt machbar")).toBeInTheDocument();
  });

  it("zeigt keinen manuellen Heute-Umschalter mehr an und erklärt die Ansicht im Seitenhinweis", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      dueToday: [
        makeTask({
          id: 1,
          title: "Steuererklärung abgeben",
          effectiveTags: [makeTag({ id: 11, name: "Finanzen", kind: "area" })],
        }),
      ],
    });
    const { container } = renderWithProviders(<TodayPage />);

    await screen.findByText("Steuererklärung abgeben");
    expect(container.querySelector(".today-page")).toBeInTheDocument();
    expect(screen.queryByText("Heute erledigen")).not.toBeInTheDocument();
    expect(screen.queryByText("Für heute markieren")).not.toBeInTheDocument();
    const explanation =
      "Hier steht, was jetzt wirklich dran ist: geplante und fällige Arbeit, Wiedervorlagen und die nächsten machbaren Projektschritte.";
    expect(screen.queryByText(explanation)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Hinweise zu dieser Seite/ })).not.toBeInTheDocument();
    expect(
      container.querySelector(".task-row-surface-actionable"),
    ).toBeInTheDocument();
    expect(container.querySelector(".task-row-header")).toContainElement(
      screen.getByText("Finanzen"),
    );
    expect(screen.queryByText("Machbar")).not.toBeInTheDocument();
  });

  it.each([
    { state: "reached", revisitAt: "2020-01-03T06:00:00.000Z", offered: true },
    { state: "future", revisitAt: "2999-01-03T06:00:00.000Z", offered: false },
  ])("offers revisit decisions on a missed plan only for a $state revisit", async ({ revisitAt, offered }) => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      missedPlans: [makeTask({ id: 509, title: "Missed revisit", scheduledDate: "2020-01-02", revisitAt })],
    });
    renderWithProviders(<TodayPage />);

    const row = (await screen.findByText("Missed revisit")).closest<HTMLElement>("[data-workitem-id]")!;
    await userEvent.click(within(row).getByRole("button", { name: "Weitere Aktionen" }));

    expect(screen.queryAllByRole("button", { name: "Jetzt angehen" })).toHaveLength(offered ? 1 : 0);
    expect(screen.queryAllByRole("button", { name: "Wiedervorlage planen" })).toHaveLength(offered ? 1 : 0);
  });

  it.each([
    { date: "2026-08-24", revisitAt: "2026-08-25T00:00:00.000Z", offered: false },
    { date: "2026-08-26", revisitAt: "2026-08-25T02:00:00.000Z", offered: true },
    { date: "2026-08-25", revisitAt: "2026-08-25T00:00:00.000Z", offered: true },
    { date: "2026-08-25", revisitAt: "2026-08-25T02:00:00.000Z", offered: false },
  ])("uses agenda date $date and household revisit date for actions at $revisitAt", async ({ date, revisitAt, offered }) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-08-25T00:30:00.000Z"));
    vi.mocked(browserCalendarDate).mockReturnValue(date);
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      missedPlans: [makeTask({ id: 510, title: "Calendar revisit", scheduledDate: "2026-08-01", revisitAt })],
    });
    try {
      renderWithProviders(<TodayPage />);
      const row = (await screen.findByText("Calendar revisit")).closest<HTMLElement>("[data-workitem-id]")!;
      await userEvent.click(within(row).getByRole("button", { name: "Weitere Aktionen" }));
      expect(screen.queryAllByRole("button", { name: "Jetzt angehen" })).toHaveLength(offered ? 1 : 0);
      expect(screen.queryAllByRole("button", { name: "Wiedervorlage planen" })).toHaveLength(offered ? 1 : 0);
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
    } finally {
      vi.mocked(browserCalendarDate).mockImplementation(() => {
        const now = new Date();
        return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
      });
    }
  });

  it("bündelt alle sichtbaren Abschnittshinweise im einzigen Seitenhinweis", async () => {
    const today = calendarDateForInstant(
      new Date().toISOString(),
      "Europe/Berlin",
    )!;
    const revisitTask = makeTask({
      id: 2,
      title: "Leiter zurückbringen",
      blocked: true,
      executable: false,
      scheduledDate: today,
      revisitAt: newDateOnlyRevisitAt(today, "Europe/Berlin"),
      externalWait: {
        waitingFor: "Rückmeldung der Nachbarn",
        revisitDate: today,
      },
      nextBlockerAttentionDate: today,
    });
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      revisit: [revisitTask],
    });
    renderWithProviders(<TodayPage />);

    expect(await screen.findByText("Wiedervorlage")).toBeInTheDocument();
    const revisitHint =
      "Heute erneut entscheiden: angehen, planen oder zurückstellen.";
    expect(screen.queryByText(revisitHint)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Hinweise zu dieser Seite/ })).not.toBeInTheDocument();
    expect(screen.getByText("Leiter zurückbringen")).toBeInTheDocument();
    expect(screen.getByText("Wiedervorlage: heute")).toBeInTheDocument();
    // The normal blocked lock indicator from TaskRow must still show up.
    expect(screen.getByLabelText("Blockiert durch")).toBeInTheDocument();
  });

  it("blendet den Wiedervorlage-Abschnitt aus, wenn nichts wieder anzusehen ist", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      dueToday: [makeTask({ id: 3, title: "Etwas anderes" })],
    });
    renderWithProviders(<TodayPage />);

    await screen.findByText("Etwas anderes");
    expect(screen.queryByText("Wiedervorlage")).not.toBeInTheDocument();
  });

  it("zeigt heute erledigte Aufgaben zunächst zugeklappt zur möglichen Reaktivierung", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      completedToday: [
        makeTask({
          id: 8,
          title: "Barbara anrufen",
          status: "done",
          completedAt: "2026-09-16T16:28:53.000Z",
        }),
      ],
    });
    renderWithProviders(<TodayPage />);

    const summary = await screen.findByText("Heute erledigt (1)");
    const details = summary.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(screen.getByText("Barbara anrufen")).not.toBeVisible();

    await userEvent.click(summary);
    expect(screen.getByText("Barbara anrufen")).toBeVisible();
  });

  it("zeigt machbare Aufgaben ohne Termin als standardmäßig geöffneten Nebenabschnitt, wenn es die einzige Arbeitsgruppe ist", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      unscheduled: [
        makeTask({ id: 4, title: "Keller aufräumen", scheduledDate: null }),
      ],
    });
    renderWithProviders(<TodayPage />);

    const heading = await screen.findByText("Weitere machbare Aufgaben (1)");
    expect(screen.queryByText(/Nach rechts wischen:/)).not.toBeInTheDocument();
    expect(heading.closest("details")).toHaveAttribute("open");
    expect(screen.getByText("Keller aufräumen")).toBeVisible();
  });

  it("folds available work when foreground attention exists and emphasizes real deadlines", async () => {
    const today = "2026-08-25";
    vi.mocked(browserCalendarDate).mockReturnValueOnce(today);
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      dueToday: [makeTask({
        id: 5,
        title: "Heute erledigen",
        dueDate: today,
      })],
      unscheduled: [makeTask({ id: 6, title: "Ohne Termin" })],
      projects: [
        {
          project: makeProject({
            id: 88,
            title: "Heute-Projekt",
            dueDate: "2026-08-25",
          }),
          qualification: "due",
          attentionBucket: "dueToday",
          nextAction: null,
          nextActionContextAvailability: null,
          additionalNextActions: [],
          stuck: null,
        },
      ],
    });
    const { container } = renderWithProviders(<TodayPage />);

    await screen.findByText("Heute erledigen");
    const additional = screen
      .getByText("Weitere machbare Aufgaben (1)")
      .closest("details");
    expect(additional).not.toHaveAttribute("open");
    expect(container.querySelector(".task-row-attention-urgent")).toBeInTheDocument();
    expect(container.querySelector(".task-row-attention-neutral")).toBeInTheDocument();
    expect(
      container.querySelector(".project-agenda-row--due-today"),
    ).toBeInTheDocument();
  });

  it("emphasizes deadline urgency and importance without changing Today section precedence", async () => {
    const today = "2026-08-25";
    vi.mocked(browserCalendarDate).mockReturnValueOnce(today);
    const overdue = addIsoCalendarDays(today, -1);
    const soon = addIsoCalendarDays(today, 3);
    const far = addIsoCalendarDays(today, 4);
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      overdue: [makeTask({ id: 5011, title: "Important overdue", dueDate: overdue, priority: 1 })],
      dueToday: [makeTask({ id: 5012, title: "Unknown today", dueDate: today })],
      planned: [
        makeTask({ id: 5013, title: "Important planned", priority: 2 }),
        makeTask({ id: 5014, title: "Planned with near deadline", dueDate: soon }),
      ],
      revisit: [makeTask({ id: 5015, title: "Important revisit", priority: 2, revisitAt: `${today}T06:00:00.000Z` })],
      dueSoon: [makeTask({ id: 5016, title: "Normal due soon", dueDate: soon, priority: 3 })],
      unscheduled: [
        makeTask({ id: 5017, title: "Far deadline", dueDate: far, priority: 5 }),
      ],
    });
    const { container } = renderWithProviders(<TodayPage />);

    await screen.findByText("Important overdue");

    expect(container.querySelector('[data-workitem-id="5011"]')).toHaveClass("task-row-attention-important-urgent");
    expect(container.querySelector('[data-workitem-id="5012"]')).toHaveClass("task-row-attention-urgent");
    expect(container.querySelector('[data-workitem-id="5013"]')).toHaveClass("task-row-attention-important");
    expect(container.querySelector('[data-workitem-id="5014"]')).toHaveClass("task-row-attention-urgent");
    expect(container.querySelector('[data-workitem-id="5015"]')).toHaveClass("task-row-attention-important");
    expect(container.querySelector('[data-workitem-id="5016"]')).toHaveClass("task-row-attention-urgent");
    expect(container.querySelector('[data-workitem-id="5017"]')).not.toHaveClass("task-row-attention-urgent");
    expect(screen.getByText("Wichtig · dringend")).toBeInTheDocument();
    expect(screen.getAllByText("Dringend").length).toBeGreaterThan(1);
    expect(screen.getAllByText("Wichtig").length).toBeGreaterThan(1);
    expect(screen.getByRole("button", { name: "Important overdue — Wichtig · dringend" })).toBeInTheDocument();

    const sectionTitles = [...container.querySelectorAll(".section-title")].map((node) => node.textContent);
    expect(sectionTitles.indexOf("Überfällig")).toBeLessThan(sectionTitles.indexOf("Heute fällig"));
    expect(sectionTitles.indexOf("Heute fällig")).toBeLessThan(sectionTitles.indexOf("Für heute geplant"));
    expect(sectionTitles.indexOf("Für heute geplant")).toBeLessThan(sectionTitles.indexOf("Wiedervorlage"));
    expect(sectionTitles.indexOf("Wiedervorlage")).toBeLessThan(sectionTitles.indexOf("Bald fällig"));
  });

  it("quiets only executable low-priority rows, including nested rows", async () => {
    vi.mocked(browserCalendarDate).mockReturnValueOnce("2026-08-25");
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      planned: [
        makeTask({
          id: 5101, title: "Unknown parent", priority: null,
          children: [
            makeTask({ id: 5102, title: "Low child", parentTaskId: 5101, priority: 4 }),
            makeTask({ id: 5103, title: "Blocked child", parentTaskId: 5101, priority: 5, blocked: true, executable: false }),
            makeTask({ id: 5104, title: "Unknown availability", parentTaskId: 5101, priority: 5, effectivelyDeferred: null }),
            makeTask({ id: 5105, title: "Low urgent", parentTaskId: 5101, priority: 5, dueDate: "2026-08-28" }),
            makeTask({ id: 5106, title: "Material", parentTaskId: 5101, priority: 4, kind: "reference" }),
          ],
        }),
        makeTask({ id: 5107, title: "Ordinary", priority: 3 }),
        makeTask({ id: 5108, title: "Parked", priority: 4, status: "someday" }),
      ],
    });
    const { container } = renderWithProviders(<TodayPage />);
    await screen.findByText("Unknown parent");
    const row = (id: number) => container.querySelector(`[data-workitem-id="${id}"]`);
    expect(row(5101)).toHaveClass("task-row-attention-neutral");
    expect(row(5102)).toHaveClass("task-row-attention-low");
    expect(row(5103)).toHaveClass("task-row-attention-neutral");
    expect(row(5104)).toHaveClass("task-row-attention-neutral");
    expect(row(5105)).toHaveClass("task-row-attention-urgent");
    expect(row(5106)).toHaveClass("task-row-reference");
    expect(row(5106)).not.toHaveClass("task-row-attention-low");
    expect(row(5107)).toHaveClass("task-row-attention-neutral");
    expect(row(5108)).toHaveClass("task-row-surface-someday");
    expect(row(5108)).not.toHaveClass("task-row-attention-low");
  });

  it.each([
    ["de", "Weitere wichtige Aufgaben (1)", "Weitere machbare Aufgaben (2)", "Wichtig"],
    ["en", "Other important tasks (1)", "More ready tasks (2)", "Important"],
  ] as const)(
    "surfaces ready important work in %s while keeping its tree and remaining work in the existing disclosure",
    async (locale, importantHeadingLabel, availableHeadingLabel, importantCue) => {
      const today = "2026-08-25";
      vi.mocked(browserCalendarDate).mockReturnValueOnce(today);
      const importantChild = makeTask({
        id: 5022,
        title: "Important eligible child",
        parentTaskId: 5021,
        priority: 2,
      });
      const routineChild = makeTask({
        id: 5023,
        title: "Routine child",
        parentTaskId: 5021,
        priority: 3,
      });
      const candidateTree = makeTask({
        id: 5021,
        title: "Candidate parent",
        priority: null,
        children: [importantChild, routineChild],
      });
      const routine = makeTask({ id: 5024, title: "Routine ready task", priority: null });
      const blockedChild = makeTask({
        id: 5027,
        title: "Blocked important child",
        parentTaskId: 5026,
        priority: 1,
        blocked: true,
      });
      const blockedTree = makeTask({
        id: 5026,
        title: "Blocked tree",
        children: [blockedChild],
      });
      mockedApi.getAgenda.mockResolvedValue({
        ...makeEmptyAgenda(),
        dueToday: [makeTask({
          id: 5025,
          title: "Deadline attention",
          dueDate: today,
        })],
        unscheduled: [candidateTree, routine, blockedTree],
      });
      const { container } = renderWithProviders(<TodayPage />, { locale });

      const importantHeading = await screen.findByText(importantHeadingLabel);
      expect(screen.getByText("Candidate parent")).toBeVisible();
      expect(screen.getByText("Important eligible child")).toBeVisible();
      expect(screen.getByText("Routine child")).toBeVisible();
      expect(
        screen.getByRole("button", {
          name: `Important eligible child — ${importantCue}`,
        }),
      ).toBeVisible();
      expect(importantHeading.closest(".section")).toContainElement(
        container.querySelector('[data-workitem-id="5021"]'),
      );
      expect(container.querySelectorAll('[data-workitem-id="5021"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-workitem-id="5022"]')).toHaveLength(1);

      const available = screen.getByText(availableHeadingLabel).closest("details");
      expect(available).not.toHaveAttribute("open");
      await userEvent.click(available!.querySelector("summary")!);
      expect(screen.getByText("Routine ready task")).toBeVisible();
      expect(screen.getByText("Blocked tree")).toBeVisible();
      expect(container.querySelectorAll('[data-workitem-id="5024"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-workitem-id="5026"]')).toHaveLength(1);
    },
  );

  it("zeigt keinen eigenen Projekte-Abschnitt mehr in der Heute-Ansicht", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      projects: [
        {
          project: makeProject({
            id: 77,
            title: "Umzug organisieren",
            dueDate: "2026-09-01",
          }),
          qualification: "due",
          attentionBucket: "dueSoon",
          nextAction: makeTask({ title: "Transporter reservieren" }),
          nextActionContextAvailability: null,
          additionalNextActions: [],
          stuck: null,
        },
      ],
    });
    renderWithProviders(<TodayPage />);

    await screen.findByRole("link", { name: "Umzug organisieren" });
    expect(
      screen.queryByRole("heading", { name: "Projekte" }),
    ).not.toBeInTheDocument();
    // The Next Action must never be duplicated inside the project row.
    expect(
      screen.queryByText(/Transporter reservieren/),
    ).not.toBeInTheDocument();
  });

  it("zeigt ein heute fälliges Projekt unter der Überschrift 'Heute fällig'", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      dueToday: [makeTask({ id: 1, title: "Fällige Aufgabe" })],
      projects: [
        {
          project: makeProject({
            id: 78,
            title: "Heute fälliges Projekt",
            dueDate: "2026-08-25",
          }),
          qualification: "due",
          attentionBucket: "dueToday",
          nextAction: null,
          nextActionContextAvailability: null,
          additionalNextActions: [],
          stuck: null,
        },
      ],
    });
    renderWithProviders(<TodayPage />);

    const projectLink = await screen.findByRole("link", {
      name: "Heute fälliges Projekt",
    });
    const section = projectLink.closest(".section");
    expect(section).not.toBeNull();
    expect(
      within(section as HTMLElement).getByText("Heute fällig"),
    ).toBeInTheDocument();
  });

  it("zeigt ein bald fälliges Projekt unter der Überschrift 'Bald fällig'", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      projects: [
        {
          project: makeProject({
            id: 79,
            title: "Bald fälliges Projekt",
            dueDate: "2026-08-28",
          }),
          qualification: "due",
          attentionBucket: "dueSoon",
          nextAction: null,
          nextActionContextAvailability: null,
          additionalNextActions: [],
          stuck: null,
        },
      ],
    });
    renderWithProviders(<TodayPage />);

    const projectLink = await screen.findByRole("link", {
      name: "Bald fälliges Projekt",
    });
    const section = projectLink.closest(".section");
    expect(
      within(section as HTMLElement).getByText("Bald fällig"),
    ).toBeInTheDocument();
  });

  it("zeigt ein überfälliges Projekt unter der Überschrift 'Überfällig'", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      projects: [
        {
          project: makeProject({
            id: 80,
            title: "Überfälliges Projekt",
            dueDate: "2026-08-01",
          }),
          qualification: "due",
          attentionBucket: "overdue",
          nextAction: null,
          nextActionContextAvailability: null,
          additionalNextActions: [],
          stuck: null,
        },
      ],
    });
    renderWithProviders(<TodayPage />);

    const projectLink = await screen.findByRole("link", {
      name: "Überfälliges Projekt",
    });
    const section = projectLink.closest(".section");
    expect(
      within(section as HTMLElement).getByText("Überfällig"),
    ).toBeInTheDocument();
  });

  it("zeigt ein geplantes Projekt unter derselben Überschrift wie geplante Aufgaben", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      planned: [makeTask({ id: 2, title: "Geplante Aufgabe" })],
      projects: [
        {
          project: makeProject({
            id: 81,
            title: "Geplantes Projekt",
            scheduledDate: "2026-08-20",
          }),
          qualification: "scheduled",
          attentionBucket: "planned",
          nextAction: null,
          nextActionContextAvailability: null,
          additionalNextActions: [],
          stuck: null,
        },
      ],
    });
    renderWithProviders(<TodayPage />);

    const projectLink = await screen.findByRole("link", {
      name: "Geplantes Projekt",
    });
    const section = projectLink.closest(".section");
    expect(
      within(section as HTMLElement).getByText("Für heute geplant"),
    ).toBeInTheDocument();
    expect(
      within(section as HTMLElement).getByText("Geplante Aufgabe"),
    ).toBeInTheDocument();
  });

  it("zeigt weiterhin den kompakten Hinweis für ein blockiertes Projekt", async () => {
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      projects: [
        {
          project: makeProject({
            id: 82,
            title: "Blockiertes Projekt",
            dueDate: "2026-08-01",
          }),
          qualification: "due",
          attentionBucket: "overdue",
          nextAction: null,
          nextActionContextAvailability: null,
          additionalNextActions: [],
          stuck: { reason: "blocked_without_clear_path" },
        },
      ],
    });
    renderWithProviders(<TodayPage />);

    await screen.findByRole("link", { name: "Blockiertes Projekt" });
    expect(
      screen.getByText(/Prüfe die konkret blockierenden Voraussetzungen/),
    ).toBeInTheDocument();
  });

  it("fragt die Agenda ausschließlich für die aktuell ausgewählte Identität ab", async () => {
    window.localStorage.setItem("machbar:identity-member-id", "1");
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    renderWithProviders(<TodayPage />);

    // Once the member list has resolved and confirmed the stored id, the
    // agenda must be requested for exactly that member — never a
    // different/other member's id (only a transient `null` may precede it,
    // while identity is still resolving on first mount).
    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenCalledWith(1, "mine", expect.any(String)),
    );
    for (const [memberId, scope] of mockedApi.getAgenda.mock.calls) {
      expect(memberId === null || memberId === 1).toBe(true);
      expect(scope).toBe("mine");
    }
  });

  it("bleibt sicher, wenn (noch) keine Identität ausgewählt ist", async () => {
    // No stored identity and an empty member list -> currentMemberId stays
    // null. The page must render without throwing and simply request the
    // agenda unscoped (shared/unassigned tasks still come back from the
    // backend), rather than guessing at another member's id.
    mockedApi.getMembers.mockResolvedValue([]);
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    renderWithProviders(<TodayPage />);

    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenCalledWith(null, "mine", expect.any(String)),
    );
  });

  it("lädt die Agenda automatisch neu, wenn die ausgewählte Identität wechselt", async () => {
    mockedApi.getMembers.mockResolvedValue([
      makeMember({ id: 1, name: "Mira" }),
      makeMember({ id: 2, name: "Jonas" }),
    ]);
    mockedApi.getAgenda.mockResolvedValue(makeEmptyAgenda());
    renderWithProviders(
      <>
        <IdentitySelector />
        <TodayPage />
      </>,
    );

    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenCalledWith(null, "mine", expect.any(String)),
    );
    const initialCalls = mockedApi.getAgenda.mock.calls.length;

    const option = await screen.findByRole("option", { name: /Jonas/ });
    await userEvent.click(option);

    await waitFor(() =>
      expect(mockedApi.getAgenda).toHaveBeenCalledWith(2, "mine", expect.any(String)),
    );
    expect(mockedApi.getAgenda.mock.calls.length).toBeGreaterThan(initialCalls);
    // The last call must reflect only the newly selected member — the
    // previous member's id must never be requested again after switching.
    expect(mockedApi.getAgenda.mock.calls.at(-1)).toEqual([2, "mine", expect.any(String)]);
  });

  it("renders task subtrees compactly, hiding terminal descendants behind an inline summary", async () => {
    const doneChild = makeTask({
      id: 401,
      title: "Erledigter Nachkomme",
      status: "done",
      priority: 1,
      dueDate: "2026-08-25",
    });
    const openChild = makeTask({
      id: 402,
      title: "Offener Nachkomme",
      status: "actionable",
    });
    mockedApi.getAgenda.mockResolvedValue({
      ...makeEmptyAgenda(),
      dueToday: [
        makeTask({
          id: 400,
          title: "Wurzelaufgabe",
          status: "actionable",
          children: [doneChild, openChild],
        }),
      ],
    });
    renderWithProviders(<TodayPage />);

    await screen.findByText("Wurzelaufgabe");
    expect(await screen.findByText("Offener Nachkomme")).toBeInTheDocument();
    // Compact Today presentation hides done/cancelled descendants by
    // default, behind a "N erledigt anzeigen" affordance.
    expect(screen.queryByText("Erledigter Nachkomme")).not.toBeInTheDocument();
    const toggle = await screen.findByRole("button", {
      name: "1 erledigt anzeigen",
    });
    await userEvent.click(toggle);
    expect(await screen.findByText("Erledigter Nachkomme")).toBeInTheDocument();
    const done = screen.getByRole("button", { name: "Erledigter Nachkomme" }).closest(".task-row");
    expect(done).toHaveClass("task-row-surface-done");
    expect(done?.className).not.toContain("task-row-attention-");
  });
});
