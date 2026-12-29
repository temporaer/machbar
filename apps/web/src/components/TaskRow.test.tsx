import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "../test/testUtils";
import { TaskOutline } from "./TaskOutline";
import { TaskDetailSheet } from "./TaskDetailSheet";
import { TaskWorkflowHost } from "./TaskWorkflowHost";
import { api } from "../lib/api";
import {
  makeMember,
  makePhysicalContext,
  makeTag,
  makeTask,
} from "../test/fixtures";
import { resolveScheduleShortcut } from "./ScheduleShortcuts";
import { SWIPE_COACH_STORAGE_KEY } from "../lib/swipeCoach";
import { useTaskDetail } from "../lib/taskDetailContext";

vi.mock("../lib/api", () => ({
  api: {
    getMembers: vi.fn(),
    getTags: vi.fn(),
    getTask: vi.fn(),
    completeTask: vi.fn(),
    cancelTask: vi.fn(),
    reopenTask: vi.fn(),
    clarifyTask: vi.fn(),
    followUpExternalWait: vi.fn(),
    updateTask: vi.fn(),
    createTaskSuccessor: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);
const STORAGE_KEY = "machbar:primary-swipe-action";
const IDENTITY_STORAGE_KEY = "machbar:identity-member-id";

function mockPointer(coarse: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === "(pointer: coarse)" && coarse,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

/** Simulates a horizontal drag past the swipe threshold and releases it. */
function swipe(container: HTMLElement, deltaX: number) {
  const content = container.querySelector(".task-row-content") as HTMLElement;
  fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
  fireEvent.pointerMove(content, { clientX: deltaX, pointerId: 1 });
  fireEvent.pointerUp(content, { clientX: deltaX, pointerId: 1 });
}

function OpenTaskProbe() {
  const { openTaskId } = useTaskDetail();
  return <span data-testid="open-task">{openTaskId ?? "none"}</span>;
}

describe("TaskRow – one-time swipe coach", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockPointer(true);
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1 })]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("previews only one row and cancels without acting when the row is touched", async () => {
    const { container } = renderWithProviders(
      <TaskOutline
        tasks={[
          makeTask({ id: 201, title: "Erste Aufgabe" }),
          makeTask({ id: 202, title: "Zweite Aufgabe" }),
        ]}
        emptyMessage="Nichts da"
      />,
    );

    const hint = await screen.findByText(/Wischen: rechts „Erledigt“, links mehr/);
    expect(screen.getAllByText(/Wischen: rechts/)).toHaveLength(1);
    expect(container.querySelectorAll(".swipe-coach-preview")).toHaveLength(1);

    const coachedRow = hint.closest(".task-row")!;
    const content = coachedRow.querySelector(".task-row-content")!;
    fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });

    await waitFor(() => expect(hint).not.toBeInTheDocument());
    expect(window.localStorage.getItem(SWIPE_COACH_STORAGE_KEY)).toBe("seen");
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("does not mark the touch lesson seen when a mouse clicks on a hybrid device", async () => {
    const { container } = renderWithProviders(
      <TaskOutline
        tasks={[makeTask({ id: 203, title: "Desktop-Aufgabe" })]}
        emptyMessage="Nichts da"
      />,
    );
    await screen.findByText("Desktop-Aufgabe");
    await screen.findByText(/Wischen: rechts/);

    fireEvent.pointerDown(container.querySelector(".task-row-content")!, {
      clientX: 0,
      pointerId: 1,
      pointerType: "mouse",
    });

    expect(window.localStorage.getItem(SWIPE_COACH_STORAGE_KEY)).toBeNull();
  });
});

describe("TaskRow – primary swipe direction mapping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1 })]);
    mockedApi.completeTask.mockResolvedValue(makeTask());
    mockedApi.cancelTask.mockResolvedValue(makeTask());
    mockedApi.reopenTask.mockResolvedValue(makeTask());
    mockedApi.clarifyTask.mockResolvedValue(makeTask());
    mockedApi.updateTask.mockResolvedValue(makeTask());
  });

  it("swipes right to complete an open task", async () => {
    const task = makeTask({ id: 1, title: "Rechnung bezahlen", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Rechnung bezahlen");

    swipe(container, 100);

    await waitFor(() =>
      expect(mockedApi.completeTask).toHaveBeenCalledWith(
        1,
        "leave_open",
        undefined,
        1,
      ),
    );
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("keeps a short mobile drag below the completion threshold inert", async () => {
    mockPointer(true);
    const { container } = renderWithProviders(
      <TaskOutline tasks={[makeTask({ title: "Kurze Geste" })]} emptyMessage="Nichts da" />,
    );
    await screen.findByText("Kurze Geste");
    swipe(container, 40);
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.reopenTask).not.toHaveBeenCalled();
    expect(container.querySelector(".task-row-lifecycle")).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it.each(["actionable", "done", "cancelled"] as const)(
    "supports the explicit completion button by keyboard for %s tasks",
    async (status) => {
      const task = makeTask({ id: 55, title: "Per Tastatur", status });
      const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
      await screen.findByText("Per Tastatur");
      const button = container.querySelector<HTMLButtonElement>("button.task-row-checkbox")!;
      button.focus();
      await userEvent.keyboard("{Enter}");
      await waitFor(() => {
        if (status === "actionable") expect(mockedApi.completeTask).toHaveBeenCalledWith(55, "leave_open", undefined, 1);
        else expect(mockedApi.reopenTask).toHaveBeenCalledWith(55, 1);
      });
    },
  );

  it("suppresses the click after a real swipe, then lets the next tap open details", async () => {
    const task = makeTask({ id: 16, title: "Wischen statt öffnen", status: "actionable" });
    const { container } = renderWithProviders(
      <>
        <TaskOutline tasks={[task]} emptyMessage="Nichts da" />
        <OpenTaskProbe />
      </>,
    );
    await screen.findByText("Wischen statt öffnen");
    const content = container.querySelector(".task-row-content") as HTMLElement;
    const main = container.querySelector(".task-row-main") as HTMLElement;

    swipe(container, -100);
    fireEvent.click(main, { detail: 1 });
    expect(screen.getByTestId("open-task")).toHaveTextContent("none");

    fireEvent.pointerDown(content, { clientX: 20, pointerId: 2 });
    fireEvent.pointerUp(content, { clientX: 20, pointerId: 2 });
    fireEvent.click(main);
    expect(screen.getByTestId("open-task")).toHaveTextContent("16");
  });

  it("cancels an in-progress swipe without running either action", async () => {
    const task = makeTask({ id: 17, title: "Abgebrochene Geste", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Abgebrochene Geste");
    const content = container.querySelector(".task-row-content") as HTMLElement;

    fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(content, { clientX: 100, pointerId: 1 });
    fireEvent.pointerCancel(content, { pointerId: 1 });

    expect(content.style.transform).toBe("");
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.cancelTask).not.toHaveBeenCalled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("clarifies a captured task before it can be completed", async () => {
    const task = makeTask({
      id: 13,
      title: "Nächsten Schritt klären",
      status: "captured",
      needsClarification: true,
    });
    mockedApi.clarifyTask.mockResolvedValue({
      ...task,
      revision: 2,
      needsClarification: false,
    });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );
    await screen.findByText("Nächsten Schritt klären");

    expect(container.querySelector(".task-row-state-captured")).toHaveTextContent("Erfasst");
    swipe(container, 100);

    await waitFor(() =>
      expect(mockedApi.clarifyTask).toHaveBeenCalledWith(13, 1),
    );
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("announces Machbar while a captured task is swiped right", async () => {
    const task = makeTask({
      id: 14,
      title: "Ungeklärte Aufgabe",
      status: "captured",
      needsClarification: true,
    });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );
    await screen.findByText("Ungeklärte Aufgabe");

    const content = container.querySelector(".task-row-content") as HTMLElement;
    fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(content, { clientX: 80, pointerId: 1 });

    expect(container.querySelector(".task-row-swipe-bg.complete")).toHaveTextContent("Machbar");
  });

  it("switches the swipe reveal to a status label once the drag crosses the deep threshold", async () => {
    const task = makeTask({ id: 18, title: "Tiefe Wischgeste", status: "actionable" });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );
    await screen.findByText("Tiefe Wischgeste");
    const content = container.querySelector(".task-row-content") as HTMLElement;

    fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(content, { clientX: 100, pointerId: 1 });
    const bg = container.querySelector(".task-row-swipe-bg.complete") as HTMLElement;
    expect(bg).not.toHaveClass("deep");
    expect(bg).not.toHaveTextContent("Status");

    fireEvent.pointerMove(content, { clientX: 140, pointerId: 1 });
    expect(bg).toHaveClass("deep");
    expect(bg).toHaveTextContent("Status");

    fireEvent.pointerUp(content, { clientX: 140, pointerId: 1 });
    expect(container.querySelector(".task-row-lifecycle")).toBeInTheDocument();
  });


  it("can swipe a server-confirmed completed row to reopen it", async () => {
    const task = makeTask({ id: 9, title: "Status direkt wechseln", status: "actionable" });
    const completed = makeTask({ ...task, status: "done", revision: 2 });
    mockedApi.completeTask.mockResolvedValue(completed);
    mockedApi.reopenTask.mockResolvedValue({ ...task, revision: 3 });
    const { container, rerender } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );
    await screen.findByText("Status direkt wechseln");

    swipe(container, 100);
    await waitFor(() =>
      expect(mockedApi.completeTask).toHaveBeenCalledWith(
        9,
        "leave_open",
        undefined,
        1,
      ),
    );
    rerender(<TaskOutline tasks={[completed]} emptyMessage="Nichts da" />);

    swipe(container, 100);
    await waitFor(() =>
      expect(mockedApi.reopenTask).toHaveBeenCalledWith(9, 2),
    );
  });

  it.each(["someday", "cancel", "complete", "invalid"])(
    "ignores the retired '%s' preference and completes an open task",
    async (stored) => {
      window.localStorage.setItem(STORAGE_KEY, stored);
      const task = makeTask({ id: 3, title: "Bücher sortieren", status: "actionable" });
      const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
      await screen.findByText("Bücher sortieren");
      swipe(container, 100);
      await waitFor(() => expect(mockedApi.completeTask).toHaveBeenCalledWith(3, "leave_open", undefined, 1));
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
      expect(mockedApi.cancelTask).not.toHaveBeenCalled();
      expect(window.localStorage.getItem(STORAGE_KEY)).toBe(stored);
    },
  );

  it("renders phone numbers and email addresses in notes as actionable links", async () => {
    const task = makeTask({
      id: 12,
      title: "Sekretariat kontaktieren",
      notes: "Tel. 072194390-387 oder schule@example.de",
    });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);

    expect(await screen.findByRole("link", { name: "072194390-387" })).toHaveAttribute(
      "href",
      "tel:072194390-387",
    );
    expect(screen.getByRole("link", { name: "schule@example.de" })).toHaveAttribute(
      "href",
      "mailto:schule@example.de",
    );
  });


  it.each(["someday", "cancel", "complete"] as const)(
    "always reopens an already done task via the primary swipe, regardless of the '%s' setting",
    async (configured) => {
      window.localStorage.setItem(STORAGE_KEY, configured);
      const task = makeTask({ id: 5, title: "Erledigte Aufgabe", status: "done" });
      const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
      await screen.findByText("Erledigte Aufgabe");

      swipe(container, 100);

      await waitFor(() =>
        expect(mockedApi.reopenTask).toHaveBeenCalledWith(5, 1),
      );
      expect(mockedApi.updateTask).not.toHaveBeenCalled();
      expect(mockedApi.cancelTask).not.toHaveBeenCalled();
    },
  );

  it("always reopens an already cancelled task via the primary swipe", async () => {
    window.localStorage.setItem(STORAGE_KEY, "someday");
    const task = makeTask({ id: 6, title: "Verworfene Aufgabe", status: "cancelled" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Verworfene Aufgabe");

    swipe(container, 100);

    await waitFor(() =>
      expect(mockedApi.reopenTask).toHaveBeenCalledWith(6, 1),
    );
  });

  it("reveals direct planning, step-entry, and move actions on the opposite swipe direction", async () => {
    const task = makeTask({ id: 7, title: "Projektplan", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Projektplan");

    swipe(container, -100);

    const rail = screen.getByRole("group", { name: "Weitere Aktionen" });
    expect(within(rail).getByRole("button", { name: "Planen" })).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "In kleinere Schritte aufteilen" })).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Warten auf" })).toBeInTheDocument();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.cancelTask).not.toHaveBeenCalled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("also reveals the fixed rail via the explicit ⋯ button (non-gesture access)", async () => {
    const task = makeTask({ id: 8, title: "Steuerunterlagen", status: "actionable" });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Steuerunterlagen");

    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));

    expect(screen.getByRole("button", { name: "Planen" })).toBeInTheDocument();
  });

  it.each(["captured", "actionable", "someday"] as const)("acknowledges clarification from the %s rail without AI or completing the task", async (status) => {
    const task = makeTask({ id: 208, status, needsClarification: true, clarificationRevisitDate: "2026-10-20", scheduledDate: "2026-10-21" });
    const resolvedStatus = status === "captured" ? "actionable" : status;
    const confirmed = { ...task, revision: 2, status: resolvedStatus, needsClarification: false, clarificationRevisitDate: null };
    mockedApi.clarifyTask.mockResolvedValue(confirmed);
    const { container, rerender } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    const kebab = screen.getByRole("button", { name: "Weitere Aktionen" });
    await userEvent.click(kebab);
    await userEvent.click(screen.getByRole("button", { name: "Jetzt klären" }));
    await waitFor(() => expect(mockedApi.clarifyTask).toHaveBeenCalledWith(task.id, task.revision));
    rerender(<TaskOutline tasks={[confirmed]} emptyMessage="Nichts da" />);
    expect(container.querySelector(".task-row")).toHaveClass(`task-row-surface-${resolvedStatus}`);
    expect(screen.queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
    expect(kebab).toHaveFocus();
    await userEvent.click(kebab);
    expect(screen.queryByRole("button", { name: "Jetzt klären" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockedApi.getTask).not.toHaveBeenCalled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("keeps discussion marking out of the execution rail", async () => {
    renderWithProviders(<TaskOutline tasks={[makeTask({ discussionRequested: true })]} emptyMessage="Nichts da" />);
    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    const rail = screen.getByRole("group", { name: "Weitere Aktionen" });
    expect(within(rail).getAllByRole("button")).toHaveLength(3);
    expect(within(rail).queryByRole("button", { name: /Besprechung/ })).not.toBeInTheDocument();
  });

  it("renders one row of planning, splitting and waiting interventions", async () => {
    const task = makeTask({ id: 10, title: "Kompakte Aktionen", status: "actionable", projectId: 2 });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Kompakte Aktionen");

    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));

    const rail = screen.getByRole("group", { name: "Weitere Aktionen" });
    for (const name of ["Planen", "In kleinere Schritte aufteilen", "Warten auf"]) {
      const button = within(rail).getByRole("button", { name });
      expect(button).toHaveClass("btn", "btn-sm");
      expect(button.textContent).not.toBe("");
    }
    const mainGrid = rail.querySelector(".rail-main-grid");
    expect(mainGrid).toHaveClass("rail-main-grid");
    expect(mainGrid?.querySelectorAll("button")).toHaveLength(3);
    expect(mainGrid).toHaveStyle({
      gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    });
    // There is no separate overflow grid and no generic detail action.
    expect(screen.queryByRole("group", { name: "Mehr …" })).not.toBeInTheDocument();
  });

  it("offers follow-up and planning for external waits", async () => {
    const task = makeTask({
      id: 103,
      title: "Auf Antwort warten",
      status: "actionable",
      externalWait: { waitingFor: "Amt", revisitDate: null },
    });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Auf Antwort warten");
    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));

    const rail = screen.getByRole("group", { name: "Weitere Aktionen" });
    expect(
      within(rail.querySelector(".rail-main-grid")!).getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Nachhaken", "Planen"]);
    expect(within(rail).queryByRole("button", { name: "Für Besprechung vormerken" })).not.toBeInTheDocument();
    expect(within(rail).queryByRole("button", { name: "Erledigt" })).not.toBeInTheDocument();
    expect(within(rail).queryByRole("button", { name: "Später" })).not.toBeInTheDocument();
  });

  it("offers clarification, clarification deferral and structure for captured tasks", async () => {
    const task = makeTask({ id: 101, title: "Unklarer Eingang", status: "captured" });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Unklarer Eingang");
    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));

    const rail = screen.getByRole("group", { name: "Weitere Aktionen" });
    for (const name of ["Jetzt klären", "Später klären", "Struktur bearbeiten"]) {
      expect(within(rail).getByRole("button", { name })).toBeInTheDocument();
    }
    expect(within(rail).queryByRole("button", { name: "Erledigt" })).not.toBeInTheDocument();
    expect(within(rail).queryByRole("button", { name: "Machbar" })).not.toBeInTheDocument();
  });

  it("does not invent workflow interventions for reference items", async () => {
    const task = makeTask({
      id: 102,
      title: "Öffnungszeiten",
      kind: "reference",
      status: "captured",
    });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Öffnungszeiten");
    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));

    const rail = screen.getByRole("group", { name: "Weitere Aktionen" });
    expect(within(rail).queryAllByRole("button")).toHaveLength(0);
    expect(within(rail).getByRole("status")).toHaveTextContent("Details per Antippen");
    expect(within(rail).queryByRole("button", { name: "Erledigt" })).not.toBeInTheDocument();
  });

  it("keeps task details on the row tap rather than adding a generic rail button", async () => {
    const task = makeTask({ id: 11, title: "Angebot einholen", status: "actionable" });
    renderWithProviders(
      <div>
        <TaskOutline tasks={[task]} emptyMessage="Nichts da" />
        <OpenTaskProbe />
      </div>,
    );
    await screen.findByText("Angebot einholen");

    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    const rail = screen.getByRole("group", { name: "Weitere Aktionen" });
    expect(within(rail).queryByRole("button", { name: "Mehr" })).not.toBeInTheDocument();
    expect(screen.getByTestId("open-task")).toHaveTextContent("none");
  });

  it("opens the unified planning workflow from the 'Planung' rail button", async () => {
    const task = makeTask({ id: 9, title: "Kurz aufschieben", status: "actionable" });
    mockedApi.getTask.mockResolvedValue(task);
    renderWithProviders(
      <div>
        <TaskOutline tasks={[task]} emptyMessage="Nichts da" />
        <TaskWorkflowHost />
      </div>,
    );
    await screen.findByText("Kurz aufschieben");

    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    await userEvent.click(screen.getByRole("button", { name: "Planen" }));

    expect(
      await screen.findByRole("dialog", { name: "Planung" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "In einer Weile" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "+ Erst wieder anzeigen ab" }));
    expect(screen.getByRole("button", { name: "In einer Weile" })).toBeInTheDocument();
  });

  it("keeps the unified planning workflow available from the same rail command", async () => {
    const task = makeTask({ id: 19, title: "Struktur ändern", status: "actionable", projectId: 2 });
    mockedApi.getTask.mockResolvedValue(task);
    renderWithProviders(
      <div>
        <TaskOutline tasks={[task]} emptyMessage="Nichts da" />
        <TaskWorkflowHost />
      </div>,
    );
    await screen.findByText("Struktur ändern");

    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    await userEvent.click(screen.getByRole("button", { name: "Planen" }));

    const dialog = await screen.findByRole("dialog", { name: "Planung" });
    expect(within(dialog).getByLabelText("Geplant für")).toBeInTheDocument();
  });

  it("offers positional insertion in the organizable task rail and keeps closed rows compact", async () => {
    const task = makeTask({
      id: 11,
      title: "Angebot einholen",
      status: "actionable",
      projectId: 2,
    });
    mockedApi.createTaskSuccessor.mockResolvedValue(
      makeTask({ id: 12, title: "Termin vereinbaren", projectId: 2 }),
    );
    mockedApi.getTask.mockResolvedValue(task);
    const { container } = renderWithProviders(
      <div>
        <TaskOutline tasks={[task]} emptyMessage="Nichts da" organizable />
        <TaskWorkflowHost />
      </div>,
    );
    await screen.findByText("Angebot einholen");

    expect(container.querySelector(".task-row-successor-slot")).toBeNull();
    expect(container.querySelector(".task-row-add-successor")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));

    const rail = screen.getByRole("group", { name: "Weitere Aktionen" });
    expect(within(rail).getByRole("button", { name: "Planen" })).toBeVisible();
    const insert = screen.getByRole("button", { name: "Aufgabe danach einfügen" });
    expect(insert).toBeVisible();
    await userEvent.click(insert);

    const row = container.querySelector('[data-workitem-id="11"]')!;
    const composerSlot = row.nextElementSibling;
    expect(composerSlot).toHaveClass("task-row-successor-slot");
    expect(row.parentElement).toBe(composerSlot?.parentElement);
    expect(screen.queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
    const input = screen.getByPlaceholderText("Nächster Schritt");
    expect(input).toHaveFocus();
    await userEvent.type(input, "Termin vereinbaren");
    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));

    await waitFor(() =>
      expect(mockedApi.createTaskSuccessor).toHaveBeenCalledTimes(1),
    );
    expect(mockedApi.createTaskSuccessor).toHaveBeenCalledWith(
      11,
      expect.objectContaining({ title: "Termin vereinbaren" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Weitere Aktionen" })).toHaveFocus(),
    );
  });

  it("inserts after a nested sibling and cancel restores focus without creating", async () => {
    const nested = makeTask({ id: 31, title: "Unteraufgabe", position: 1 });
    const parent = makeTask({
      id: 30,
      title: "Elternaufgabe",
      children: [nested, makeTask({ id: 32, title: "Nächste Unteraufgabe", position: 2 })],
    });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[parent]} emptyMessage="Nichts da" organizable />,
    );
    await screen.findByText("Unteraufgabe");

    const nestedRow = container.querySelector('[data-workitem-id="31"]')!;
    await userEvent.click(within(nestedRow as HTMLElement).getByRole("button", { name: "Weitere Aktionen" }));
    await userEvent.click(screen.getByRole("button", { name: "Aufgabe danach einfügen" }));

    const composerSlot = nestedRow.nextElementSibling;
    expect(composerSlot).toHaveClass("task-row-successor-slot");
    expect(composerSlot?.parentElement).toHaveClass("task-row-children");
    expect(composerSlot?.nextElementSibling).toHaveAttribute("data-workitem-id", "32");
    expect(screen.getByPlaceholderText("Nächster Schritt")).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(container.querySelector(".task-row-successor-slot")).toBeNull();
    expect(mockedApi.createTaskSuccessor).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(within(nestedRow as HTMLElement).getByRole("button", { name: "Weitere Aktionen" })).toHaveFocus(),
    );
  });

  it.each(["done", "cancelled"] as const)(
    "allows positional insertion after a %s task without an empty rail message",
    async (status) => {
      const task = makeTask({ id: 40, title: `Terminal ${status}`, status });
      renderWithProviders(
        <TaskOutline tasks={[task]} emptyMessage="Nichts da" organizable />,
      );
      await screen.findByText(`Terminal ${status}`);

      await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
      expect(document.querySelector(".rail-empty")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Aufgabe danach einfügen" }));
      expect(screen.getByPlaceholderText("Nächster Schritt")).toHaveFocus();
    },
  );

  it("does not show positional insertion in a non-organizable outline", async () => {
    const task = makeTask({ id: 90, title: "Kein Organisieren", status: "actionable" });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Kein Organisieren");
    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));

    expect(
      screen.queryByRole("button", { name: "Aufgabe danach einfügen" }),
    ).not.toBeInTheDocument();
  });
});

describe("TaskRow – calm shared card presentation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockedApi.getMembers.mockResolvedValue([
      makeMember({ id: 1, name: "Mira" }),
      makeMember({ id: 2, name: "Alex" }),
    ]);
    mockedApi.updateTask.mockResolvedValue(makeTask());
  });

  it.each([
    ["de", "Durch Hierarchie zurückgestellt", "Später", "Verfügbarkeit unklar"],
    ["en", "Deferred by hierarchy", "Later", "Availability unknown"],
  ] as const)("presents inherited, explicit, unknown and terminal availability consistently in %s", async (locale, inherited, later, unknown) => {
    const tasks = [
      makeTask({ id: 1001, title: "Inherited", status: "actionable", effectivelyDeferred: true }),
      makeTask({ id: 1002, title: "Explicit", status: "someday", effectivelyDeferred: true }),
      makeTask({ id: 1003, title: "Unknown", status: "actionable", effectivelyDeferred: null }),
      makeTask({ id: 1004, title: "Done", status: "done", effectivelyDeferred: true }),
      makeTask({ id: 1005, title: "Cancelled", status: "cancelled", effectivelyDeferred: null }),
    ];
    const { container } = renderWithProviders(<TaskOutline tasks={tasks} emptyMessage="empty" />, { locale });
    await screen.findByText("Inherited");
    const row = (id: number) => container.querySelector<HTMLElement>(`[data-workitem-id="${id}"]`)!;
    expect(row(1001).querySelector(".task-row-main")).toHaveAttribute("aria-label", `Inherited — ${inherited}`);
    expect(row(1001).querySelector(".task-row-meta")).toHaveTextContent(inherited);
    expect(row(1002).querySelector(".task-row-main")).toHaveAttribute("aria-label", `Explicit — ${later}`);
    expect(within(row(1002)).getAllByText(later)).toHaveLength(1);
    expect(row(1003).querySelector(".task-row-main")).toHaveAttribute("aria-label", `Unknown — ${unknown}`);
    for (const id of [1004, 1005]) {
      expect(row(id).querySelector(".task-row-meta")).not.toHaveTextContent(inherited);
      expect(row(id).querySelector(".task-row-meta")).not.toHaveTextContent(unknown);
      expect(row(id).querySelector(".task-row-main")?.getAttribute("aria-label")).not.toContain(inherited);
      expect(row(id).querySelector(".task-row-main")?.getAttribute("aria-label")).not.toContain(unknown);
    }
  });

  it("uses the title/tag header and omits the routine actionable label", async () => {
    const task = makeTask({
      id: 20,
      title: "Ruhige Aufgabenkarte",
      status: "actionable",
      effectiveTags: [
        makeTag({ id: 1, name: "Anna", kind: "actor" }),
        makeTag({ id: 2, name: "Telefon", kind: "plain" }),
        makeTag({ id: 3, name: "Garten", kind: "area" }),
        makeTag({ id: 4, name: "Draußen", kind: "plain" }),
      ],
    });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );
    await screen.findByText("Ruhige Aufgabenkarte");

    expect(container.querySelector(".task-row")).toHaveClass("task-row-surface-actionable");
    const header = container.querySelector(".task-row-header");
    expect(header).toContainElement(
      screen.getByText("Ruhige Aufgabenkarte"),
    );
    expect(header?.firstElementChild).toHaveClass("task-card-tags");
    expect(container.querySelector(".task-row-main")).toHaveAttribute(
      "aria-label",
      "Ruhige Aufgabenkarte",
    );
    expect(screen.queryByText("Machbar")).not.toBeInTheDocument();

    const tags = screen.getByRole("list", { name: "Tags" });
    expect(within(tags).getByText("Garten")).toBeInTheDocument();
    expect(within(tags).getByText("Draußen")).toBeInTheDocument();
    expect(within(tags).getByLabelText("1 weitere Tags")).toHaveTextContent("+1");
    expect(within(tags).queryByText("Anna")).not.toBeInTheDocument();
    expect(within(tags).queryByText("Telefon")).not.toBeInTheDocument();
  });

  it("shows effective physical contexts as compact card labels", async () => {
    const task = makeTask({
      title: "Paket abholen",
      effectiveContexts: [
        makePhysicalContext({
          externalId: "zone.seligenstadt",
          name: "Seligenstadt",
        }),
      ],
    });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);

    const labels = await screen.findByRole("list", {
      name: "Tags und Kontexte",
    });
    expect(within(labels).getByText("Seligenstadt")).toHaveClass(
      "task-card-tag",
    );
  });

  it("shows checklist progress with an accessible description on the task card", async () => {
    const task = makeTask({
      id: 22,
      title: "Einkauf erledigen",
      notes: "- [x] Milch\n- [ ] Brot\n- Zum Laden gehen",
    });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );

    expect(await screen.findByText("✓1/2")).toBeVisible();
    expect(container.querySelector(".task-row-main")).toHaveAccessibleDescription(
      "Checkliste: 1 von 2 erledigt",
    );
  });

  it.each([
    ["someday", "Später"],
    ["done", "Erledigt"],
    ["cancelled", "Verworfen"],
  ] as const)("keeps the exceptional %s status as quiet metadata", async (status, label) => {
    const task = makeTask({ id: 21, title: `Status ${status}`, status });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );

    expect(await screen.findByText(label)).toHaveClass("task-row-state");
    expect(container.querySelector(".task-row")).toHaveClass(`task-row-surface-${status}`);
  });

  it("labels inherited deferral without changing the stored task status", async () => {
    const task = makeTask({
      id: 25,
      title: "Geerbte Zurückstellung",
      status: "captured",
      effectivelyDeferred: true,
    });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );

    expect(await screen.findByText("Durch Hierarchie zurückgestellt")).toBeVisible();
    expect(container.querySelector(".task-row")).toHaveClass(
      "task-row-surface-captured",
    );
    expect(screen.getByText("Erfasst")).toHaveClass("task-row-state");
  });

  it("does not confirm inherited deferral when task deferral is unknown", async () => {
    const task = makeTask({
      id: 26,
      title: "Unbekannte Zurückstellung",
      status: "actionable",
      effectivelyDeferred: null,
    });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);

    expect(await screen.findByText("Verfügbarkeit unklar")).toBeVisible();
    expect(screen.queryByText("Durch Hierarchie zurückgestellt")).not.toBeInTheDocument();
  });

  it("shows assigned owners as labeled lower-right avatars without owner text", async () => {
    window.localStorage.setItem(IDENTITY_STORAGE_KEY, "1");
    const tasks = [
      makeTask({ id: 22, title: "Meine Aufgabe", effectiveOwnerId: 1 }),
      makeTask({ id: 23, title: "Andere Aufgabe", effectiveOwnerId: 2 }),
      makeTask({ id: 24, title: "Gemeinsame Aufgabe", effectiveOwnerId: null }),
    ];
    renderWithProviders(<TaskOutline tasks={tasks} emptyMessage="Nichts da" />);

    expect(await screen.findByLabelText("Zuweisen: Ich")).toBeInTheDocument();
    expect(screen.getByLabelText("Zuweisen: Alex")).toBeInTheDocument();
    expect(screen.queryByText("Ich")).not.toBeInTheDocument();
    expect(screen.queryByText("Alex")).not.toBeInTheDocument();
    expect(screen.queryByText("Gemeinsam")).not.toBeInTheDocument();
  });

  it("keeps notes in a tertiary region below the header and metadata", async () => {
    const task = makeTask({
      id: 25,
      title: "Mit Notiz",
      notes: "Ruhige Zusatzinformation",
    });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );
    await screen.findByText("Mit Notiz");

    const wrap = container.querySelector(".task-row-main-wrap");
    expect(wrap?.querySelector(".task-row-header")).toBeInTheDocument();
    expect(wrap?.querySelector(".task-row-meta")).toBeInTheDocument();
    expect(wrap?.querySelector(".notes-tail")).toHaveTextContent(
      "Ruhige Zusatzinformation",
    );
  });

  it("shows deferred availability with date and time", async () => {
    const task = makeTask({
      id: 27,
      title: "Erst abends erledigen",
      revisitAt: "2026-09-19T18:00:00.000Z",
    });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);

    await screen.findByText("Erst abends erledigen");
    expect(screen.getByText(/Wiedervorlage: .*20:00/)).toBeInTheDocument();
  });

  it("keeps a long wrapping title complete while tags occupy the upper-right", async () => {
    const title =
      "Sehr lange Aufgabe, die über mehrere Zeilen läuft und unter den Tags wieder die volle Kartenbreite nutzt";
    const task = makeTask({
      id: 26,
      title,
      effectiveTags: [
        makeTag({ id: 31, name: "Haushalt", kind: "area" }),
        makeTag({ id: 32, name: "Unterwegs", kind: "plain" }),
      ],
    });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Nichts da" />,
    );

    const titleElement = await screen.findByText(title);
    const header = container.querySelector(".task-row-header");
    expect(titleElement).toHaveClass("task-row-title");
    expect(header?.firstElementChild).toHaveClass("task-card-tags");
    expect(container.querySelector(".task-row-main")).toHaveAttribute(
      "aria-label",
      title,
    );
  });
});

describe("TaskRow – action chips use focused quick-edit flows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" })]);
    mockedApi.getTags.mockResolvedValue([makeTag({ id: 20 })]);
    mockedApi.updateTask.mockResolvedValue(makeTask());
  });

  function renderOutlineWithDetail(task: ReturnType<typeof makeTask>) {
    mockedApi.getTask.mockResolvedValue(task);
    return renderWithProviders(
      <div>
        <TaskOutline tasks={[task]} emptyMessage="Nichts da" />
        <TaskDetailSheet />
        <TaskWorkflowHost />
      </div>,
    );
  }

  it("opens the owner assignment sheet directly from the row's owner avatar and returns without opening full details", async () => {
    const task = makeTask({
      id: 30,
      title: "Kunde anrufen",
      status: "actionable",
      ownerMemberId: 1,
      ownerInheritanceMode: "explicit",
      effectiveOwnerId: 1,
    });
    renderOutlineWithDetail(task);
    await screen.findByText("Kunde anrufen");

    await userEvent.click(
      screen.getByRole("button", { name: `Zuweisen: Mira` }),
    );

    const group = await screen.findByRole("group", { name: "Zuständig" });
    expect(group.closest(".sheet-backdrop")?.parentElement).toBe(document.body);
    expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument();
    // Tap chips rather than a native <select>.
    expect(within(group).queryByRole("combobox")).not.toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Mira" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await userEvent.click(within(group).getByRole("button", { name: "Gemeinsam" }));
    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(30, {
        ownerMemberId: null,
        ownerInheritanceMode: "none",
        expectedRevision: 1,
      }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([1, 2])("assigns a shared task to member %s through the existing owner picker", async ownerMemberId => {
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" }), makeMember({ id: 2, name: "Alex" })]);
    const task = makeTask({ id: 37, title: "Ohne Zuständigkeit", status: "actionable", effectiveOwnerId: null });
    renderOutlineWithDetail(task);
    const button = await screen.findByRole("button", { name: "Gemeinsam – Zuständigkeit wählen" });
    expect(button.querySelector(".avatar-placeholder")).toBeInTheDocument();
    expect(button.closest(".task-row-content")).toHaveClass("has-owner");
    // A prior incomplete swipe must not swallow a fresh assignment click.
    const row = button.closest(".task-row-content")!;
    fireEvent.pointerDown(row, { pointerType: "touch", clientX: 0, clientY: 40 });
    fireEvent.pointerMove(row, { pointerType: "touch", clientX: 30, clientY: 40 });
    fireEvent.pointerUp(row, { pointerType: "touch", clientX: 30, clientY: 40 });
    fireEvent.pointerDown(button, { pointerType: "touch", clientX: 200, clientY: 40 });
    fireEvent.pointerMove(button, { pointerType: "touch", clientX: 320, clientY: 40 });
    fireEvent.pointerUp(button, { pointerType: "touch" });
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    button.focus();
    await userEvent.keyboard("{Enter}");
    const group = await screen.findByRole("group", { name: "Zuständig" });
    expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument();
    await userEvent.click(within(group).getByRole("button", { name: ownerMemberId === 1 ? "Mira" : "Alex" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledWith(task.id, {
      ownerMemberId, ownerInheritanceMode: "explicit", expectedRevision: task.revision,
    }));
  });

  it("keeps unknown effective owners distinct from shared ownership", async () => {
    renderOutlineWithDetail(makeTask({ id: 38, title: "Unknown owner", effectiveOwnerId: 999 }));
    const button = await screen.findByRole("button", { name: "Zuweisen: Unbekannte Person" });
    expect(button).toHaveTextContent("?");
    expect(screen.queryByRole("button", { name: "Gemeinsam – Zuständigkeit wählen" })).not.toBeInTheDocument();
  });

  it("retains the assignment affordance in compact descendants but not reference rows", async () => {
    const reference = makeTask({ id: 40, title: "Material", kind: "reference", effectiveOwnerId: 1 });
    const child = makeTask({ id: 39, title: "Compact shared", effectiveOwnerId: null });
    const parent = makeTask({ id: 38, title: "Parent", children: [child] });
    const { container } = renderWithProviders(<TaskOutline tasks={[parent, reference]} compactDescendants emptyMessage="Empty" />);
    await screen.findByText("Compact shared");
    const compact = container.querySelector(".task-row-content.compact")!;
    expect(within(compact as HTMLElement).getByRole("button", { name: "Gemeinsam – Zuständigkeit wählen" })).toBeInTheDocument();
    const refRow = screen.getByRole("button", { name: "Material öffnen: Material" }).closest(".task-row-content")!;
    expect(refRow.querySelector(".task-row-owner-avatar")).toBeNull();
    expect(refRow).not.toHaveClass("has-owner");
    expect(refRow.querySelector(".material-card")).toHaveClass("material-card-inline");
    expect(refRow.querySelector(".task-row-toggle")).toBeNull();
  });

  it("can make an inherited effective owner explicit from the owner avatar without changing the person", async () => {
    const task = makeTask({
      id: 35,
      title: "Geerbte Zuständigkeit",
      status: "actionable",
      ownerMemberId: null,
      ownerInheritanceMode: "inherit",
      effectiveOwnerId: 1,
      effectiveOwnerSource: "project",
      inheritedOwnerId: 1,
    });
    renderOutlineWithDetail(task);
    await screen.findByText("Geerbte Zuständigkeit");

    await userEvent.click(screen.getByRole("button", { name: `Zuweisen: Mira` }));
    await userEvent.click(
      within(await screen.findByRole("group", { name: "Zuständig" })).getByRole(
        "button",
        { name: "Mira" },
      ),
    );

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(35, {
        ownerMemberId: 1,
        ownerInheritanceMode: "explicit",
        expectedRevision: 1,
      }),
    );
  });

  it("plans via the unified planning sheet", async () => {
    const task = makeTask({ id: 31, title: "Termin vereinbaren", status: "actionable" });
    renderOutlineWithDetail(task);
    await screen.findByText("Termin vereinbaren");

    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    await userEvent.click(screen.getByRole("button", { name: "Planen" }));

    await screen.findByRole("dialog", { name: "Planung" });
    await userEvent.click(screen.getByRole("button", { name: "+ Geplant für" }));
    expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument();
    const scheduledCard = screen.getByLabelText("Geplant für").closest<HTMLElement>("section");
    await userEvent.click(
      within(scheduledCard!).getByRole("button", { name: "Morgen" }),
    );

    // Choosing a shortcut is a local draft, not an immediate commit — the
    // sheet stays open and nothing is saved until "Speichern".
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(31, {
        scheduledDate: resolveScheduleShortcut("tomorrow"),
        expectedRevision: 1,
      }),
    );
  });

  it("opens external-wait follow-up from the rail with keyboard access and restores its opener", async () => {
    const task = makeTask({ id: 37, externalWait: { waitingFor: "Amt", revisitDate: null } });
    mockedApi.followUpExternalWait.mockResolvedValue({ ...task, revision: 2 });
    renderOutlineWithDetail(task);
    const user = userEvent.setup();
    const kebab = screen.getByRole("button", { name: "Weitere Aktionen" });
    kebab.focus();
    await user.keyboard("{Enter}");
    await user.tab();
    expect(screen.getByRole("button", { name: "Nachhaken" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByLabelText("Wartet auf")).toHaveValue("Amt");
    expect(screen.queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
    const outcome = screen.getByLabelText("Was ist passiert?");
    expect(outcome).toHaveFocus();
    await user.type(outcome, "Beim Amt angerufen, Antwort steht noch aus.");
    await user.click(screen.getByRole("button", { name: "Rückmeldung speichern" }));
    await waitFor(() => expect(mockedApi.followUpExternalWait).toHaveBeenCalledWith(task.id, {
      action: "continue",
      content: "Beim Amt angerufen, Antwort steht noch aus.",
      waitingFor: "Amt",
      revisitAt: null,
      expectedRevision: task.revision,
    }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(kebab).toHaveFocus();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
  });

  it("opens the unresolved prerequisite from a blocked task's rail", async () => {
    const task = makeTask({ id: 39, blocked: true, dependencies: [{ id: 1, taskId: 39, dependsOnTaskId: 99, title: "Voraussetzung", resolved: false }] });
    mockedApi.getTask.mockResolvedValue(makeTask({ id: 99, title: "Blockierende Aufgabe" }));
    renderWithProviders(<><TaskOutline tasks={[task]} emptyMessage="Nichts da" /><OpenTaskProbe /></>);
    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    await userEvent.click(screen.getByRole("button", { name: "Voraussetzung öffnen" }));
    expect(screen.getByTestId("open-task")).toHaveTextContent("99");
    expect(screen.queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
  });

  it("opens the waiting/follow-up focus from the status rail's Warten/Nachhaken button", async () => {
    const task = makeTask({ id: 32, title: "Vertrag prüfen", status: "actionable" });
    const { container } = renderOutlineWithDetail(task);
    await screen.findByText("Vertrag prüfen");

    const content = container.querySelector(".task-row-content") as HTMLElement;
    fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(content, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(content, { clientX: 140, pointerId: 1 });

    await userEvent.click(screen.getByRole("button", { name: "Wartet" }));

    const waitingFor = await screen.findByLabelText("Wartet auf");
    expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument();
    expect(waitingFor).toBeInTheDocument();
  });

  it("labels the status rail's waiting button as 'Nachhaken' once the task already has an external wait", async () => {
    const task = makeTask({
      id: 38,
      title: "Wartet auf Antwort",
      status: "actionable",
      externalWait: { waitingFor: "Rückmeldung vom Amt", revisitDate: null },
    });
    const { container } = renderOutlineWithDetail(task);
    await screen.findByText("Wartet auf Antwort");

    const content = container.querySelector(".task-row-content") as HTMLElement;
    fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(content, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(content, { clientX: 140, pointerId: 1 });

    expect(screen.getByRole("button", { name: "Nachhaken" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Wartet" })).not.toBeInTheDocument();
  });
});

describe("TaskRow – reminder indicator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1 })]);
  });

  it("shows a bell indicator on the card when the task has reminders", async () => {
    const task = makeTask({
      id: 40,
      title: "Miete überweisen",
      status: "actionable",
      reminders: [{ id: 1, kind: "absolute", at: "2026-09-12T17:00:00.000Z" }],
    });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Miete überweisen");

    expect(screen.getByLabelText("Erinnerungen")).toBeInTheDocument();
  });

  it("shows no bell indicator when the task has no reminders", async () => {
    const task = makeTask({ id: 41, title: "Ohne Erinnerung", status: "actionable", reminders: [] });
    renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Ohne Erinnerung");

    expect(screen.queryByLabelText("Erinnerungen")).not.toBeInTheDocument();
  });
});
