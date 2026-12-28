import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureForm } from "./CaptureForm";
import { resolveScheduleShortcut } from "./ScheduleShortcuts";
import { api, ApiError } from "../lib/api";
import { makeProject, makeTask } from "../test/fixtures";
import { rememberDestination } from "../lib/recentDestinations";

const projectRead = vi.hoisted(() => ({
  data: [] as unknown[],
  reloadWithResult: vi.fn(async () => [] as unknown[]),
}));

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    api: {
      createTask: vi.fn(),
      getTags: vi.fn(),
      getProjects: vi.fn(),
      getHomeAssistantStatus: vi.fn(),
    },
  };
});

vi.mock("../lib/identity", () => ({
  useIdentity: () => ({
    currentMemberId: 1,
    members: [
      { id: 1, name: "Mira" },
      { id: 2, name: "Sarah" },
    ],
  }),
}));

vi.mock("../lib/useAsync", () => ({
  useAsync: (fetcher: () => Promise<unknown>) => String(fetcher).includes("getProjects")
    ? {
        data: projectRead.data,
        loading: false,
        refreshing: false,
        error: null,
        refreshError: null,
        reload: vi.fn(),
        reloadWithResult: projectRead.reloadWithResult,
      }
    : { data: [] },
}));

const bump = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../lib/refresh", () => ({ useRefresh: () => ({ bump }) }));

const mockedApi = vi.mocked(api, true);

describe("CaptureForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    projectRead.data = [makeProject({ id: 42, title: "Testprojekt" })];
    projectRead.reloadWithResult.mockImplementation(async () => projectRead.data);
    mockedApi.createTask.mockResolvedValue(makeTask());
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
  });

  it("suggests active for a deliberately entered deadline but preserves an explicit inbox choice", async () => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Prüfen" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const inbox = screen.getByRole("button", { name: "Inbox" });
    const active = screen.getByRole("button", { name: "Aktiv" });
    expect(inbox).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await user.type(screen.getByLabelText("Fällig"), "15.09.2027");
    await user.tab();
    expect(active).toHaveAttribute("aria-pressed", "true");
    await user.click(inbox);
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ status: "captured", dueDate: "2027-09-15" }), expect.any(Object),
    ));
  });

  it("does not treat a prefilled deadline as a deliberate planning decision", () => {
    render(<CaptureForm initialTitle="Termin" initialDueDate="2027-09-15" showDueDate onCancel={vi.fn()} onCaptured={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Inbox" })).toHaveAttribute("aria-pressed", "true");
  });

  it("recalculates when a deadline is cleared and keeps an early explicit choice", async () => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Entwurf" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const inbox = screen.getByRole("button", { name: "Inbox" });
    const active = screen.getByRole("button", { name: "Aktiv" });
    await user.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    const date = screen.getByLabelText("Fällig");
    await user.type(date, "15.09.2027");
    await user.tab();
    expect(active).toHaveAttribute("aria-pressed", "true");
    await user.clear(date);
    await user.tab();
    expect(inbox).toHaveAttribute("aria-pressed", "true");
    await user.click(inbox);
    await user.type(date, "15.09.2027");
    await user.tab();
    expect(inbox).toHaveAttribute("aria-pressed", "true");
  });

  it("clears a selected execution date and removes its readiness signal", async () => {
    const user = userEvent.setup();
    const { container } = render(<CaptureForm initialTitle="Entwurf" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const inbox = screen.getByRole("button", { name: "Inbox" });
    const active = screen.getByRole("button", { name: "Aktiv" });
    await user.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await user.click(screen.getByRole("button", { name: "+ Planen" }));
    await user.click(screen.getByRole("button", { name: "Heute" }));
    expect(active).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "+ Planen" }));
    const date = container.querySelector<HTMLInputElement>("#capture-scheduled-date")!;
    await user.clear(date);
    await user.tab();
    expect(inbox).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ status: "captured", scheduledDate: null }), expect.any(Object),
    ));
  });

  it("counts effort only after an explicit size choice and recalculates when it is removed", async () => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Entwurf :M" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const inbox = screen.getByRole("button", { name: "Inbox" });
    const active = screen.getByRole("button", { name: "Aktiv" });
    expect(inbox).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await user.click(screen.getByRole("button", { name: "1 – höchste" }));
    expect(inbox).toHaveAttribute("aria-pressed", "true");
    const sizeGroup = screen.getByRole("group", { name: "Aufwand" });
    await user.click(within(sizeGroup).getByRole("button", { name: "XL" }));
    expect(active).toHaveAttribute("aria-pressed", "true");
    await user.click(within(sizeGroup).getByRole("button", { name: "Aufwand entfernen" }));
    expect(inbox).toHaveAttribute("aria-pressed", "true");
    await user.click(within(sizeGroup).getByRole("button", { name: "XL" }));
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ status: "actionable", priority: 1, size: "XL" }), expect.any(Object),
    ));
  });

  it("does not restore parsed effort after explicitly clearing size", async () => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Entwurf :M" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await user.click(screen.getByRole("button", { name: "1 – höchste" }));
    const sizeGroup = screen.getByRole("group", { name: "Aufwand" });
    await user.click(within(sizeGroup).getByRole("button", { name: "XL" }));
    await user.click(within(sizeGroup).getByRole("button", { name: "Aufwand entfernen" }));
    expect(screen.getByRole("button", { name: "Inbox" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => {
      const input = mockedApi.createTask.mock.calls.at(-1)?.[0];
      expect(input).toMatchObject({ status: "captured", priority: 1 });
      expect(input).not.toHaveProperty("size");
    });
  });

  it("preserves confirmed project and owner syntax after clearing the preceding schedule", async () => {
    const user = userEvent.setup();
    const { container } = render(<CaptureForm initialTitle="Entwurf ~morgen >Testprojekt" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const title = screen.getByLabelText("Nur Titel reicht");
    await user.click(screen.getByRole("button", { name: /^Testprojekt/ }));
    await user.type(title, " @Sarah");
    await user.click(screen.getByRole("button", { name: "Sarah", exact: true }));
    await user.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await user.click(screen.getByRole("button", { name: "+ Planen" }));
    const scheduledDate = container.querySelector<HTMLInputElement>("#capture-scheduled-date")!;
    await user.clear(scheduledDate);
    await user.tab();
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Entwurf",
        projectId: 42,
        ownerMemberId: 2,
        status: "actionable",
        scheduledDate: null,
      }),
      expect.any(Object),
    ));
  });

  it("uses explicit owner and schedule controls but not automatically parsed title metadata", async () => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Entwurf ~morgen :M" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const inbox = screen.getByRole("button", { name: "Inbox" });
    const active = screen.getByRole("button", { name: "Aktiv" });
    expect(inbox).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await user.click(screen.getByRole("button", { name: "+ Person" }));
    await user.click(screen.getByRole("button", { name: "Sarah" }));
    expect(active).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Zuständig: Sarah" }));
    expect(inbox).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "+ Planen" }));
    await user.click(screen.getByRole("button", { name: "Heute" }));
    expect(active).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "+ Planen" }));
    expect(screen.getByRole("button", { name: "Heute" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ status: "actionable", scheduledDate: resolveScheduleShortcut("today"), size: "M" }),
      expect.any(Object),
    ));
  });

  it("uses a deliberately edited deadline rather than a prefilled or parsed deadline", async () => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Entwurf !2027-01-01" initialDueDate="2027-02-01" showDueDate onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const date = screen.getByLabelText("Fällig");
    await user.clear(date);
    await user.type(date, "15.09.2027");
    await user.tab();
    expect(screen.getByRole("button", { name: "Aktiv" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ status: "actionable", dueDate: "2027-09-15" }), expect.any(Object),
    ));
  });

  it.each([false, true])("preserves an explicitly cleared deadline despite parsed title syntax (edited first: %s)", async (editFirst) => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Entwurf !2027-01-01" initialDueDate="2027-02-01" showDueDate onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const date = screen.getByLabelText("Fällig");
    if (editFirst) {
      await user.clear(date);
      await user.type(date, "15.09.2027");
      await user.tab();
    }
    await user.clear(date);
    await user.tab();
    expect(screen.getByRole("button", { name: "Inbox" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ status: "captured", dueDate: null }), expect.any(Object),
    ));
  });

  it("retains an explicit active choice and creation intent after a failed submission", async () => {
    const user = userEvent.setup();
    mockedApi.createTask.mockRejectedValueOnce(new Error("offline"));
    render(<CaptureForm initialTitle="Entwurf" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Aktiv" }));
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await screen.findByText("offline");
    expect(screen.getByRole("button", { name: "Aktiv" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    const [first, second] = mockedApi.createTask.mock.calls;
    expect(first?.[0]).toEqual(second?.[0]);
    expect(first?.[1]).toBe(second?.[1]);
    expect(second?.[0]).toMatchObject({ status: "actionable" });
  });

  it("retains an explicit standalone choice while switching project destinations", async () => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Entwurf" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Aktiv" }));
    await user.click(screen.getByRole("button", { name: "+ Projekt" }));
    await user.type(screen.getByRole("searchbox", { name: "Projekte suchen" }), "Testprojekt");
    await user.click(screen.getByRole("button", { name: "Testprojekt" }));
    expect(screen.queryByRole("button", { name: "Aktiv" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "+ Projekt" }));
    await user.click(screen.getByRole("button", { name: "Eingang" }));
    expect(screen.getByRole("button", { name: "Aktiv" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ status: "actionable", projectId: null }), expect.any(Object),
    ));
  });

  it("does not deliver a confirmed creation to a retired owner", async () => {
    let finish!: (task: ReturnType<typeof makeTask>) => void;
    mockedApi.createTask.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    rememberDestination("project", 21);
    const onCaptured = vi.fn();
    const onSavingChange = vi.fn();
    const { unmount } = render(
      <CaptureForm initialTitle="Entwurf" projectId={42} onCancel={vi.fn()} onCaptured={onCaptured} onSavingChange={onSavingChange} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledOnce());
    unmount();
    await act(async () => { finish(makeTask()); });
    expect(bump).toHaveBeenCalledOnce();
    expect(window.localStorage.getItem("machbar:recent-destinations:project")).toBe("[21]");
    expect(onCaptured).not.toHaveBeenCalled();
    expect(onSavingChange).toHaveBeenCalledTimes(1);
    expect(onSavingChange).toHaveBeenCalledWith(true);
  });

  it("invalidates once on success and not on a rejected write", async () => {
    const onCaptured = vi.fn();
    mockedApi.createTask.mockRejectedValueOnce(new Error("offline"));
    render(<CaptureForm initialTitle="Entwurf" onCancel={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await screen.findByText("offline");
    expect(bump).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledOnce());
    expect(bump).toHaveBeenCalledOnce();
  });

  it("keeps the ordinary Capture deadline hidden and null", async () => {
    render(
      <CaptureForm
        initialTitle="Milch kaufen"
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText("Fällig")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ dueDate: null }), expect.any(Object),
      ),
    );
  });

  it("searches exact project destinations with breadcrumbs and records a successful destination", async () => {
    const home = makeProject({ id: 21, title: "Planung", parentId: 11 });
    const trip = makeProject({ id: 22, title: "Planung", parentId: 12 });
    projectRead.data = [
      { ...home, ancestors: [{ id: 11, role: "story", title: "Zuhause" }] },
      { ...trip, ancestors: [{ id: 12, role: "story", title: "Reise" }] },
    ];
    rememberDestination("project", 21);
    const onCaptured = vi.fn();
    render(<CaptureForm initialTitle="Koffer packen" onCancel={vi.fn()} onCaptured={onCaptured} />);

    await userEvent.click(screen.getByRole("button", { name: "+ Projekt" }));
    expect(screen.getByRole("button", { name: "Planung Zuhause" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Planung Reise" })).not.toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Projekte suchen" });
    await userEvent.type(search, "Reise");
    const tripDestination = screen.getByRole("button", { name: "Planung Reise" });
    await userEvent.click(tripDestination);
    expect(screen.getByText("Ziel: Reise › Planung")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledOnce());
    expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 22 }),
      expect.any(Object),
    );
    expect(window.localStorage.getItem("machbar:recent-destinations:project")).toBe("[22,21]");
  });

  it("keeps Inbox immediately selectable and Enter in project search does not create the draft", async () => {
    projectRead.data = [makeProject({ id: 21, title: "Planung" })];
    const onCaptured = vi.fn();
    render(
      <CaptureForm
        initialTitle="Koffer packen"
        projectId={21}
        onCancel={vi.fn()}
        onCaptured={onCaptured}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "+ Projekt" }));
    expect(screen.getByRole("button", { name: "Eingang" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Planung" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.type(screen.getByRole("searchbox", { name: "Projekte suchen" }), "unbekannt{Enter}");

    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(screen.getByText("Ziel: Planung")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Eingang" }));
    expect(screen.getByText("Ziel: Eingang")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledOnce());
    expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: null }),
      expect.any(Object),
    );
    expect(window.localStorage.getItem("machbar:recent-destinations:project")).toBeNull();
  });

  it("rejects a project that became unavailable during note preparation without refiling to Inbox", async () => {
    const project = makeProject({ id: 21, title: "Planung" });
    projectRead.data = [project];
    let finishPreparation!: (notes: string) => void;
    const prepareNotes = vi.fn(() => new Promise<string>((resolve) => { finishPreparation = resolve; }));
    projectRead.reloadWithResult.mockResolvedValueOnce([]);
    render(
      <CaptureForm
        initialTitle="Koffer packen"
        initialNotes="Notiz"
        projectId={21}
        prepareNotes={prepareNotes}
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(prepareNotes).toHaveBeenCalledOnce());
    await act(async () => { finishPreparation("Notiz"); });

    expect(await screen.findByRole("alert")).toBeVisible();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Nur Titel reicht")).toHaveValue("Koffer packen");
    expect(screen.getByText("Ziel: Planung")).toBeInTheDocument();
  });

  it("retains explicit priority and deadline while additional details are collapsed", async () => {
    const user = userEvent.setup();
    render(<CaptureForm initialTitle="Prüfen" onCancel={vi.fn()} onCaptured={vi.fn()} />);
    const details = screen.getByRole("button", { name: "Zusätzliche Angaben" });
    expect(screen.queryByRole("group", { name: "Priorität" })).not.toBeInTheDocument();
    await user.click(details);
    expect(screen.getByRole("button", { name: "Keine" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "1 – höchste" }));
    await user.type(screen.getByLabelText("Fällig"), "15.09.2027");
    await user.click(details);
    expect(details).toHaveAttribute("aria-expanded", "false");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ priority: 1, dueDate: "2027-09-15" }), expect.any(Object),
    );
  });

  it("submits an initial deadline for a new Task", async () => {
    render(
      <CaptureForm
        initialTitle="Elternabend"
        initialDueDate="2026-09-15"
        showDueDate
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("Fällig")).toHaveValue("15.09.2026");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ dueDate: "2026-09-15" }), expect.any(Object),
      ),
    );
  });

  it("does not offer to reinterpret a modified task draft as material", async () => {
    render(
      <CaptureForm
        initialTitle="Artikel @Mira"
        initialDueDate="2026-09-15"
        showDueDate
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "Als Material speichern" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Fällig")).toHaveValue("15.09.2026");
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Nur Titel reicht")).toHaveValue("Artikel @Mira");
  });

  it("keeps a dated project capture draft after a failed save and retries", async () => {
    mockedApi.createTask
      .mockRejectedValueOnce(new ApiError(503, "Offline"))
      .mockResolvedValueOnce(makeTask({ projectId: 42, status: "actionable" }));
    const onCaptured = vi.fn();
    render(
      <CaptureForm
        initialTitle="Maße aufnehmen"
        initialDueDate="2026-12-01"
        showDueDate
        projectId={42}
        onCancel={vi.fn()}
        onCaptured={onCaptured}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(window.localStorage.getItem("machbar:recent-destinations:project")).toBeNull();
    expect(mockedApi.createTask).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Nur Titel reicht")).toHaveValue("Maße aufnehmen");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    expect(window.localStorage.getItem("machbar:recent-destinations:project")).toBe("[42]");
    expect(mockedApi.createTask).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "Maße aufnehmen",
      projectId: 42,
      dueDate: "2026-12-01",
    }), expect.any(Object));
    expect(onCaptured).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed capture editable before retry", async () => {
    mockedApi.createTask
      .mockRejectedValueOnce(new ApiError(503, "Offline"))
      .mockResolvedValueOnce(makeTask({ projectId: 42, status: "actionable" }));
    render(
      <CaptureForm
        initialTitle="Material bestellen"
        initialDueDate="2026-12-01"
        showDueDate
        projectId={42}
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    const date = screen.getByLabelText("Fällig");
    await userEvent.clear(date);
    await userEvent.type(date, "05.12.2026");
    await userEvent.tab();

    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.createTask.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
      title: "Material bestellen",
      projectId: 42,
      dueDate: "2026-12-05",
    }));
    expect(mockedApi.createTask.mock.calls[1]?.[0]).not.toHaveProperty("activationResolution");
  });

  it("can cancel a failed dated capture without submitting a second time", async () => {
    mockedApi.createTask.mockRejectedValueOnce(new ApiError(503, "Offline"));
    const onCancel = vi.fn();
    const onCaptured = vi.fn();
    render(
      <CaptureForm
        initialTitle="Material bestellen"
        initialDueDate="2026-12-01"
        showDueDate
        projectId={42}
        onCancel={onCancel}
        onCaptured={onCaptured}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(mockedApi.createTask).toHaveBeenCalledOnce();
    expect(onCaptured).not.toHaveBeenCalled();
  });

  it("creates project-scoped tasks as actionable without a defer option", async () => {
    render(
      <CaptureForm
        initialTitle="Farbe aussuchen"
        projectId={42}
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 42, status: "actionable" }), expect.any(Object),
      ),
    );
  });

  it("applies a person modifier to the same explicit owner metadata as typed capture", async () => {
    render(
      <CaptureForm
        initialTitle="Sarah zurückrufen"
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await userEvent.click(screen.getByRole("button", { name: "+ Person" }));
    await userEvent.click(screen.getByRole("button", { name: "Sarah" }));
    await waitFor(() =>
      expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveFocus(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerMemberId: 2,
          ownerInheritanceMode: "explicit",
        }), expect.any(Object),
      ),
    );
  });

  it("applies a planning shortcut through the capture metadata state", async () => {
    render(
      <CaptureForm
        initialTitle="Paket wegbringen"
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await userEvent.click(screen.getByRole("button", { name: "+ Planen" }));
    await userEvent.click(screen.getByRole("button", { name: "Heute" }));
    await waitFor(() =>
      expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveFocus(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          scheduledDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        }), expect.any(Object),
      ),
    );
  });

  it("allows clearing an inferred deadline before capture", async () => {
    render(
      <CaptureForm
        initialTitle="Sommerfest"
        initialDueDate="2026-09-15"
        showDueDate
        onCancel={vi.fn()}
        onCaptured={vi.fn()}
      />,
    );

    const dueDate = screen.getByLabelText("Fällig");
    await userEvent.clear(dueDate);
    await userEvent.tab();
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ dueDate: null }), expect.any(Object),
      ),
    );
  });
  it("keeps a failed guided thought's intent when returning from another thought", async () => {
    mockedApi.createTask.mockRejectedValue(new TypeError("Unknown creation outcome"));
    const onCaptured = vi.fn();
    const thought = (key: number) => <CaptureForm mode="thought" thoughtDraft={{ key, title: "Identical thoughts", onChange: vi.fn() }} onCaptured={onCaptured} />;
    const { rerender } = render(thought(1));
    const save = () => screen.getByRole("button", { name: "Festhalten" });
    await userEvent.click(save());
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(save()).toBeEnabled());
    const firstIntent = mockedApi.createTask.mock.calls[0]![1];
    rerender(thought(2));
    await userEvent.click(save());
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(save()).toBeEnabled());
    expect(mockedApi.createTask.mock.calls[1]![1]).not.toBe(firstIntent);
    rerender(thought(1));
    await userEvent.click(save());
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(3));
    expect(mockedApi.createTask.mock.calls[2]![1]).toBe(firstIntent);
    expect(onCaptured).not.toHaveBeenCalled();
  });

});
