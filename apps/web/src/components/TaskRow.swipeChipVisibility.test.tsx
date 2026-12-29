import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "../test/testUtils";
import { TaskOutline } from "./TaskOutline";
import { TaskDetailSheet } from "./TaskDetailSheet";
import { TaskWorkflowHost } from "./TaskWorkflowHost";
import { api } from "../lib/api";
import { makeMember, makeTag, makeTask } from "../test/fixtures";
// Real stylesheet, not a mock — vitest's `css: true` lets jsdom actually
// cascade these rules, so `getComputedStyle` below reflects the real fix
// (grid placement / z-index / opacity), not just DOM presence.
import "../styles/index.css";

vi.mock("../lib/api", () => ({
  api: {
    getMembers: vi.fn(),
    getTags: vi.fn(),
    getTask: vi.fn(),
    completeTask: vi.fn(),
    cancelTask: vi.fn(),
    reopenTask: vi.fn(),
    updateTask: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);

/** Drags horizontally without releasing, so mid-drag visual state can be inspected. */
function dragTo(content: HTMLElement, deltaX: number) {
  fireEvent.pointerDown(content, { clientX: 0, pointerId: 1 });
  fireEvent.pointerMove(content, { clientX: deltaX, pointerId: 1 });
}

/** Simulates a full horizontal drag past the swipe threshold and releases it. */
function swipe(container: HTMLElement, deltaX: number) {
  const content = container.querySelector(".task-row-content") as HTMLElement;
  dragTo(content, deltaX);
  fireEvent.pointerUp(content, { clientX: deltaX, pointerId: 1 });
}

describe("TaskRow – left-swipe reveals a visible, interactable chip strip (regression for the red-rectangle-hides-chips bug)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1 })]);
    mockedApi.getTags.mockResolvedValue([makeTag({ id: 20 })]);
  });

  it.each([
    ["de", "Wiedervorlage planen", "Wiedervorlage"],
    ["en", "Plan a revisit", "Revisit"],
  ] as const)("distinguishes revisit planning from Later in %s", async (locale, accessible, visible) => {
    const task = makeTask({ id: 901, title: "Revisit task", status: "actionable" });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[task]} emptyMessage="Empty" attentionTone="revisit" />,
      { locale },
    );
    await screen.findByText(task.title);
    swipe(container, -100);
    expect(screen.getByRole("button", { name: accessible })).toHaveTextContent(visible);
  });

  it.each([-64, -63, 63, 64, 127, 128])("keeps row actions at their exact thresholds (%ipx), including starts on the title button", async (distance) => {
    const task = makeTask({ status: "actionable" });
    mockedApi.completeTask.mockResolvedValue(makeTask({ ...task, status: "done" }));
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    const main = await screen.findByRole("button", { name: task.title });
    fireEvent.pointerDown(main, { clientX: 0, pointerId: 7 });
    fireEvent.pointerMove(main, { clientX: distance, pointerId: 7 });
    fireEvent.pointerUp(main, { clientX: distance, pointerId: 7 });
    await act(async () => {});
    expect(mockedApi.completeTask).toHaveBeenCalledTimes(distance >= 64 && distance < 128 ? 1 : 0);
    expect(Boolean(container.querySelector(".task-row-lifecycle"))).toBe(distance >= 128);
    expect(Boolean(container.querySelector(".work-item-command-rail"))).toBe(distance <= -64);
  });

  it.each(["vertical", "cancelled", "wrong pointer"] as const)("does not act on a %s drag and leaves the next click usable", async (gesture) => {
    const task = makeTask({ status: "actionable" });
    mockedApi.getTask.mockResolvedValue(task);
    const { container } = renderWithProviders(<><TaskOutline tasks={[task]} emptyMessage="Nichts da" /><TaskDetailSheet /></>);
    const main = await screen.findByRole("button", { name: task.title });
    const content = container.querySelector(".task-row-content") as HTMLElement;
    const capture = vi.fn();
    Object.defineProperty(content, "setPointerCapture", { value: capture });
    fireEvent.pointerDown(main, { clientX: 0, clientY: 0, pointerId: 1 });
    if (gesture === "vertical") {
      fireEvent.pointerMove(main, { clientX: 5, clientY: 30, pointerId: 1 });
      fireEvent.pointerMove(main, { clientX: 140, clientY: 40, pointerId: 1 });
    } else {
      fireEvent.pointerMove(main, { clientX: 140, pointerId: gesture === "wrong pointer" ? 2 : 1 });
      fireEvent.pointerCancel(main, { pointerId: 1 });
    }
    fireEvent.pointerUp(main, { pointerId: 1 });
    expect(content.style.transform).toBe("");
    if (gesture !== "cancelled") expect(capture).not.toHaveBeenCalled();
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(container.querySelector(".task-row-lifecycle, .work-item-command-rail")).toBeNull();
    fireEvent.click(main);
    expect(await screen.findByRole("dialog")).toBeVisible();
  });

  it("cancels a drag when a task becomes busy and ignores further swipes until the write resolves", async () => {
    const task = makeTask({ status: "actionable" });
    let finish!: () => void;
    mockedApi.completeTask.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(makeTask({ ...task, status: "done" }));
    }));
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText(task.title);
    const content = container.querySelector(".task-row-content") as HTMLElement;
    dragTo(content, 140);
    fireEvent.click(container.querySelector(".task-row-checkbox")!);
    expect(content.style.transform).toBe("");
    fireEvent.pointerUp(content, { pointerId: 1 });
    swipe(container, -64);
    swipe(container, 128);
    expect(container.querySelector(".task-row-lifecycle, .work-item-command-rail")).toBeNull();
    expect(mockedApi.completeTask).toHaveBeenCalledOnce();
    await act(async () => finish());
  });

  it("keeps the chip strip structurally outside the swipe background/content cell, so `.task-row` overflow can never clip it", async () => {
    const task = makeTask({ id: 1, title: "Rechnung prüfen", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Rechnung prüfen");

    swipe(container, -100);

    const row = container.querySelector(".task-row") as HTMLElement;
    const chips = container.querySelector(".work-item-command-rail") as HTMLElement;
    const content = container.querySelector(".task-row-content") as HTMLElement;
    expect(chips).toBeInTheDocument();
    // Chips are a direct child of the row, never nested inside the
    // swipe-background/content stack — this is what keeps them from being
    // painted over by the absolutely-stretched backgrounds.
    expect(chips.parentElement).toBe(row);
    expect(content.contains(chips)).toBe(false);

    // The swipe cell (backgrounds + content) occupies grid row 1; the chip
    // strip auto-flows into a separate row below it, so it can never share
    // the same box the backgrounds paint into.
    const cancelBg = container.querySelector(".task-row-swipe-bg.cancel") as HTMLElement;
    expect(getComputedStyle(content).gridRow).toBe("1");
    expect(getComputedStyle(cancelBg).gridRow).toBe("1");
    expect(getComputedStyle(chips).gridRow).not.toBe("1");
  });

  it("makes the red 'Weitere Aktionen' background actually visible (opacity) once a left-swipe completes, and keeps the row from turning solid red beyond the row's own height", async () => {
    const task = makeTask({ id: 2, title: "Angebot pflegen", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Angebot pflegen");

    const completeBg = container.querySelector(".task-row-swipe-bg.complete") as HTMLElement;
    const cancelBg = container.querySelector(".task-row-swipe-bg.cancel") as HTMLElement;

    // At rest, neither background is shown.
    expect(getComputedStyle(cancelBg).opacity).toBe("0");
    expect(getComputedStyle(completeBg).opacity).toBe("0");

    swipe(container, -100);

    // After the completed left-swipe, only the cancel/"more actions"
    // background is visible — the complete/success one must stay hidden.
    expect(getComputedStyle(cancelBg).opacity).toBe("1");
    expect(getComputedStyle(completeBg).opacity).toBe("0");

    // And the chip strip itself (a separate grid row, not the swipe cell)
    // must never adopt the danger/cancel background class used for the row.
    const chips = container.querySelector(".work-item-command-rail") as HTMLElement;
    expect(chips.className).not.toContain("task-row-swipe-bg");
    expect(chips.className).not.toContain("cancel");
  });

  it("shows only the matching background while dragging right (never red), and only the matching one while dragging left", async () => {
    const task = makeTask({ id: 3, title: "Team-Update senden", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Team-Update senden");
    const content = container.querySelector(".task-row-content") as HTMLElement;
    const completeBg = container.querySelector(".task-row-swipe-bg.complete") as HTMLElement;
    const cancelBg = container.querySelector(".task-row-swipe-bg.cancel") as HTMLElement;

    // Stay within a single drag session (no pointerUp in between) so no
    // primary-swipe action actually fires — this test is only about which
    // background is shown while live-dragging in each direction.
    dragTo(content, 100);
    expect(getComputedStyle(completeBg).opacity).toBe("1");
    expect(getComputedStyle(cancelBg).opacity).toBe("0");

    fireEvent.pointerMove(content, { clientX: -100, pointerId: 1 });
    expect(getComputedStyle(cancelBg).opacity).toBe("1");
    expect(getComputedStyle(completeBg).opacity).toBe("0");

    fireEvent.pointerCancel(content);
    expect(getComputedStyle(cancelBg).opacity).toBe("0");
    expect(getComputedStyle(completeBg).opacity).toBe("0");
  });

  it("resets the drag transform back to no offset while keeping the chip strip open after releasing a completed left-swipe", async () => {
    const task = makeTask({ id: 4, title: "Notizen aktualisieren", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Notizen aktualisieren");

    swipe(container, -100);

    const content = container.querySelector(".task-row-content") as HTMLElement;
    // Drag resets — no lingering translateX — yet the chips are still there.
    expect(content.style.transform).toBe("");
    expect(screen.getByRole("group", { name: "Weitere Aktionen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Planen" })).toBeInTheDocument();
  });

  it("keeps every default rail command enabled and directly clickable once revealed by a left-swipe", async () => {
    const task = makeTask({ id: 5, title: "Vertrag unterschreiben", status: "actionable" });
    mockedApi.getTask.mockResolvedValue(task);
    renderWithProviders(
      <div>
        <TaskOutline tasks={[task]} emptyMessage="Nichts da" />
        <TaskDetailSheet />
        <TaskWorkflowHost />
      </div>,
    );
    const row = (await screen.findByText("Vertrag unterschreiben")).closest(".task-row") as HTMLElement;

    swipe(row, -100);

    const chipButtons = [
      screen.getByRole("button", { name: "Planen" }),
      screen.getByRole("button", { name: "In kleinere Schritte aufteilen" }),
      screen.getByRole("button", { name: "Warten auf" }),
    ];
    for (const btn of chipButtons) {
      expect(btn).toBeEnabled();
      expect(btn).not.toHaveAttribute("aria-hidden");
    }

    // Actually interactable via a real pointer/click sequence, not just present in the DOM.
    // "Planung" opens the one canonical unified planning workflow.
    await userEvent.click(screen.getByRole("button", { name: "Planen" }));
    expect(await screen.findByRole("dialog", { name: "Planung" })).toBeInTheDocument();
  });

  it("closes the command rail predictably when a command is used, hiding the persisted red background again", async () => {
    const task = makeTask({ id: 6, title: "Rückruf einplanen", status: "actionable" });
    mockedApi.updateTask.mockResolvedValue(makeTask());
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Rückruf einplanen");

    swipe(container, -100);
    expect(screen.getByRole("button", { name: "Planen" })).toBeInTheDocument();
    const cancelBg = container.querySelector(".task-row-swipe-bg.cancel") as HTMLElement;
    expect(getComputedStyle(cancelBg).opacity).toBe("1");

    await userEvent.click(screen.getByRole("button", { name: "Planen" }));
    expect(screen.queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
    expect(getComputedStyle(cancelBg).opacity).toBe("0");
  });

  it("closes the previously open rail when another row opens its command rail", async () => {
    const firstTask = makeTask({ id: 12, title: "Erste Aufgabe", status: "actionable" });
    const secondTask = makeTask({ id: 13, title: "Zweite Aufgabe", status: "actionable" });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[firstTask, secondTask]} emptyMessage="Nichts da" />,
    );
    await screen.findByText("Erste Aufgabe");
    await screen.findByText("Zweite Aufgabe");

    const rows = Array.from(container.querySelectorAll(".task-row")) as HTMLElement[];
    expect(rows).toHaveLength(2);
    const firstRow = rows[0]!;
    const secondRow = rows[1]!;

    swipe(firstRow, -100);
    expect(within(firstRow).getByRole("group", { name: "Weitere Aktionen" })).toBeInTheDocument();
    expect(within(secondRow).queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();

    swipe(secondRow, -100);
    expect(within(firstRow).queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
    expect(within(secondRow).getByRole("group", { name: "Weitere Aktionen" })).toBeInTheDocument();
  });

  it("closes the chip strip predictably when the kebab button is toggled again", async () => {
    const task = makeTask({ id: 7, title: "Angebot archivieren", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Angebot archivieren");

    swipe(container, -100);
    expect(screen.getByRole("group", { name: "Weitere Aktionen" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));

    expect(screen.queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
    const cancelBg = container.querySelector(".task-row-swipe-bg.cancel") as HTMLElement;
    expect(getComputedStyle(cancelBg).opacity).toBe("0");
  });

  it("toggles the reveal from the kebab without acting", async () => {
    const task = makeTask({ id: 10, title: "Aktionen verwerfen", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Aktionen verwerfen");

    swipe(container, -100);
    const kebab = screen.getByRole("button", { name: "Weitere Aktionen" });
    await userEvent.click(kebab);

    expect(screen.queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
    expect(kebab).toHaveFocus();
    expect(kebab).toHaveAttribute("aria-expanded", "false");
    expect(getComputedStyle(container.querySelector(".task-row-swipe-bg.cancel") as HTMLElement).opacity).toBe("0");
    expect(mockedApi.completeTask).not.toHaveBeenCalled();
    expect(mockedApi.cancelTask).not.toHaveBeenCalled();
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("closes the reveal when tapping elsewhere, including when the kebab is hidden", async () => {
    const task = makeTask({ id: 11, title: "Mobile Aktionen schließen", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[task]} emptyMessage="Nichts da" />);
    await screen.findByText("Mobile Aktionen schließen");

    swipe(container, -100);
    const kebab = screen.getByRole("button", { name: "Weitere Aktionen" });
    kebab.style.display = "none";
    fireEvent.pointerDown(document.body);

    expect(screen.queryByRole("group", { name: "Weitere Aktionen" })).not.toBeInTheDocument();
  });

  it("does not leak a visible red background onto sibling rows that were not swiped", async () => {
    const taskA = makeTask({ id: 8, title: "Aufgabe A", status: "actionable" });
    const taskB = makeTask({ id: 9, title: "Aufgabe B", status: "actionable" });
    const { container } = renderWithProviders(<TaskOutline tasks={[taskA, taskB]} emptyMessage="Nichts da" />);
    await screen.findByText("Aufgabe A");

    const rowA = screen.getByText("Aufgabe A").closest(".task-row") as HTMLElement;
    swipe(rowA, -100);

    const rows = container.querySelectorAll(".task-row");
    const cancelBgs = Array.from(rows).map((row) => row.querySelector(".task-row-swipe-bg.cancel") as HTMLElement);
    expect(getComputedStyle(cancelBgs[0]!).opacity).toBe("1");
    expect(getComputedStyle(cancelBgs[1]!).opacity).toBe("0");
  });
});
