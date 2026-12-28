import { markdownValue, setMarkdownValue } from "../test/markdownEditor";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Routes, Route } from "react-router-dom";
import { useEffect } from "react";
import type { IntakeDraft } from "@machbar/shared";
import { renderWithProviders } from "../test/testUtils";
import { IntakeReviewPage } from "./IntakeReviewPage";
import { IntakeRoutes } from "../components/IntakeRoutes";
import { QuickAdd } from "../components/QuickAdd";
import { SharePage } from "./SharePage";
import { InteractionScopeProvider } from "../lib/interactionScope";
import { makeProject } from "../test/fixtures";
import { api } from "../lib/api";
import { useTaskDetail } from "../lib/taskDetailContext";
import { useNavigate } from "react-router-dom";

const mockedApi = vi.mocked(api, true);

vi.mock("../lib/api", async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import("../lib/api")>()).ApiError,
  apiUrl: (path: string) => `/api${path}`,
  api: {
    createIntake: vi.fn(),
    createTask: vi.fn(),
    getTags: vi.fn().mockResolvedValue([]),
    getProjects: vi.fn(),
    getHomeAssistantStatus: vi.fn().mockResolvedValue({ contexts: [] }),
    searchTasks: vi.fn().mockResolvedValue([]),
    getIntake: vi.fn(),
    updateIntakeDraft: vi.fn(),
    applyIntake: vi.fn(),
    retryIntake: vi.fn(),
    deleteIntake: vi.fn(),
    getAuthStatus: vi.fn().mockResolvedValue({ enabled: false, authenticated: false, member: null }),
    getMembers: vi.fn().mockResolvedValue([
      { id: 1, name: "Mira", color: "#123456", pictureUrl: null },
    ]),
  },
}));

vi.mock("../components/ClockTimePicker", () => ({
  ClockTimePicker: ({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) =>
    <input id={id} type="time" value={value} onChange={(event) => onChange(event.target.value)} />,
}));

const draft: IntakeDraft = {
  summary: "Schulfest",
  calendarEvents: [{
    key: "event",
    title: "Elternabend",
    description: null,
    location: null,
    allDay: false,
    startDate: null,
    endDate: null,
    startDateTime: "2026-10-08T19:00:00+02:00",
    endDateTime: "2026-10-08T20:00:00+02:00",
    relatedWorkKeys: ["parent", "child"],
    enabled: true,
    durationAssumed: true,
  }],
  workItems: [{
    key: "parent",
    kind: "action" as const,
    title: "Rückmeldezettel abgeben",
    notes: null,
    parentKey: null,
    dueDate: "2026-10-02",
    scheduledDate: null,
    notBeforeDate: null,
    notBeforeAt: null,
    reminders: [],
    needsClarification: false,
    relatedCalendarKeys: ["event"],
    enabled: true,
    ownerMemberId: 1,
  }, {
    key: "child",
    kind: "action" as const,
    title: "Formular mitbringen",
    notes: null,
    parentKey: "parent",
    dueDate: null,
    scheduledDate: null,
    notBeforeDate: null,
    notBeforeAt: null,
    reminders: [],
    needsClarification: false,
    relatedCalendarKeys: ["event"],
    enabled: true,
    ownerMemberId: null,
  }],
  warnings: [{ message: "No end time in source; 60 min assumed" }],
  retainSourceInPaperless: false,
};

function record(status: string = "ready", error: { code: string; message: string; retryable: boolean } | null = null) {
  return {
    id: "i1",
    status,
    revision: 2,
    createdAt: "2026-09-27T10:00:00Z",
    expiresAt: "2026-09-28T10:00:00Z",
    text: "Schulfest",
    retryHint: null,
    attachments: [{ id: "a1", filename: "flyer.jpg", mimeType: "image/jpeg", sizeBytes: 10 }],
    draft: status === "ready" ? draft : null,
    error,
    applyResults: status === "partially_applied" ? {
      work: [], calendar: [], paperlessDocumentIds: [],
    } : null,
    homeAssistant: { workerOnline: true },
    paperlessAvailable: true,
  };
}

function renderPage(initialEntry: string | { pathname: string; state?: unknown } = "/intake/i1", bootstrapHandoff = false) {
  return renderWithProviders(
    <>
      <Routes>
        <Route path="/intake/:id" element={<IntakeReviewPage />} />
        <Route path="/today" element={<OriginRestored />} />
        <Route path="/projects/:id" element={<p>Project detail returned</p>} />
        <Route path="/tasks/:id" element={<p>Task detail route returned</p>} />
      </Routes>
      <BrowserBackControl />
      {bootstrapHandoff ? <HandoffBootstrap /> : null}
    </>,
    { initialEntries: [initialEntry] },
  );
}

function BrowserBackControl() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Browser back</button>;
}

function HandoffBootstrap() {
  const detail = useTaskDetail();
  useEffect(() => {
    detail.openQueue([27, 28], "notes");
  }, []);
  return null;
}

function OriginRestored() {
  const detail = useTaskDetail();
  return <p>Origin restored: {detail.openTaskId ?? "none"}, {String(detail.queueActive)}</p>;
}

async function openEditor(title: string) {
  const card = (await screen.findByRole("heading", { name: title })).closest("article")!;
  fireEvent.click(
    within(card).getByRole("button", { name: `Bearbeiten: ${title}` }),
  );
  return within(await screen.findByRole("dialog"));
}

async function openWorkPropertyEditor(title: string, propertyName: string) {
  const card = (await screen.findByRole("heading", { name: title })).closest("article")!;
  fireEvent.click(within(card).getByRole("button", { name: propertyName }));
  return within(await screen.findByRole("dialog"));
}

function applyButton() {
  return screen.getByRole("button", { name: /^\d+ (?:Element|Elemente|Vorschläge) übernehmen$/i });
}

function diagnosticLinks() {
  return screen.getAllByRole("link", { name: "Diagnosedaten öffnen" });
}

function authoredSection(editor: ReturnType<typeof within>, label: string) {
  const match = editor
    .getAllByText(label, { exact: true })
    .find((element: HTMLElement) => element.tagName === "STRONG");
  const section = match?.closest("section");
  if (!section) throw new Error(`Could not find authored field: ${label}`);
  return section;
}

function editTitleButton(editor: ReturnType<typeof within>) {
  const titleSection = authoredSection(editor, "Titel");
  return within(titleSection).getByRole("button", { name: "Bearbeiten" });
}

async function changeTitle(editor: ReturnType<typeof within>, title: string) {
  const editButtons = editor.queryAllByRole("button", { name: "Bearbeiten" });
  if (editButtons.length > 0) fireEvent.click(editButtons[0]!);
  fireEvent.change(editor.getByRole("textbox", { name: "Titel" }), {
    target: { value: title },
  });
  const save = editor.getByRole("button", { name: "Speichern" });
  expect(save.closest(".sheet-header")).not.toBeNull();
  fireEvent.click(save);
}

function closeEditor(editor: ReturnType<typeof within>) {
  fireEvent.click(editor.getByRole("button", { name: "Schließen" }));
}

function authoredField(editor: ReturnType<typeof within>, label: string) {
  const match = editor
    .getAllByText(label, { exact: true })
    .find((element: HTMLElement) => element.tagName === "STRONG");
  const section = match?.closest("section");
  if (!section) throw new Error(`Could not find authored field: ${label}`);
  return within(section);
}

describe("IntakeReviewPage", () => {
  it.each([
    ["ready", "reconfirm"],
    ["ready", "remove"],
    ["incomplete", "reconfirm"],
    ["partially_applied", "reconfirm"],
  ] as const)("retains serialized preclaim destination issues from %s until explicit %s", async (entry, correction) => {
    const { ApiError } = await vi.importActual<typeof import("../lib/api")>("../lib/api");
    const proposal = structuredClone(draft);
    proposal.calendarEvents = entry === "incomplete" ? [{
      ...proposal.calendarEvents[0]!, relatedWorkKeys: ["parent"], startDateTime: "2026-10-08T19:00", endDateTime: "2026-10-08T20:00",
    }] : [];
    proposal.workItems = [{ ...proposal.workItems[0]!, relatedCalendarKeys: entry === "incomplete" ? ["event"] : [],
      existingProjectId: 10, existingProjectRevision: 2 }];
    const initial = { ...record(entry === "partially_applied" ? entry : "ready"), draft: proposal,
      existingProjects: [{ id: 10, title: "Existing active", status: "active", revision: 2 }] };
    const refreshed = { ...initial, status: "ready", revision: entry === "partially_applied" ? 3 : initial.revision, error: null,
      existingProjects: [{ id: 10, title: "Existing active", status: "active", revision: 3 }] };
    mockedApi.getIntake.mockResolvedValueOnce(initial as never).mockResolvedValue(refreshed as never);
    mockedApi.applyIntake.mockRejectedValueOnce(new ApiError(400, "Review the project destinations.", "intake_draft_invalid", {
      issues: [{ path: ["workItems", 0, "existingProjectId"], code: "invalid_parent",
        message: "The destination is unavailable or has changed. Choose a destination again or remove the association." }],
    }));
    mockedApi.updateIntakeDraft.mockImplementation(async (_id, body) => ({
      ...refreshed, revision: body.expectedRevision + 1, draft: body.draft,
    } as never));
    renderPage();
    if (entry === "partially_applied") {
      fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
    } else {
      await screen.findByRole("heading", { name: proposal.workItems[0]!.title });
      fireEvent.click(entry === "incomplete" ? screen.getByRole("button", { name: "Unvollständig übernehmen" }) : applyButton());
    }
    const guidance = /Das Projektziel hat sich geändert oder ist nicht mehr verfügbar.*erneut.*entferne/;
    await waitFor(() => expect(mockedApi.getIntake).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText(guidance)).toBeInTheDocument());
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(mockedApi.getIntake.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(screen.getByText(guidance)).toBeInTheDocument();
    expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1);
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
    if (entry !== "partially_applied") {
      expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0]?.existingProjectRevision).toBe(2);
      expect(mockedApi.applyIntake.mock.calls[0]?.[1].acceptIncomplete).toBe(entry === "incomplete" ? true : undefined);
    }
    const editor = await openEditor(proposal.workItems[0]!.title);
    closeEditor(editor);
    expect(screen.getByText(guidance)).toBeInTheDocument();
    const reopened = await openEditor(proposal.workItems[0]!.title);
    fireEvent.click(reopened.getByRole("button", { name: correction === "remove" ? "Kein bestehendes Projekt" : /Existing active/ }));
    expect(screen.queryByText(guidance)).not.toBeInTheDocument();
    closeEditor(reopened);
    fireEvent.click(entry === "incomplete" ? screen.getByRole("button", { name: "Unvollständig übernehmen" }) : applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(2));
    expect(mockedApi.applyIntake.mock.calls[1]?.[1].draft?.workItems[0]).toMatchObject({
      existingProjectId: correction === "remove" ? null : 10,
      existingProjectRevision: correction === "remove" ? null : 3,
    });
    expect(await screen.findByRole("heading", { name: "Verarbeitung übernommen" })).toBeInTheDocument();
    expect(screen.queryByText(guidance)).not.toBeInTheDocument();
  });

  it("localizes preclaim guidance in English and discards it when leaving the intake record", async () => {
    const { ApiError } = await vi.importActual<typeof import("../lib/api")>("../lib/api");
    const proposal = { ...draft, calendarEvents: [], workItems: [{
      ...draft.workItems[0]!, relatedCalendarKeys: [], existingProjectId: 10, existingProjectRevision: 2,
    }] };
    const initial = { ...record(), draft: proposal,
      existingProjects: [{ id: 10, title: "Existing active", status: "active", revision: 3 }] };
    const other = { ...record(), id: "i2", draft: { ...proposal, workItems: [{ ...proposal.workItems[0]!, title: "Unrelated review" }] } };
    mockedApi.getIntake.mockImplementation(async (id) => (id === "i1" ? initial : other) as never);
    mockedApi.applyIntake.mockRejectedValueOnce(new ApiError(400, "Review the project destinations.", "intake_draft_invalid", {
      issues: [{ path: ["workItems", 0, "existingProjectId"], code: "invalid_parent", message: "Unavailable" }],
    }));
    function OtherIntake() {
      const navigate = useNavigate();
      return <button onClick={() => navigate("/intake/i2")}>Other intake</button>;
    }
    renderWithProviders(<>
      <Routes><Route path="/intake/:id" element={<IntakeReviewPage />} /></Routes>
      <OtherIntake /><BrowserBackControl />
    </>, { initialEntries: ["/intake/i1"], locale: "en" });
    fireEvent.click(await screen.findByRole("button", { name: "Apply 1 item" }));
    const guidance = /The project destination has changed or is no longer available.*Choose the destination again or remove the association/;
    expect(await screen.findByText(guidance)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Other intake" }));
    await screen.findByRole("heading", { name: "Unrelated review" });
    expect(screen.queryByText(guidance)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    await screen.findByRole("heading", { name: proposal.workItems[0]!.title });
    expect(screen.queryByText(guidance)).not.toBeInTheDocument();
    expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1);
  });

  it.each(["ready", "partially_applied"] as const)("keeps source-only destination recovery from %s editable without automatically reconfirming the stale destination", async (status) => {
    const proposal = structuredClone(draft);
    proposal.calendarEvents = [];
    proposal.workItems = proposal.workItems.map((item) => ({ ...item, relatedCalendarKeys: [] }));
    proposal.workItems[0] = { ...proposal.workItems[0]!, existingProjectId: 10, existingProjectRevision: 2 };
    proposal.retainSourceInPaperless = true;
    const initial = { ...record(status), draft: proposal,
      existingProjects: [{ id: 10, title: "Existing active", status: "active", revision: 2 }] };
    const recovered = { ...initial, status: "ready", revision: 4,
      existingProjects: [{ id: 10, title: "Existing active", status: "active", revision: 3 }],
      applyResults: { work: [], calendar: [], paperlessDocumentIds: [111] }, error: {
      code: "intake_draft_invalid", message: "Review project destinations.", retryable: true,
      details: { issues: [{ path: ["workItems", 0, "existingProjectId"], code: "invalid_parent", message: "Unavailable" }] },
    } };
    mockedApi.getIntake.mockResolvedValueOnce(initial as never).mockResolvedValue(recovered as never);
    const failure = Object.assign(new Error("Review project destinations."), { code: "intake_draft_invalid" });
    mockedApi.applyIntake.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    mockedApi.updateIntakeDraft.mockImplementation(async (_id, body) => ({
      ...recovered, revision: body.expectedRevision + 1, draft: body.draft,
    } as never));
    renderPage();
    if (status === "ready") {
      await screen.findByRole("heading", { name: proposal.workItems[0]!.title });
      fireEvent.click(applyButton());
    } else {
      fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
    }
    await waitFor(() => expect(mockedApi.getIntake).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(applyButton()).not.toBeDisabled());
    expect(screen.getByRole("button", { name: `Bearbeiten: ${proposal.workItems[0]!.title}` })).toBeEnabled();
    expect(screen.queryByText(/Starte die übrigen Schritte aus der Quelle neu/)).not.toBeInTheDocument();
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.getIntake).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(applyButton()).not.toBeDisabled());
    expect(mockedApi.applyIntake.mock.calls[1]?.[1]).toMatchObject({
      expectedRevision: 4, draft: { workItems: [expect.objectContaining({ existingProjectRevision: 2 }), expect.anything()] },
    });
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
    const editor = await openEditor(proposal.workItems[0]!.title);
    fireEvent.click(editor.getByRole("button", { name: /Existing active/ }));
    await waitFor(() => expect(mockedApi.updateIntakeDraft).toHaveBeenCalledWith("i1",
      expect.objectContaining({ expectedRevision: 4, draft: expect.objectContaining({
        retainSourceInPaperless: true,
        workItems: expect.arrayContaining([expect.objectContaining({ existingProjectId: 10, existingProjectRevision: 3 })]),
      }) })), { timeout: 2_000 });
    closeEditor(editor);
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(3));
    expect(mockedApi.applyIntake.mock.calls[2]?.[1]).toMatchObject({
      expectedRevision: 5, draft: { workItems: [expect.objectContaining({ existingProjectRevision: 3 }), expect.anything()] },
    });
  });

  it("shows inherited project destinations and explicitly reconfirms, removes, or replaces them through existing editors", async () => {
    const proposal = structuredClone(draft);
    proposal.calendarEvents = [];
    proposal.workItems = proposal.workItems.map((item) => ({ ...item, relatedCalendarKeys: [] }));
    proposal.workItems[0] = { ...proposal.workItems[0]!, kind: "action",
      existingProjectId: 10, existingProjectRevision: 2 };
    const initial = { ...record(), draft: proposal, existingProjectIndexComplete: false,
      existingProjects: [
        { id: 10, title: "Existing active", status: "active", revision: 3 },
        { id: 11, title: "Existing backlog", status: "backlog", revision: 8 },
      ] };
    mockedApi.getIntake.mockResolvedValue(initial as never);
    mockedApi.updateIntakeDraft.mockImplementation(async (_id, body) => ({ ...initial,
      revision: body.expectedRevision + 1, draft: body.draft } as never));
    renderPage();
    expect(await screen.findAllByText("Bestehendes Projekt: Existing active · Aktiv")).toHaveLength(2);
    expect(screen.getByText(/Zu viele Projekte für den KI-Kontext/)).toBeInTheDocument();
    const title = proposal.workItems[0]!.title;
    let editor = await openEditor(title);
    fireEvent.click(editor.getByRole("button", { name: /Existing backlog/ }));
    await waitFor(() => expect(mockedApi.updateIntakeDraft).toHaveBeenCalledWith("i1",
      expect.objectContaining({ draft: expect.objectContaining({ workItems: expect.arrayContaining([
        expect.objectContaining({ existingProjectId: 11, existingProjectRevision: 8 }),
      ]) }) })), { timeout: 2_000 });
    fireEvent.click(editor.getByRole("button", { name: "Schließen" }));
    expect(screen.getAllByText("Bestehendes Projekt: Existing backlog · Später / noch nicht aktiv")).toHaveLength(2);
    editor = await openEditor(title);
    fireEvent.click(editor.getByRole("button", { name: "Kein bestehendes Projekt" }));
    fireEvent.click(editor.getByRole("button", { name: "Schließen" }));
    expect(screen.queryByText("Bestehendes Projekt: Existing backlog · Später / noch nicht aktiv")).not.toBeInTheDocument();
    editor = await openEditor(title);
    fireEvent.click(editor.getByRole("button", { name: /Existing active/ }));
    fireEvent.change(editor.getByRole("combobox", { name: "Art" }), { target: { value: "project" } });
    fireEvent.click(editor.getByRole("button", { name: "Schließen" }));
    expect(screen.queryByText("Bestehendes Projekt: Existing active · Aktiv")).not.toBeInTheDocument();
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalled());
    expect(mockedApi.applyIntake.mock.calls[0]![1].draft?.workItems[0]).toMatchObject({
      kind: "project", existingProjectId: null, existingProjectRevision: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Reise" })]);
    mockedApi.createIntake.mockResolvedValue({ id: "i1" });
    mockedApi.getIntake.mockReset();
    mockedApi.updateIntakeDraft.mockReset();
    mockedApi.applyIntake.mockReset();
    mockedApi.retryIntake.mockReset();
    mockedApi.getIntake.mockResolvedValue(record() as never);
    mockedApi.updateIntakeDraft.mockImplementation(async (_id, body) => ({ ...record(), revision: 3, draft: body.draft } as never));
    mockedApi.applyIntake.mockResolvedValue({ ...record("applied"), draft: null } as never);
    mockedApi.retryIntake.mockResolvedValue(record() as never);
  });

  it("returns to the exact project capture and file without applying, deleting or creating tasks", async () => {
    const user = userEvent.setup();
    const file = new File(["source"], "booking.pdf", { type: "application/pdf" });
    renderWithProviders(
      <IntakeRoutes>
        <Route path="/projects/:id" element={
          <InteractionScopeProvider captureTarget={{ kind: "story", storyId: 7 }}>
            <QuickAdd />
          </InteractionScopeProvider>
        } />
      </IntakeRoutes>,
      { initialEntries: ["/projects/7"] },
    );
    await user.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "Manual draft");
    setMarkdownValue(screen.getByLabelText("Notizen"), "Manual notes");
    await user.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await user.click(screen.getByRole("button", { name: "3" }));
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.type(screen.getByLabelText("Text"), "  Exact source  ");
    await user.upload(screen.getByLabelText("Datei auswählen", { selector: 'input:not(.visually-hidden)' }), file);
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await screen.findByRole("heading", { name: "Kalender" });
    const back = screen.getByRole("button", { name: "Zurück zur Quelle" });
    expect(back).toHaveFocus();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.body.style.overflow).not.toBe("hidden");
    await user.keyboard("{Escape}");
    await user.click(back);
    expect(await screen.findByRole("dialog")).toBeVisible();
    expect(screen.getByLabelText("Text")).toHaveValue("  Exact source  ");
    expect(screen.getByText("booking.pdf")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Direkt" }));
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Manual draft");
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Manual notes");
    expect(screen.getByText("Ziel: Reise · Priorität: 3")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await screen.findByRole("heading", { name: "Kalender" });
    expect(mockedApi.createIntake.mock.calls[1]?.[0].files?.[0]).toBe(file);
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.deleteIntake).not.toHaveBeenCalled();
    expect(mockedApi.applyIntake).not.toHaveBeenCalled();
    await user.click(applyButton());
    await screen.findByRole("heading", { name: "Verarbeitung übernommen" });
    expect(mockedApi.applyIntake).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Zurück zur Quelle" })).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("Manual draft")).not.toBeInTheDocument();
  });

  it("restores an edited Share after failed analysis despite the scrubbed URL", async () => {
    window.history.replaceState(null, "", "/?title=Original&text=Source#/share");
    mockedApi.getIntake.mockResolvedValue(record("analysis_failed") as never);
    const user = userEvent.setup();
    renderWithProviders(
      <IntakeRoutes><Route path="/share" element={<SharePage />} /></IntakeRoutes>,
      { initialEntries: ["/share"] },
    );
    await user.click(await screen.findByRole("button", { name: "Inhalt bearbeiten" }));
    await user.type(screen.getByLabelText("Titel"), " edited");
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    await user.click(screen.getByRole("button", { name: "Anmerkung hinzufügen" }));
    await user.type(screen.getByLabelText("Notiz"), "Keep annotation");
    await user.click(screen.getByRole("button", { name: "Speichern" }));
    await user.click(screen.getByRole("button", { name: "Mit KI verarbeiten" }));
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await screen.findByRole("heading", { name: /Die Analyse ist fehlgeschlagen/ });
    expect(window.location.search).toBe("");
    await user.type(screen.getByRole("textbox"), "New hint");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      await user.click(screen.getByRole("button", { name: "Zurück zur Quelle" }));
      expect(screen.getByRole("textbox")).toHaveValue("New hint");
      await user.click(screen.getByRole("button", { name: "Zurück zur Quelle" }));
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally {
      confirm.mockRestore();
    }
    expect(await screen.findByRole("heading", { name: "Original edited" })).toBeVisible();
    expect(screen.getByText("Keep annotation")).toBeVisible();
    expect(screen.getByRole("button", { name: "Verarbeiten" })).toHaveFocus();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.applyIntake).not.toHaveBeenCalled();
  });

  it("retains the source after discard fails and retires it after explicit discard succeeds", async () => {
    const user = userEvent.setup();
    mockedApi.deleteIntake.mockRejectedValueOnce(new Error("Delete failed"));
    renderWithProviders(
      <IntakeRoutes>
        <Route path="/today" element={<QuickAdd />} />
      </IntakeRoutes>,
      { initialEntries: ["/today"] },
    );
    await user.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.type(screen.getByLabelText("Text"), "Private source");
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await user.click(await screen.findByRole("button", { name: "Verwerfen" }));
    expect(await screen.findByText("Delete failed")).toBeVisible();
    expect(screen.getByRole("button", { name: "Zurück zur Quelle" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Verwerfen" }));
    await screen.findByRole("button", { name: "Schnell hinzufügen" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("Private source")).not.toBeInTheDocument();
    expect(mockedApi.applyIntake).not.toHaveBeenCalled();
  });

  it("focuses ordinary Apply failures, preserves edits and selection, and retries the recovered revision", async () => {
    const edited = structuredClone(draft);
    edited.calendarEvents[0]!.enabled = false;
    edited.workItems[0]!.title = "Edited anonymous action";
    const initial = { ...record(), draft: edited };
    const recovered = { ...initial, revision: 4, error: { code: "project_driver_required", message: "Choose a project driver.", retryable: true } };
    mockedApi.getIntake.mockResolvedValueOnce(initial as never).mockResolvedValue(recovered as never);
    mockedApi.applyIntake.mockRejectedValueOnce(Object.assign(new Error("Choose a project driver."), { code: "project_driver_required" }));
    renderPage();
    await screen.findByRole("heading", { name: "Edited anonymous action" });
    fireEvent.click(applyButton());
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert).toHaveFocus());
    await waitFor(() => expect(applyButton()).not.toBeDisabled());
    expect(screen.getByRole("heading", { name: "Edited anonymous action" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "In Vorschlag übernehmen: Elternabend" })).not.toBeChecked();
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(2));
    expect(mockedApi.applyIntake.mock.calls[1]?.[1]).toMatchObject({ expectedRevision: 4, draft: edited });
  });

  it("does not display legacy availability as a revisit when canonical revisit is explicitly null", async () => {
    const explicit = structuredClone(draft);
    explicit.calendarEvents = [];
    explicit.workItems = [{ ...explicit.workItems[0]!, relatedCalendarKeys: [], revisitAt: null,
      scheduledDate: "2026-10-16", dueDate: null, notBeforeDate: "2026-10-16", notBeforeAt: "2026-10-16T18:00:00+02:00",
      reminders: [{ kind: "absolute", at: "2026-10-16T17:30:00+02:00" }] }];
    mockedApi.getIntake.mockResolvedValue({ ...record(), draft: explicit } as never);
    renderPage();
    await screen.findByRole("heading", { name: "Rückmeldezettel abgeben" });
    expect(screen.getByRole("button", { name: "+ Wiedervorlage" })).toBeInTheDocument();
    expect(screen.getByText("Source availability: 2026-10-16T18:00:00+02:00")).toBeInTheDocument();
    expect(applyButton()).not.toBeDisabled();
  });

  it("renders compact approval cards without exposing the full editors", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "Kalender" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Elternabend" })).toBeInTheDocument();
    expect(screen.getByText("Machbar")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Rückmeldezettel abgeben" })).toBeInTheDocument();
    expect(screen.getByText("No end time in source; 60 min assumed")).toBeInTheDocument();
    expect(screen.getByText("Dauer angenommen")).toBeInTheDocument();
    expect(screen.getByText("Schulfest")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("Schulfest")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "3 Elemente übernehmen" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "3 Elemente übernehmen" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Verwerfen" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Unvollständig übernehmen" })).not.toBeInTheDocument();
    expect(applyButton().closest(".intake-approval-bar")).toBe(document.querySelector(".intake-review")?.firstElementChild);
    expect(screen.getByRole("button", { name: "Verwerfen" }).closest(".intake-approval-bar")).toBeNull();
    expect(screen.queryByRole("button", { name: "Zurück zur Quelle" })).not.toBeInTheDocument();
  });

  it("accepts inferred local timestamps through the explicit incomplete flow", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        calendarEvents: [{
          ...draft.calendarEvents[0]!,
          startDateTime: "2026-10-08T19:00",
          endDateTime: "2026-10-08T20:00",
        }],
      },
    } as never);
    renderPage();
    expect(await screen.findByText(/Zeitzone .* ergänzt\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "3 Elemente übernehmen" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Unvollständig übernehmen" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Verwerfen" })).toHaveLength(1);
    expect(screen.getByText(/Zeitzone .* ergänzt\./).closest(".intake-approval-summary")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Unvollständig übernehmen" }).closest(".intake-approval-bar"))
      .toBe(document.querySelector(".intake-review")?.firstElementChild);
    expect(document.querySelector(".intake-approval-bar")?.contains(
      screen.getByText(/Zeitzone .* ergänzt\./).closest(".intake-approval-summary"),
    )).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Unvollständig übernehmen" }));
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake.mock.calls[0]?.[1]).toMatchObject({
      acceptIncomplete: true,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Berlin",
    });
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.calendarEvents[0]).toMatchObject({
      startDateTime: "2026-10-08T19:00",
      endDateTime: "2026-10-08T20:00",
    });
  });

  it.each([
    ["2026-01-15T10:30+01:00", "2026-01-15T11:30:00+01:00"],
    ["2026-01-15T10:30Z", "2026-01-15T11:30:00Z"],
  ])("accepts timestamps with missing seconds and an existing offset (%s)", async (startDateTime, endDateTime) => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        calendarEvents: [{
          ...draft.calendarEvents[0]!,
          startDateTime,
          endDateTime,
        }],
      },
    } as never);
    renderPage();

    expect(await screen.findByText(/Fehlende Sekunden werden bei .* ergänzt\./)).toBeInTheDocument();
    expect(screen.queryByText("Nicht übernommene Angaben")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Unvollständig übernehmen" }));
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake.mock.calls[0]?.[1]).toMatchObject({
      acceptIncomplete: true,
    });
  });

  it("renders an empty summary without an editable summary field", async () => {
    mockedApi.getIntake.mockResolvedValue({ ...record(), draft: { ...draft, summary: "" } } as never);
    renderPage();
    await screen.findByRole("heading", { name: "Elternabend" });
    expect(screen.queryByDisplayValue("Schulfest")).not.toBeInTheDocument();
    expect(screen.queryByText("Schulfest")).not.toBeInTheDocument();
  });

  it("renders existing metadata compactly and omits unset controls", async () => {
    renderPage();
    const card = (await screen.findByRole("heading", { name: "Rückmeldezettel abgeben" })).closest("article")!;
    expect(within(card).getByText("Aufgabe")).toBeInTheDocument();
    expect(within(card).getByText("Mira")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Fällig: 02.10.2026" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "+ Geplant für" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "+ Wiedervorlage" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "+ Erinnerung" })).toBeInTheDocument();
    expect(within(card).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(card).queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("renders malformed calendar timestamps without crashing and keeps the card deselectable", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        calendarEvents: [{
          ...draft.calendarEvents[0]!,
          endDateTime: "not-a-date",
        }],
      },
    } as never);
    renderPage();

    const card = (await screen.findByRole("heading", { name: "Elternabend" })).closest("article")!;
    expect(card).toHaveTextContent("Datum nicht erkannt: not-a-date");
    expect(within(card).getByRole("checkbox", { name: "In Vorschlag übernehmen: Elternabend" })).toBeChecked();
    expect(applyButton()).toBeDisabled();
    expect(diagnosticLinks().every((link) => link.getAttribute("href") === "/api/intake/i1")).toBe(true);
    expect(screen.getAllByRole("button", { name: "Verwerfen" })).toHaveLength(1);

    fireEvent.click(within(card).getByRole("checkbox", { name: "In Vorschlag übernehmen: Elternabend" }));
    expect(applyButton()).toBeEnabled();
  });

  it("renders and corrects a malformed absolute reminder timestamp", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        workItems: [{
          ...draft.workItems[0]!,
          reminders: [{ kind: "absolute", at: "not-a-date" }],
        }, draft.workItems[1]!],
      },
    } as never);
    renderPage();

    const card = (await screen.findByRole("heading", { name: "Rückmeldezettel abgeben" })).closest("article")!;
    expect(within(card).getByText("Datum nicht erkannt: not-a-date")).toBeInTheDocument();
    const editor = await openWorkPropertyEditor(
      "Rückmeldezettel abgeben",
      "Erinnerung: Datum nicht erkannt: not-a-date",
    );
    expect(editor.getAllByText("Datum nicht erkannt: not-a-date").length).toBeGreaterThan(0);

    const date = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(date, { target: { value: "10.10.2026" } });
    fireEvent.change(editor.getByLabelText("Uhrzeit"), { target: { value: "08:30" } });
    fireEvent.blur(date);
    expect(applyButton()).toBeEnabled();
    closeEditor(editor);
  });

  it.each(["date-first", "time-first"] as const)(
    "keeps a malformed reminder mounted while correcting it %s",
    async (order) => {
      mockedApi.getIntake.mockResolvedValue({
        ...record(),
        draft: {
          ...draft,
          workItems: [{
            ...draft.workItems[0]!,
            reminders: [{ kind: "absolute", at: "not-a-date" }],
          }, draft.workItems[1]!],
        },
      } as never);
      renderPage();

      const editor = await openWorkPropertyEditor(
        "Rückmeldezettel abgeben",
        "Erinnerung: Datum nicht erkannt: not-a-date",
      );
      const date = editor.getByRole("textbox", { name: "Erinnerung" });
      const time = editor.getByLabelText("Uhrzeit");

      if (order === "date-first") {
        fireEvent.change(date, { target: { value: "10.10.2026" } });
        fireEvent.blur(date);
        expect(date).toHaveValue("10.10.2026");
      } else {
        fireEvent.change(time, { target: { value: "08:30" } });
        expect(time).toHaveValue("08:30");
      }
      if (order === "date-first") {
        expect(screen.getByRole("button", { name: "Unvollständig übernehmen" })).toBeEnabled();
      } else {
        expect(applyButton()).toBeDisabled();
      }

      if (order === "date-first") {
        fireEvent.change(time, { target: { value: "08:30" } });
      } else {
        fireEvent.change(date, { target: { value: "10.10.2026" } });
        fireEvent.blur(date);
      }

      expect(editor.getByRole("textbox", { name: "Erinnerung" })).toBe(date);
      expect(time).toHaveValue("10:30");
      expect(applyButton()).toBeEnabled();
      closeEditor(editor);
      fireEvent.click(applyButton());
      await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
      expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0]?.reminders).toHaveLength(1);
      expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0]?.reminders[0]).toMatchObject({
        kind: "absolute",
      });
    },
  );

  it.each(["date-first", "time-first"] as const)(
    "keeps a malformed calendar timestamp mounted while correcting it %s",
    async (order) => {
      mockedApi.getIntake.mockResolvedValue({
        ...record(),
        draft: {
          ...draft,
          calendarEvents: [{
            ...draft.calendarEvents[0]!,
            endDateTime: "not-a-date",
          }],
        },
      } as never);
      renderPage();

      const editor = await openEditor("Elternabend");
      const date = editor.getByRole("textbox", { name: "Ende" });
      const times = editor.getAllByLabelText("Uhrzeit");
      const time = times[1]!;

      if (order === "date-first") {
        fireEvent.change(date, { target: { value: "08.10.2026" } });
        fireEvent.blur(date);
        expect(date).toHaveValue("08.10.2026");
      } else {
        fireEvent.change(time, { target: { value: "20:30" } });
        expect(time).toHaveValue("20:30");
      }
      expect(applyButton()).toBeDisabled();

      if (order === "date-first") {
        fireEvent.change(time, { target: { value: "20:30" } });
      } else {
        fireEvent.change(date, { target: { value: "08.10.2026" } });
        fireEvent.blur(date);
      }

      expect(editor.getByRole("textbox", { name: "Ende" })).toBe(date);
      expect(time).toHaveValue("22:30");
      expect(applyButton()).toBeEnabled();
      closeEditor(editor);
      fireEvent.click(applyButton());
      await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
      expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.calendarEvents[0]?.endDateTime).toBeTruthy();
      expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.calendarEvents[0]?.endDateTime).not.toBe("not-a-date");
    },
  );

  it("clears a malformed reminder explicitly without clearing it on partial input", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        workItems: [{
          ...draft.workItems[0]!,
          reminders: [{ kind: "absolute", at: "not-a-date" }],
        }, draft.workItems[1]!],
      },
    } as never);
    renderPage();

    const editor = await openWorkPropertyEditor(
      "Rückmeldezettel abgeben",
      "Erinnerung: Datum nicht erkannt: not-a-date",
    );
    fireEvent.change(editor.getByRole("textbox", { name: "Erinnerung" }), {
      target: { value: "10.10.2026" },
    });
    fireEvent.blur(editor.getByRole("textbox", { name: "Erinnerung" }));
    expect(editor.getByRole("button", { name: "Erinnerung entfernen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unvollständig übernehmen" })).toBeEnabled();

    fireEvent.click(editor.getByRole("button", { name: "Datum und Uhrzeit löschen" }));
    expect(applyButton()).toBeEnabled();
    closeEditor(editor);
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0]?.reminders).toEqual([]);
  });

  it.each([
    ["Fällig", "dueDate"],
    ["Geplant für", "scheduledDate"],
    ["Wiedervorlage", "notBeforeDate"],
  ] as const)("keeps the malformed %s editor reachable", async (buttonLabel, field) => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        workItems: [{
          ...draft.workItems[0]!,
          [field]: "not-a-date",
        },
          draft.workItems[1]!],
      },
    } as never);
    renderPage();

    const card = (await screen.findByRole("heading", { name: "Rückmeldezettel abgeben" })).closest("article")!;
    const pill = within(card).getByRole("button", { name: new RegExp(`${buttonLabel}:.*not-a-date`) });
    fireEvent.click(pill);
    const editor = within(await screen.findByRole("dialog"));
    const input = editor.getByRole("textbox", { name: buttonLabel });
    expect(input).toHaveValue("not-a-date");

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(applyButton()).toBeEnabled();
    closeEditor(editor);
  });

  it("opens focused editors and cancels authored title and notes without changing the draft", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        workItems: [
          { ...draft.workItems[0]!, notes: "Original **note**" },
          draft.workItems[1]!,
        ],
      },
    } as never);
    renderPage();
    const editor = await openEditor("Rückmeldezettel abgeben");
    expect(editor.getByRole("combobox", { name: "Art" })).toBeInTheDocument();
    expect(editor.queryByRole("group", { name: "Zuständig" })).not.toBeInTheDocument();
    expect(editor.getByText("Original", { exact: false })).toBeInTheDocument();

    fireEvent.click(editTitleButton(editor));
    fireEvent.change(editor.getByRole("textbox", { name: "Titel" }), {
      target: { value: "Uncommitted title" },
    });
    fireEvent.click(editor.getByRole("button", { name: "Abbrechen" }));
    fireEvent.click(authoredField(editor, "Notizen").getByRole("button", { name: "Bearbeiten" }));
    setMarkdownValue(editor.getByRole("textbox", { name: "Notizen" }), "Uncommitted note");
    fireEvent.click(editor.getByRole("button", { name: "Abbrechen" }));
    closeEditor(editor);

    expect(screen.getByRole("heading", { name: "Rückmeldezettel abgeben" })).toBeInTheDocument();
    expect(screen.getByText("Original", { exact: false })).toBeInTheDocument();
    expect(screen.queryByText("Uncommitted title")).not.toBeInTheDocument();
    expect(screen.queryByText("Uncommitted note")).not.toBeInTheDocument();
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
  });

  it("cancels calendar authored edits without changing the intake draft", async () => {
    renderPage();
    const editor = await openEditor("Elternabend");
    const title = editor.getByRole("textbox", { name: "Titel" });
    fireEvent.change(title, { target: { value: "Uncommitted event title" } });
    fireEvent.click(editor.getByRole("button", { name: "Abbrechen" }));
    expect(title).toHaveValue("Elternabend");
    closeEditor(editor);
    expect(screen.getByRole("heading", { name: "Elternabend" })).toBeInTheDocument();
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
  });

  it("updates owner selection immediately in the intake draft", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "Zuständig: Mira");
    expect(editor.getByRole("group", { name: "Zuständig" })).toBeInTheDocument();
    fireEvent.click(editor.getByRole("button", { name: "Gemeinsam" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0]?.ownerMemberId).toBeNull();
  });

  it("opens unset pills in focused editors and updates only the selected property", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Geplant für");
    expect(editor.getByRole("textbox", { name: "Geplant für" })).toBeInTheDocument();
    expect(editor.queryByLabelText("Fällig")).not.toBeInTheDocument();
    expect(editor.queryByLabelText("Wiedervorlage")).not.toBeInTheDocument();
    const date = editor.getByRole("textbox", { name: "Geplant für" });
    fireEvent.change(date, { target: { value: "12.10.2026" } });
    fireEvent.blur(date);
    closeEditor(editor);

    const card = screen.getByRole("heading", { name: "Rückmeldezettel abgeben" }).closest("article")!;
    const scheduledPill = within(card).getByRole("button", { name: "Geplant für: 12.10.2026" });
    expect(scheduledPill).toBeInTheDocument();
    fireEvent.click(scheduledPill);
    const focusedEditor = within(await screen.findByRole("dialog"));
    expect(focusedEditor.getByRole("textbox", { name: "Geplant für" })).toHaveValue("12.10.2026");
    expect(focusedEditor.queryByLabelText("Fällig")).not.toBeInTheDocument();
    expect(focusedEditor.queryByLabelText("Wiedervorlage")).not.toBeInTheDocument();
    closeEditor(focusedEditor);
  });

  it("autosaves a valid committed property edit normally", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "Fällig: 02.10.2026");
    vi.useFakeTimers();
    const date = editor.getByRole("textbox", { name: "Fällig" });
    fireEvent.change(date, { target: { value: "20.10.2026" } });
    fireEvent.blur(date);
    expect(applyButton()).toBeEnabled();
    closeEditor(editor);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    expect(mockedApi.updateIntakeDraft.mock.calls[0]?.[1].draft.workItems[0]).toMatchObject({
      dueDate: "2026-10-20",
      scheduledDate: null,
      notBeforeDate: null,
      reminders: [],
    });
  });

  it("clears an invalid local date when its focused editor is dismissed", async () => {
    renderPage();
    const editor = await openEditor("Elternabend");
    const start = editor.getByRole("textbox", { name: "Beginn" });
    fireEvent.change(start, { target: { value: "32.13.2026" } });
    fireEvent.blur(start);
    expect(start).toHaveAttribute("aria-invalid", "true");
    closeEditor(editor);
    const card = screen.getByRole("heading", { name: "Elternabend" }).closest("article")!;
    expect(within(card).queryByText(/Ungültige Datumseingabe/)).not.toBeInTheDocument();
    expect(applyButton()).toBeEnabled();
    const reopenedEditor = await openEditor("Elternabend");
    const reopenedStart = reopenedEditor.getByRole("textbox", { name: "Beginn" });
    expect(reopenedStart).toHaveValue("08.10.2026");
    expect(applyButton()).toBeEnabled();
    closeEditor(reopenedEditor);
  });

  it("uses the enabled proposal count and allows disabled cards to be restored", async () => {
    renderPage();
    const eventCard = (await screen.findByRole("heading", { name: "Elternabend" })).closest("article")!;
    expect(applyButton()).toHaveTextContent("3 Elemente übernehmen");
    fireEvent.click(within(eventCard).getByRole("checkbox", { name: "In Vorschlag übernehmen: Elternabend" }));
    expect(eventCard).toHaveClass("intake-proposal-disabled");
    expect(applyButton()).toHaveTextContent("2 Elemente übernehmen");
    fireEvent.click(within(eventCard).getByRole("checkbox", { name: "In Vorschlag übernehmen: Elternabend" }));
    expect(eventCard).not.toHaveClass("intake-proposal-disabled");
    expect(applyButton()).toHaveTextContent("3 Elemente übernehmen");
  });

  it("clears fields that are illegal when changing the proposed work kind", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        workItems: [
          {
            ...draft.workItems[0]!,
            scheduledDate: "2026-10-03",
            notBeforeDate: "2026-10-04",
            notBeforeAt: "2026-10-04T00:00:00.000Z",
            reminders: [{ kind: "absolute", at: "2026-10-02T08:00:00.000Z" }],
            needsClarification: true,
          },
          draft.workItems[1]!,
        ],
      },
    } as never);
    renderPage();
    const editor = await openEditor("Rückmeldezettel abgeben");
    fireEvent.change(editor.getByRole("combobox", { name: "Art" }), {
      target: { value: "project" },
    });
    closeEditor(editor);
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0]).toMatchObject({
      kind: "project",
      scheduledDate: null,
      notBeforeDate: null,
      notBeforeAt: null,
      reminders: [],
      needsClarification: false,
    });
  });

  it.each([
    ["Beginn", "Elternabend", null],
    ["Ende", "Elternabend", null],
    ["Fällig", "Rückmeldezettel abgeben", "Fällig: 02.10.2026"],
    ["Geplant für", "Rückmeldezettel abgeben", "+ Geplant für"],
    ["Erinnerung", "Rückmeldezettel abgeben", "+ Erinnerung"],
  ])("blocks Apply for an invalid %s date while visible and clears it on dismiss", async (label, title, propertyName) => {
    renderPage();
    const editor = propertyName
      ? await openWorkPropertyEditor(title, propertyName)
      : await openEditor(title);
    const input = editor.getByRole("textbox", { name: label });
    expect(input).toHaveAttribute("type", "text");
    fireEvent.change(input, { target: { value: "32.13.2026" } });
    fireEvent.blur(input);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(editor.getByText("Datum nicht erkannt")).toHaveAttribute("role", "alert");
    expect(applyButton()).toBeDisabled();
    closeEditor(editor);
    expect(applyButton()).toBeEnabled();
    const card = screen.getByRole("heading", { name: title }).closest("article")!;
    expect(within(card).queryByText(/Ungültige Datumseingabe/)).not.toBeInTheDocument();
    const reopenedEditor = propertyName
      ? await openWorkPropertyEditor(title, propertyName)
      : await openEditor(title);
    const reopenedInput = reopenedEditor.getByRole("textbox", { name: label });
    expect(reopenedInput).toHaveValue(
      label === "Beginn" ? "08.10.2026" :
      label === "Ende" ? "08.10.2026" :
      label === "Fällig" ? "02.10.2026" : "",
    );
    expect(applyButton()).toBeEnabled();
    closeEditor(reopenedEditor);
  });

  it("forgets invalid calendar and work dates when their controls disappear", async () => {
    renderPage();
    const eventEditor = await openEditor("Elternabend");
    const start = eventEditor.getByRole("textbox", { name: "Beginn" });
    fireEvent.change(start, { target: { value: "32.13.2026" } });
    fireEvent.blur(start);
    expect(start).toHaveAttribute("aria-invalid", "true");
    expect(applyButton()).toBeDisabled();
    fireEvent.click(eventEditor.getByRole("checkbox", { name: "Ganztägig" }));
    expect(eventEditor.getByLabelText("Beginn")).toHaveAttribute("type", "date");
    expect(applyButton()).toBeEnabled();
    closeEditor(eventEditor);

    const workEditor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "Fällig: 02.10.2026");
    const due = workEditor.getByRole("textbox", { name: "Fällig" });
    fireEvent.change(due, { target: { value: "32.13.2026" } });
    fireEvent.blur(due);
    expect(due).toHaveAttribute("aria-invalid", "true");
    expect(applyButton()).toBeDisabled();
    closeEditor(workEditor);
    expect(applyButton()).toBeEnabled();
    const contentEditor = await openEditor("Rückmeldezettel abgeben");
    fireEvent.change(contentEditor.getByRole("combobox", { name: "Art" }), { target: { value: "reference" } });
    expect(contentEditor.queryByLabelText("Fällig")).not.toBeInTheDocument();
    expect(applyButton()).toBeEnabled();
    closeEditor(contentEditor);
  });

  it("preserves an absolute reminder row identity while editing its time", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Erinnerung");
    const initialDate = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(initialDate, { target: { value: "10.10.2026" } });
    fireEvent.change(editor.getByLabelText("Uhrzeit"), { target: { value: "08:00" } });
    fireEvent.blur(initialDate);

    const date = editor.getByRole("textbox", { name: "Erinnerung" });
    const time = editor.getByLabelText("Uhrzeit");
    time.focus();
    fireEvent.change(time, { target: { value: "09:15" } });

    expect(document.activeElement).toBe(time);
    expect(editor.getByRole("textbox", { name: "Erinnerung" })).toBe(date);
    date.focus();
    fireEvent.change(date, { target: { value: "11.10.2026" } });
    expect(document.activeElement).toBe(date);
  });

  it("keeps reminder A blocked when reminder B is added or edited", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Erinnerung");
    let first = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(first, { target: { value: "10.10.2026" } });
    fireEvent.change(editor.getByLabelText("Uhrzeit"), { target: { value: "08:00" } });
    fireEvent.blur(first);
    first = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(first, { target: { value: "kein Datum" } });
    fireEvent.blur(first);
    expect(applyButton()).toBeDisabled();
    fireEvent.click(editor.getByRole("button", { name: "+ Erinnerung" }));
    expect(editor.getAllByRole("textbox", { name: "Erinnerung" })).toHaveLength(2);
    expect(applyButton()).toBeDisabled();
    const second = editor.getAllByRole("textbox", { name: "Erinnerung" })[1]!;
    fireEvent.change(second, { target: { value: "10.10.2026" } });
    fireEvent.blur(second);
    expect(editor.getAllByRole("textbox", { name: "Erinnerung" })[0]).toHaveValue("kein Datum");
    expect(applyButton()).toBeDisabled();
  });

  it("removes a reminder validity blocker only with the invalid row", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Erinnerung");
    const first = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(first, { target: { value: "10.10.2026" } });
    fireEvent.change(editor.getByLabelText("Uhrzeit"), { target: { value: "08:00" } });
    fireEvent.blur(first);
    fireEvent.click(editor.getByRole("button", { name: "+ Erinnerung" }));
    const rows = editor.getAllByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(rows[1]!, { target: { value: "kein Datum" } });
    fireEvent.blur(rows[1]!);
    expect(applyButton()).toBeDisabled();
    fireEvent.click(editor.getAllByRole("button", { name: "Erinnerung entfernen" })[1]!);
    expect(applyButton()).toBeEnabled();
  });

  it("keeps an invalid reminder blocked when an earlier row is removed", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Erinnerung");
    const first = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(first, { target: { value: "10.10.2026" } });
    fireEvent.change(editor.getByLabelText("Uhrzeit"), { target: { value: "08:00" } });
    fireEvent.blur(first);
    fireEvent.click(editor.getByRole("button", { name: "+ Erinnerung" }));
    const rows = editor.getAllByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(rows[1]!, { target: { value: "kein Datum" } });
    fireEvent.blur(rows[1]!);
    expect(applyButton()).toBeDisabled();
    const survivingRow = rows[1]!;
    fireEvent.click(editor.getAllByRole("button", { name: "Erinnerung entfernen" })[0]!);
    expect(editor.getByRole("textbox", { name: "Erinnerung" })).toBe(survivingRow);
    expect(applyButton()).toBeDisabled();
  });

  it("preserves reminder validity while a card is disabled and re-enabled", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Erinnerung");
    let first = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(first, { target: { value: "10.10.2026" } });
    fireEvent.change(editor.getByLabelText("Uhrzeit"), { target: { value: "08:00" } });
    fireEvent.blur(first);
    first = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(first, { target: { value: "kein Datum" } });
    fireEvent.blur(first);
    const checkbox = screen.getByRole("checkbox", {
      name: "In Vorschlag übernehmen: Rückmeldezettel abgeben",
    });
    fireEvent.click(checkbox);
    expect(applyButton()).toBeEnabled();
    fireEvent.click(checkbox);
    expect(applyButton()).toBeDisabled();
  });

  it("does not retain reminder validity from a replaced proposal", async () => {
    const conflictedDraft: IntakeDraft = {
      ...draft,
      workItems: [{
        ...draft.workItems[0]!,
        needsClarification: true,
        reminders: [{ kind: "absolute", at: "not-a-date" }],
      }, draft.workItems[1]!],
    };
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: conflictedDraft,
    } as never);
    mockedApi.retryIntake.mockResolvedValue({
      ...record(),
      draft: { ...draft, summary: "Neue Analyse" },
    } as never);
    renderPage();
    const card = (await screen.findByRole("heading", { name: "Rückmeldezettel abgeben" })).closest("article")!;
    fireEvent.click(within(card).getByRole("button", { name: /^Erinnerung:/ }));
    const editor = within(await screen.findByRole("dialog"));
    const first = editor.getByRole("textbox", { name: "Erinnerung" });
    fireEvent.change(first, { target: { value: "kein Datum" } });
    fireEvent.blur(first);
    expect(applyButton()).toBeDisabled();
    closeEditor(editor);
    fireEvent.click(screen.getByRole("button", { name: "Erneut analysieren" }));
    await waitFor(() => expect(screen.getByText("Neue Analyse")).toBeInTheDocument());
    expect(screen.queryByDisplayValue("kein Datum")).not.toBeInTheDocument();
    expect(applyButton()).toBeEnabled();
  });

  it.each([
    ["calendar", { ...draft, workItems: [] }],
    ["work", { ...draft, calendarEvents: [] }],
  ])("only displays the %s heading when that section has items", async (section, sectionDraft) => {
    mockedApi.getIntake.mockResolvedValue({ ...record(), draft: sectionDraft } as never);
    renderPage();
    expect(await screen.findByRole("heading", { name: "Vorschlag prüfen" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Kalender" }) !== null).toBe(section === "calendar");
    expect(screen.queryByRole("heading", { name: "Machbar" }) !== null).toBe(section === "work");
  });

  it("shows the offline hint while applying without an online Home Assistant worker", async () => {
    mockedApi.getIntake.mockResolvedValue({ ...record("applying"), homeAssistant: { workerOnline: false } } as never);
    renderPage();
    expect(await screen.findByText("Wird übernommen …")).toBeInTheDocument();
    expect(screen.getByText("Home Assistant ist gerade nicht erreichbar – die Verarbeitung läuft weiter, sobald es wieder online ist.")).toHaveAttribute("role", "status");
  });

  it("uses localized all-day and kind choices with date-only inputs", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: { ...draft, calendarEvents: [{ ...draft.calendarEvents[0]!, allDay: true, startDate: "2026-10-08", endDate: "2026-10-08", startDateTime: null, endDateTime: null }] },
    } as never);
    renderPage();
    const editor = await openEditor("Elternabend");
    expect(editor.getByRole("checkbox", { name: "Ganztägig" })).toBeChecked();
    expect(editor.getByLabelText("Beginn")).toHaveAttribute("type", "date");
    expect(editor.getByLabelText("Ende")).toHaveAttribute("type", "date");
    closeEditor(editor);
    const workEditor = await openEditor("Rückmeldezettel abgeben");
    const kind = workEditor.getByRole("combobox", { name: "Art" });
    expect(within(kind).getByRole("option", { name: "Aufgabe" })).toBeInTheDocument();
    expect(within(kind).getByRole("option", { name: "Projekt" })).toBeInTheDocument();
    expect(within(kind).getByRole("option", { name: "Material" })).toBeInTheDocument();
    closeEditor(workEditor);
    const eventEditor = await openEditor("Elternabend");
    fireEvent.change(eventEditor.getByLabelText("Ende"), { target: { value: "2026-10-09" } });
    closeEditor(eventEditor);
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.calendarEvents[0]?.endDate).toBe("2026-10-09");
  });

  it("writes calendar and reminder local date/time controls as canonical ISO values", async () => {
    renderPage();
    const eventEditor = await openEditor("Elternabend");
    const eventStart = eventEditor.getByLabelText("Beginn");
    fireEvent.change(eventStart, { target: { value: "09.10.2026" } });
    fireEvent.blur(eventStart);
    fireEvent.change(eventEditor.getAllByLabelText("Uhrzeit")[0]!, { target: { value: "16:30" } });
    const eventEnd = eventEditor.getByLabelText("Ende");
    fireEvent.change(eventEnd, { target: { value: "09.10.2026" } });
    fireEvent.blur(eventEnd);
    closeEditor(eventEditor);
    const workEditor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "Fällig: 02.10.2026");
    const due = workEditor.getByLabelText("Fällig");
    fireEvent.change(due, { target: { value: "20.10.2026" } });
    fireEvent.blur(due);
    closeEditor(workEditor);
    const planningEditor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Geplant für");
    const scheduled = planningEditor.getByLabelText("Geplant für");
    fireEvent.change(scheduled, { target: { value: "11.10.2026" } });
    fireEvent.blur(scheduled);
    closeEditor(planningEditor);
    const reminderEditor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Erinnerung");
    const reminder = reminderEditor.getByLabelText("Erinnerung");
    fireEvent.change(reminder, { target: { value: "10.10.2026" } });
    fireEvent.blur(reminder);
    fireEvent.change(reminderEditor.getByLabelText("Uhrzeit"), { target: { value: "08:30" } });
    closeEditor(reminderEditor);
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    const applied = mockedApi.applyIntake.mock.calls[0]![1].draft!;
    expect(applied.calendarEvents[0]?.startDateTime).toBe(new Date(2026, 9, 9, 16, 30).toISOString());
    expect(applied.workItems[0]).toMatchObject({
      dueDate: "2026-10-20",
      scheduledDate: "2026-10-11",
      reminders: [{ kind: "absolute", at: new Date(2026, 9, 10, 8, 30).toISOString() }],
    });
  });

  it("changes the apply payload only after Übernehmen and cascades parent disabling", async () => {
    renderPage();
    const eventEditor = await openEditor("Elternabend");
    await changeTitle(eventEditor, "Neuer Elternabend");
    closeEditor(eventEditor);
    const parent = (await screen.findByRole("heading", { name: "Rückmeldezettel abgeben" })).closest("article")!;
    fireEvent.click(within(parent).getByRole("checkbox", { name: "In Vorschlag übernehmen: Rückmeldezettel abgeben" }));
    const child = screen.getByRole("checkbox", { name: "In Vorschlag übernehmen: Formular mitbringen" });
    expect(child).not.toBeChecked();
    expect(mockedApi.applyIntake).not.toHaveBeenCalled();
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalled());
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.calendarEvents[0]?.title).toBe("Neuer Elternabend");
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[1]?.enabled).toBe(false);
  });

  it("does not autosave a loaded draft when only its revision is present", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Elternabend" });
    vi.useFakeTimers();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
  });

  it("debounces one actual edit by one second", async () => {
    renderPage();
    const editor = await openEditor("Elternabend");
    vi.useFakeTimers();
    await changeTitle(editor, "Neuer Termin");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    expect(mockedApi.updateIntakeDraft.mock.calls[0]?.[1].draft.calendarEvents[0]?.title).toBe("Neuer Termin");
  });

  it("saves edits made during an in-flight autosave using the newest revision", async () => {
    let finishFirst!: (value: ReturnType<typeof record>) => void;
    const firstSave = new Promise<ReturnType<typeof record>>((resolve) => {
      finishFirst = resolve;
    });
    mockedApi.updateIntakeDraft
      .mockReturnValueOnce(firstSave as never)
      .mockImplementation(async (_id, body) => ({ ...record(), revision: 4, draft: body.draft } as never));
    renderPage();
    const editor = await openEditor("Elternabend");
    vi.useFakeTimers();
    await changeTitle(editor, "Erster Stand");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    await changeTitle(editor, "Neuester Stand");
    await act(async () => {
      finishFirst({ ...record(), revision: 3, draft: mockedApi.updateIntakeDraft.mock.calls[0]![1].draft } as never);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(2);
    expect(mockedApi.updateIntakeDraft.mock.calls[1]?.[1]).toMatchObject({
      expectedRevision: 3,
      draft: { calendarEvents: [expect.objectContaining({ title: "Neuester Stand" })] },
    });
  });

  it("waits for a pending draft save before applying with its returned revision", async () => {
    let finishSave!: (value: ReturnType<typeof record>) => void;
    const save = new Promise<ReturnType<typeof record>>((resolve) => {
      finishSave = resolve;
    });
    mockedApi.updateIntakeDraft.mockReturnValueOnce(save as never);
    renderPage();
    const editor = await openEditor("Elternabend");
    vi.useFakeTimers();
    await changeTitle(editor, "Aktualisiert");
    closeEditor(editor);
    fireEvent.click(applyButton());
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    expect(mockedApi.applyIntake).not.toHaveBeenCalled();
    await act(async () => {
      finishSave({ ...record(), revision: 3, draft: mockedApi.updateIntakeDraft.mock.calls[0]![1].draft } as never);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1);
    expect(mockedApi.applyIntake.mock.calls[0]?.[1]).toMatchObject({
      expectedRevision: 3,
      draft: { calendarEvents: [expect.objectContaining({ title: "Aktualisiert" })] },
    });
  });

  it("reconciles one stale-write response without autosaving the rejected snapshot again", async () => {
    mockedApi.getIntake
      .mockResolvedValueOnce(record() as never)
      .mockResolvedValueOnce({
        ...record(),
        revision: 3,
        draft: { ...draft, calendarEvents: [{ ...draft.calendarEvents[0]!, title: "Server update" }] },
      } as never);
    mockedApi.updateIntakeDraft.mockRejectedValueOnce(
      Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" }),
    );
    renderPage();
    const editor = await openEditor("Elternabend");
    vi.useFakeTimers();
    await changeTitle(editor, "Local update");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mockedApi.getIntake).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("heading", { name: "Server update" })).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
  });

  it("saves an unresolved timed-event draft, then saves the corrected end exactly once more", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: {
        ...draft,
        calendarEvents: [{
          ...draft.calendarEvents[0],
          allDay: true,
          startDate: "2026-10-08",
          endDate: "2026-10-08",
          startDateTime: null,
          endDateTime: null,
        }],
      },
    } as never);
    renderPage();
    const eventEditor = await openEditor("Elternabend");
    vi.useFakeTimers();
    fireEvent.click(eventEditor.getByRole("checkbox", { name: "Ganztägig" }));
    expect(applyButton()).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    const endDate = eventEditor.getByLabelText("Ende");
    fireEvent.change(endDate, { target: { value: "08.10.2026" } });
    fireEvent.blur(endDate);
    fireEvent.change(eventEditor.getAllByLabelText("Uhrzeit")[1]!, { target: { value: "20:00" } });
    closeEditor(eventEditor);
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(2);
  });

  it("does not retry a non-stale rejected snapshot until the draft changes", async () => {
    mockedApi.updateIntakeDraft
      .mockRejectedValueOnce(new Error("Save unavailable"))
      .mockImplementation(async (_id, body) => ({ ...record(), revision: 3, draft: body.draft } as never));
    renderPage();
    const editor = await openEditor("Elternabend");
    vi.useFakeTimers();
    await changeTitle(editor, "First edit");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByRole("alert")).toHaveTextContent("Save unavailable");
    expect(diagnosticLinks().every((link) => link.getAttribute("href") === "/api/intake/i1")).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    await changeTitle(editor, "Second edit");
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(2);
    expect(mockedApi.updateIntakeDraft.mock.calls[1]?.[1].draft.calendarEvents[0]?.title).toBe("Second edit");
    expect(screen.queryByText("Save unavailable")).not.toBeInTheDocument();
  });

  it.each([
    ["calendar_not_configured", "Kein Kalender ist konfiguriert."],
    ["calendar_not_writable", "Der Kalender kann nicht beschrieben werden."],
    ["intake_source_retention_failed", "Das Original konnte nicht behalten werden."],
    ["unexpected_error", "Etwas ist schiefgelaufen."],
  ])("shows localized Apply failure %s and permits retry with the same draft", async (code, message) => {
    mockedApi.applyIntake.mockRejectedValueOnce(
      Object.assign(new Error("raw API text"), { name: "ApiError", code }),
    );
    renderPage();
    await screen.findByRole("heading", { name: "Elternabend" });
    fireEvent.click(applyButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(diagnosticLinks().every((link) => link.getAttribute("href") === "/api/intake/i1")).toBe(true);
    expect(screen.getByRole("heading", { name: "Elternabend" })).toBeInTheDocument();
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it("saves the first corrective edit with the recovered breakdown revision after Apply fails", async () => {
    const breakdownDraft: IntakeDraft = {
      ...draft, calendarEvents: [], warnings: [],
      workItems: draft.workItems.map((item, index) => ({ ...item,
        key: index === 0 ? "existing-task" : "step",
        parentKey: index === 0 ? null : "existing-task",
        ownerMemberId: null, dueDate: null, relatedCalendarKeys: [],
      })),
    };
    const initial = { ...record(), breakdown: { taskId: 7, instruction: "Small steps" }, draft: breakdownDraft };
    mockedApi.getIntake.mockResolvedValueOnce(initial as never)
      .mockResolvedValue({ ...initial, revision: 4 } as never);
    mockedApi.applyIntake.mockRejectedValueOnce(
      Object.assign(new Error("Cannot convert"), { name: "ApiError", code: "role_conversion_invalid" }),
    );
    mockedApi.updateIntakeDraft.mockImplementation(async (_id, body) => ({
      ...initial, revision: 5, draft: body.draft,
    } as never));
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Geprüfte Änderungen übernehmen" }));
    await waitFor(() => expect(mockedApi.getIntake).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "Geprüfte Änderungen übernehmen" })).toBeEnabled());
    const editor = await openEditor("Formular mitbringen");
    vi.useFakeTimers();
    await changeTitle(editor, "Corrected step");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(mockedApi.updateIntakeDraft).toHaveBeenCalledTimes(1);
    expect(mockedApi.updateIntakeDraft.mock.calls[0]?.[1]).toMatchObject({ expectedRevision: 4 });
    expect(mockedApi.updateIntakeDraft.mock.calls[0]?.[1].draft.workItems[1]!.title).toBe("Corrected step");
  });

  it("renders validation errors against the actual non-first calendar event", async () => {
    const secondEvent = {
      ...draft.calendarEvents[0]!,
      key: "second",
      title: "Zweiter Termin",
      endDateTime: null,
    };
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: { ...draft, calendarEvents: [draft.calendarEvents[0]!, secondEvent] },
    } as never);
    renderPage();
    const firstCard = (await screen.findByRole("heading", { name: "Elternabend" })).closest("article")!;
    const secondCard = screen.getByRole("heading", { name: "Zweiter Termin" }).closest("article")!;
    expect(within(firstCard).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(secondCard).getByText("Enabled timed events require an end.")).toBeInTheDocument();
    const editor = await openEditor("Zweiter Termin");
    expect(editor.getByText("Enabled timed events require an end.")).toBeInTheDocument();
  });

  it("shows a warning when an all-day event transitions to a timed event without an end", async () => {
    const allDayEvent = {
      ...draft.calendarEvents[0]!,
      allDay: true,
      startDate: "2026-10-08",
      endDate: "2026-10-08",
      startDateTime: null,
      endDateTime: null,
    };
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: { ...draft, calendarEvents: [allDayEvent] },
    } as never);
    renderPage();
    const editor = await openEditor("Elternabend");
    fireEvent.click(editor.getByRole("checkbox", { name: "Ganztägig" }));
    const card = screen.getByRole("heading", { name: "Elternabend" }).closest("article")!;
    expect(within(card).getByText("Bitte eine Endzeit ergänzen; es wird keine Dauer angenommen.")).toBeInTheDocument();
    expect(editor.getByLabelText("Ende")).toHaveValue("");
  });

  it("supports a date-only revisit without reintroducing legacy availability", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Wiedervorlage");
    const date = editor.getByRole("textbox", { name: "Wiedervorlage" });
    fireEvent.change(date, { target: { value: "12.10.2026" } });
    fireEvent.blur(date);
    closeEditor(editor);
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalled());
    const availability = mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0];
    expect(availability?.notBeforeDate).toBeNull();
    expect(availability?.notBeforeAt).toBeNull();
    expect(availability?.revisitAt).toBe("2026-10-12T04:00:00Z");
  });

  it("changes a timed availability date and clears both date and time fields", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "+ Wiedervorlage");
    const date = editor.getByRole("textbox", { name: "Wiedervorlage" });
    fireEvent.change(date, { target: { value: "12.10.2026" } });
    fireEvent.blur(date);
    fireEvent.click(editor.getByRole("checkbox", { name: "Uhrzeit" }));
    fireEvent.change(editor.getByDisplayValue("06:00"), { target: { value: "17:30" } });
    fireEvent.change(date, { target: { value: "13.10.2026" } });
    fireEvent.blur(date);
    expect(date).toHaveValue("13.10.2026");
    expect(editor.getByDisplayValue("17:30")).toBeInTheDocument();
    fireEvent.change(date, { target: { value: "" } });
    fireEvent.blur(date);
    expect(date).toHaveValue("");
    expect(editor.getByRole("checkbox", { name: "Uhrzeit" })).toBeDisabled();
    closeEditor(editor);
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalled());
    const availability = mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0];
    expect(availability?.notBeforeDate).toBeNull();
    expect(availability?.notBeforeAt).toBeNull();
  });

  it("retries analysis failures", async () => {
    mockedApi.getIntake.mockResolvedValue(record("analysis_failed", {
      code: "ai_task_failed", message: "Analyse fehlgeschlagen", retryable: true,
    }) as never);
    renderPage();
    expect(await screen.findByText("Analyse fehlgeschlagen")).toBeInTheDocument();
    const diagnostics = screen.getByRole("link", { name: "Diagnosedaten öffnen" });
    expect(diagnostics).toHaveAttribute("href", "/api/intake/i1");
    expect(diagnostics).toHaveAttribute("target", "_blank");
    expect(diagnostics).toHaveAttribute("rel", "noopener noreferrer");
    fireEvent.click(screen.getByRole("button", { name: "Erneut analysieren" }));
    await waitFor(() => expect(mockedApi.retryIntake).toHaveBeenCalledWith("i1", undefined));
  });

  it("requests changes for a valid draft without obscuring acceptance", async () => {
    mockedApi.retryIntake.mockResolvedValue({
      ...record("queued"),
      draft,
    } as never);
    renderPage();
    await screen.findByRole("heading", { name: "Elternabend" });

    const accept = applyButton();
    expect(accept).toHaveClass("btn-primary");
    fireEvent.click(screen.getByRole("button", { name: "Änderungen anfordern" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("textbox", { name: "Was soll geändert werden?" })).toHaveValue("");
    fireEvent.change(dialog.getByRole("textbox", { name: "Was soll geändert werden?" }), {
      target: { value: "Combine the first two tasks." },
    });
    const reprocess = dialog.getByRole("button", { name: "Erneut verarbeiten" });
    expect(reprocess.closest(".sheet-header")).not.toBeNull();
    fireEvent.click(reprocess);

    await waitFor(() => expect(mockedApi.retryIntake)
      .toHaveBeenCalledWith("i1", "Combine the first two tasks."));
    expect(await screen.findByText("Die Verarbeitung wartet auf Home Assistant.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Elternabend" })).toBeInTheDocument();
    expect(applyButton()).toBeDisabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("accepts leased analyzing and replacement ready states while polling after retry", async () => {
    const conflictedDraft = {
      ...draft,
      workItems: [{
        ...draft.workItems[0]!,
        needsClarification: true,
        reminders: [{ kind: "absolute" as const, at: "not-a-date" }],
      }, draft.workItems[1]!],
    };
    const replacementDraft = {
      ...draft,
      summary: "Ersetzte Analyse",
    };
    mockedApi.getIntake
      .mockResolvedValueOnce({ ...record(), revision: 2, draft: conflictedDraft } as never)
      .mockResolvedValueOnce({ ...record("analyzing"), revision: 3, draft: null } as never)
      .mockResolvedValueOnce({ ...record(), revision: 4, draft: replacementDraft } as never);
    mockedApi.retryIntake.mockResolvedValueOnce({ ...record("queued"), revision: 3, draft: null } as never);
    vi.useFakeTimers();
    renderPage();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "Elternabend" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Erneut analysieren" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockedApi.retryIntake).toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText("Der Inhalt wird analysiert …")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText("Ersetzte Analyse")).toBeInTheDocument();
  });

  it("accepts an analysis failure delivered by polling", async () => {
    mockedApi.getIntake
      .mockResolvedValueOnce({ ...record("queued"), revision: 1, draft: null } as never)
      .mockResolvedValueOnce({
        ...record("analysis_failed", {
          code: "ai_task_failed",
          message: "Analyse fehlgeschlagen",
          retryable: true,
        }),
        revision: 2,
        draft: null,
      } as never);
    vi.useFakeTimers();
    renderPage();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Die Verarbeitung wartet auf Home Assistant.")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText("Analyse fehlgeschlagen")).toBeInTheDocument();
  });

  it.each([
    ["applied", "Verarbeitung übernommen"],
    ["partially_applied", "Teilweise übernommen"],
  ])("accepts %s delivered by polling", async (status, text) => {
    mockedApi.getIntake
      .mockResolvedValueOnce({ ...record("applying"), revision: 5, draft: null } as never)
      .mockResolvedValueOnce({ ...record(status), revision: 6, draft: null } as never);
    vi.useFakeTimers();
    renderPage();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Wird übernommen …")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("accepts a lease-derived analyzing state without a revision increment", async () => {
    mockedApi.getIntake
      .mockResolvedValueOnce({ ...record("queued"), revision: 3, draft: null } as never)
      .mockResolvedValueOnce({ ...record("analyzing"), revision: 3, draft: null } as never);
    vi.useFakeTimers();
    renderPage();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Die Verarbeitung wartet auf Home Assistant.")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText("Der Inhalt wird analysiert …")).toBeInTheDocument();
  });

  it("ignores a delayed pre-retry response after the queued replacement is accepted", async () => {
    const conflictedDraft = {
      ...draft,
      workItems: [{
        ...draft.workItems[0]!,
        needsClarification: true,
        reminders: [{ kind: "absolute" as const, at: "not-a-date" }],
      }, draft.workItems[1]!],
    };
    let resolveStale!: (value: ReturnType<typeof record>) => void;
    const staleResponse = new Promise<ReturnType<typeof record>>((resolve) => {
      resolveStale = resolve;
    });
    mockedApi.getIntake
      .mockResolvedValueOnce({ ...record(), revision: 2, draft: conflictedDraft } as never)
      .mockReturnValueOnce(staleResponse as never);
    mockedApi.retryIntake.mockResolvedValueOnce({ ...record("queued"), revision: 3, draft: null } as never);
    renderPage();
    await screen.findByRole("heading", { name: "Elternabend" });
    vi.useFakeTimers();
    window.dispatchEvent(new Event("focus"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    fireEvent.click(screen.getByRole("button", { name: "Erneut analysieren" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Die Verarbeitung wartet auf Home Assistant.")).toBeInTheDocument();
    await act(async () => {
      resolveStale({ ...record(), revision: 2, draft: conflictedDraft });
      await Promise.resolve();
    });
    expect(screen.getByText("Die Verarbeitung wartet auf Home Assistant.")).toBeInTheDocument();
  });

  it("ignores a delayed pre-Apply response after applying starts", async () => {
    let resolveStale!: (value: ReturnType<typeof record>) => void;
    const staleResponse = new Promise<ReturnType<typeof record>>((resolve) => {
      resolveStale = resolve;
    });
    mockedApi.getIntake
      .mockResolvedValueOnce({ ...record(), revision: 2 } as never)
      .mockReturnValueOnce(staleResponse as never);
    mockedApi.applyIntake.mockResolvedValueOnce({ ...record("applying"), revision: 3, draft: null } as never);
    renderPage();
    await screen.findByRole("heading", { name: "Elternabend" });
    vi.useFakeTimers();
    window.dispatchEvent(new Event("focus"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    fireEvent.click(applyButton());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Wird übernommen …")).toBeInTheDocument();
    await act(async () => {
      resolveStale({ ...record(), revision: 2 });
      await Promise.resolve();
    });
    expect(screen.getByText("Wird übernommen …")).toBeInTheDocument();
  });

  it("saves an immediate edit before reanalysis and replaces the completed proposal", async () => {
    const conflictedDraft = {
      ...draft,
      workItems: [{
        ...draft.workItems[0]!,
        needsClarification: true,
        reminders: [{ kind: "absolute" as const, at: "not-a-date" }],
      }, { ...draft.workItems[1]!, parentKey: null }],
    };
    const replacementDraft = {
      ...draft,
      workItems: [{ ...draft.workItems[0]!, title: "Ersetzter Vorschlag" }, draft.workItems[1]!],
    };
    mockedApi.getIntake.mockResolvedValueOnce({
      ...record(),
      draft: conflictedDraft,
    } as never);
    mockedApi.retryIntake.mockResolvedValueOnce({
      ...record(),
      draft: replacementDraft,
    } as never);
    renderPage();
    const editor = await openEditor("Rückmeldezettel abgeben");
    await changeTitle(editor, "Geänderte Auswahl");
    closeEditor(editor);
    fireEvent.click(screen.getByRole("button", { name: "Erneut analysieren" }));
    await waitFor(() => expect(mockedApi.updateIntakeDraft).toHaveBeenCalled());
    await waitFor(() => expect(mockedApi.retryIntake).toHaveBeenCalledWith("i1", undefined));
    expect(mockedApi.updateIntakeDraft.mock.invocationCallOrder[0]).toBeLessThan(
      mockedApi.retryIntake.mock.invocationCallOrder[0]!,
    );
    expect(mockedApi.updateIntakeDraft.mock.calls[0]?.[1].draft.workItems[0]?.title)
      .toBe("Geänderte Auswahl");
    expect(await screen.findByRole("heading", { name: "Ersetzter Vorschlag" })).toBeInTheDocument();
  });

  it("loads and submits a changed ready-proposal retry hint", async () => {
    const conflictedDraft = {
      ...draft,
      workItems: [{
        ...draft.workItems[0]!,
        needsClarification: true,
        reminders: [{ kind: "absolute" as const, at: "not-a-date" }],
      }, { ...draft.workItems[1]!, parentKey: null }],
    };
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      retryHint: "Gespeicherter Hinweis",
      draft: conflictedDraft,
    } as never);
    mockedApi.retryIntake.mockResolvedValue(record("queued") as never);
    renderPage();
    const hintLabel = await screen.findByText("Hinweis für den nächsten Versuch");
    const hint = within(hintLabel.closest("label")!).getByRole("textbox");
    expect(hint).toHaveValue("Gespeicherter Hinweis");
    fireEvent.change(hint, { target: { value: "Bitte den Titel übernehmen." } });
    fireEvent.click(screen.getByRole("button", { name: "Erneut analysieren" }));
    await waitFor(() => expect(mockedApi.retryIntake).toHaveBeenCalledWith("i1", "Bitte den Titel übernehmen."));
  });

  it("unblocks Apply when a conflicting proposal is deselected", async () => {
    const conflictedDraft = {
      ...draft,
      workItems: [{
        ...draft.workItems[0]!,
        enabled: false,
        needsClarification: true,
        reminders: [{ kind: "absolute" as const, at: "not-a-date" }],
      }, { ...draft.workItems[1]!, parentKey: null }],
    };
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: conflictedDraft,
    } as never);
    renderPage();
    await screen.findByRole("heading", { name: "Kalender" });
    expect(applyButton()).not.toBeDisabled();
    fireEvent.click(applyButton());
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[0]).toMatchObject({
      enabled: false,
      title: "Rückmeldezettel abgeben",
    });
    expect(mockedApi.applyIntake.mock.calls[0]?.[1].draft?.workItems[1]?.enabled).toBe(true);
  });

  it("ignores invalid date input on a disabled card until it is re-enabled and corrected", async () => {
    renderPage();
    const editor = await openWorkPropertyEditor("Rückmeldezettel abgeben", "Fällig: 02.10.2026");
    const date = editor.getByRole("textbox", { name: "Fällig" });
    fireEvent.change(date, { target: { value: "kein Datum" } });
    fireEvent.blur(date);
    expect(screen.getByText("Datum nicht erkannt")).toBeInTheDocument();
    const checkbox = screen.getByRole("checkbox", {
      name: "In Vorschlag übernehmen: Rückmeldezettel abgeben",
    });
    fireEvent.click(checkbox);
    expect(applyButton()).not.toBeDisabled();
    fireEvent.click(checkbox);
    expect(applyButton()).toBeDisabled();
    const correctedDate = editor.getByRole("textbox", { name: "Fällig" });
    fireEvent.change(correctedDate, { target: { value: "03.10.2026" } });
    fireEvent.blur(correctedDate);
    closeEditor(editor);
    expect(applyButton()).not.toBeDisabled();
  });

  it("clears a ready-proposal retry hint explicitly", async () => {
    const conflictedDraft = {
      ...draft,
      workItems: [{
        ...draft.workItems[0]!,
        needsClarification: true,
        reminders: [{ kind: "absolute" as const, at: "not-a-date" }],
      }, draft.workItems[1]!],
    };
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      retryHint: "Gespeicherter Hinweis",
      draft: conflictedDraft,
    } as never);
    mockedApi.retryIntake.mockResolvedValue(record("queued") as never);
    renderPage();
    const hintLabel = await screen.findByText("Hinweis für den nächsten Versuch");
    const hint = within(hintLabel.closest("label")!).getByRole("textbox");
    fireEvent.change(hint, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Erneut analysieren" }));
    await waitFor(() => expect(mockedApi.retryIntake).toHaveBeenCalledWith("i1", ""));
  });

  it("clears a persisted retry hint when the field is emptied", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record("analysis_failed", {
        code: "ai_task_failed", message: "Analyse fehlgeschlagen", retryable: true,
      }),
      retryHint: "Bitte keine Erinnerung ergänzen.",
    } as never);
    mockedApi.retryIntake.mockResolvedValue({
      ...record("queued"),
      retryHint: null,
    } as never);
    renderPage();
    const hintLabel = await screen.findByText("Hinweis für den nächsten Versuch");
    const hint = within(hintLabel.closest("label")!).getByRole("textbox");
    expect(hint).toHaveValue("Bitte keine Erinnerung ergänzen.");
    fireEvent.change(hint, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Erneut analysieren" }));
    await waitFor(() => expect(mockedApi.retryIntake).toHaveBeenCalledWith("i1", ""));
    expect((await mockedApi.retryIntake.mock.results[0]?.value)?.retryHint).toBeNull();
  });

  it.each([
    ["queued", "Die Verarbeitung wartet auf Home Assistant."],
    ["analyzing", "Der Inhalt wird analysiert …"],
    ["applying", "Wird übernommen …"],
    ["applied", "Verarbeitung übernommen"],
    ["partially_applied", "Teilweise übernommen"],
  ])("renders the %s state distinctly", async (status, text) => {
    mockedApi.getIntake.mockResolvedValue(record(status) as never);
    renderPage();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it("shows persisted partial errors and created work without rendering editors", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record("partially_applied", {
        code: "intake_apply_partial",
        message: "Previous Apply was interrupted and can be retried.",
        retryable: true,
      }),
      draft: {
        ...draft,
        calendarEvents: [{ ...draft.calendarEvents[0]!, key: "failed-event", title: "Elternabend" }],
        workItems: [{ ...draft.workItems[0]!, key: "created", title: "Rückmeldezettel abgeben" }],
      },
      applyResults: {
        work: [{ key: "created", role: "task", kind: "action", workItemId: 27 }],
        calendar: [
          { key: "failed-event", status: "failed", correlationId: "c1", error: { code: "calendar_create_failed", message: "Calendar creation failed", retryable: true }, event: null },
          { key: "pending-event", status: "pending", correlationId: "c2", error: null, event: null },
        ],
        paperlessDocumentIds: [],
      },
    } as never);
    renderPage();
    expect(await screen.findByRole("heading", { name: "Teilweise übernommen" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Rückmeldezettel abgeben" })).toHaveAttribute("href", "/tasks/27");
    expect(screen.getByText("Previous Apply was interrupted and can be retried.")).toHaveAttribute("role", "alert");
    expect(screen.getByText("Elternabend: Calendar creation failed")).toHaveAttribute("role", "alert");
    expect(diagnosticLinks().every((link) => link.getAttribute("href") === "/api/intake/i1")).toBe(true);
    expect(screen.queryByText("pending-event")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Zu Machbar" })).toHaveAttribute("href", "/today");
  });

  it("waits for server activation requirements before asking for a driver", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      breakdown: {
        taskId: 27,
        instruction: "Make steps",
        sourceStatus: "actionable",
        sourceOwnerMemberId: null,
        scheduledDate: null,
        revisitAt: null,
        notBeforeAt: null,
        notBeforeDate: null,
        priority: null,
        size: null,
        existingChildren: [],
      },
      draft: {
        ...draft,
        workItems: [{ ...draft.workItems[0]!, key: "existing-task", kind: "project" }],
      },
    } as never);
    renderPage();
    expect(await screen.findByText("Wird als zurückgestelltes Projekt angelegt.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Wer sorgt dafür, dass dieses Projekt abgeschlossen wird?" })).not.toBeInTheDocument();
  });

  it("does not require a driver for an uncommitted someday conversion", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      breakdown: {
        taskId: 27,
        instruction: "Make steps",
        sourceStatus: "someday",
        sourceOwnerMemberId: null,
        scheduledDate: null,
        revisitAt: null,
        notBeforeAt: null,
        notBeforeDate: null,
        priority: null,
        size: null,
        existingChildren: [],
      },
      draft: {
        ...draft,
        workItems: [{ ...draft.workItems[0]!, key: "existing-task", kind: "project" }],
      },
    } as never);
    renderPage();
    expect(await screen.findByText("Wird als zurückgestelltes Projekt angelegt.")).toBeInTheDocument();
    expect(screen.queryByText("Wähle eine verantwortliche Person für das Projekt.")).not.toBeInTheDocument();
  });

  it("applies a dated breakdown without activation decisions", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      breakdown: {
        taskId: 27, instruction: "Make steps", sourceStatus: "captured", sourceOwnerMemberId: null,
        scheduledDate: null, revisitAt: null, notBeforeAt: null, notBeforeDate: null, priority: null, size: null, existingChildren: [],
      },
      draft: {
        ...draft,
        workItems: [
          { ...draft.workItems[0]!, key: "existing-task", kind: "project" },
          { ...draft.workItems[1]!, parentKey: "existing-task", scheduledDate: "2030-12-01" },
        ],
      },
    } as never);
    mockedApi.applyIntake.mockResolvedValueOnce({ ...record("applied"), draft: null } as never);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Geprüfte Änderungen übernehmen" }));
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake.mock.calls[0]?.[1]).not.toHaveProperty("activationResolution");
    expect(mockedApi.applyIntake.mock.calls[0]?.[1]).not.toHaveProperty("projectDriverMemberId");
  });

  it("opens the applied refinement at the resulting project route", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record("applied"),
      draft: null,
      refinement: {
        targetType: "task",
        targetId: 27,
        intent: "structure",
        proposal: null,
      },
      applyResults: {
        work: [{ key: "refinement-target", kind: "project", workItemId: 27, role: "story" }],
        calendar: [],
        paperlessDocumentIds: [],
      },
    } as never);
    renderPage();
    expect(await screen.findByRole("link", { name: "Zur ursprünglichen Aufgabe" })).toHaveAttribute("href", "/projects/27");
  });

  it("keeps an ordinary applied refinement on the task route", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record("applied"),
      draft: null,
      refinement: {
        targetType: "task",
        targetId: 27,
        intent: "improve",
        proposal: null,
      },
      applyResults: {
        work: [{ key: "refinement-target", kind: "action", workItemId: 27, role: "task" }],
        calendar: [],
        paperlessDocumentIds: [],
      },
    } as never);
    renderPage();
    expect(await screen.findByRole("link", { name: "Zur ursprünglichen Aufgabe" })).toHaveAttribute("href", "/tasks/27");
  });

  it("returns from queued refinement without resurrecting task detail", async () => {
    mockedApi.getIntake.mockResolvedValue({ ...record("queued"), draft: null } as never);
    renderPage({
      pathname: "/intake/i1",
      state: { refinementOrigin: {
        targetType: "task", targetId: 27, originPath: "/today", entry: "task_detail",
        taskDetail: { taskId: 27, queueTaskIds: [28], queueActive: true, focusField: "notes" },
      } },
    });
    expect(await screen.findByText("Die Verarbeitung wartet auf Home Assistant.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Zurück zur Aufgabe" }));
    expect(await screen.findByText("Origin restored: none, false")).toBeInTheDocument();
  });

  it("does not resurrect task detail when browser Back leaves intake", async () => {
    mockedApi.getIntake.mockResolvedValue({ ...record("queued"), draft: null } as never);
    renderWithProviders(
      <>
        <Routes>
          <Route path="/intake/:id" element={<IntakeReviewPage />} />
          <Route path="/today" element={<OriginRestored />} />
        </Routes>
        <BrowserBackControl />
        <HandoffBootstrap />
      </>,
      { initialEntries: ["/today", { pathname: "/intake/i1", state: { refinementOrigin: {
        targetType: "task", targetId: 27, originPath: "/today", entry: "task_detail",
        taskDetail: { taskId: 27, queueTaskIds: [28], queueActive: true, focusField: "notes" },
      } } }] },
    );
    expect(await screen.findByText("Die Verarbeitung wartet auf Home Assistant.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Browser back" }));
    expect(await screen.findByText("Origin restored: none, false")).toBeInTheDocument();
  });

  it("does not resurrect task detail when browser Back leaves a failed refinement", async () => {
    mockedApi.getIntake.mockResolvedValue({ ...record("analysis_failed", { code: "ai_error", message: "failed", retryable: true }), draft: null } as never);
    renderWithProviders(
      <>
        <Routes>
          <Route path="/intake/:id" element={<IntakeReviewPage />} />
          <Route path="/today" element={<OriginRestored />} />
        </Routes>
        <BrowserBackControl />
        <HandoffBootstrap />
      </>,
      { initialEntries: ["/today", { pathname: "/intake/i1", state: { refinementOrigin: {
        targetType: "task", targetId: 27, originPath: "/today", entry: "task_detail",
        taskDetail: { taskId: 27, queueTaskIds: [28], queueActive: true, focusField: "notes" },
      } } }] },
    );
    expect(await screen.findByRole("heading", { name: /Die Analyse ist fehlgeschlagen/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Browser back" }));
    expect(await screen.findByText("Origin restored: none, false")).toBeInTheDocument();
  });

  it("discards a smaller-steps proposal through the handoff return path", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record("ready"),
      breakdown: {
        taskId: 27, instruction: "Smaller steps", sourceStatus: "actionable", sourceOwnerMemberId: null,
        scheduledDate: null, revisitAt: null, notBeforeAt: null, notBeforeDate: null, priority: null, size: null, existingChildren: [],
      },
    } as never);
    mockedApi.deleteIntake.mockResolvedValue(undefined as never);
    renderPage({
      pathname: "/intake/i1",
      state: { refinementOrigin: {
        targetType: "task", targetId: 27, originPath: "/today", entry: "task_detail",
        taskDetail: { taskId: 27, queueTaskIds: [28], queueActive: true, focusField: null },
      } },
    }, true);
    await userEvent.click(await screen.findByRole("button", { name: "Verwerfen" }));
    expect(await screen.findByText("Origin restored: none, false")).toBeInTheDocument();
    expect(mockedApi.deleteIntake).toHaveBeenCalledWith("i1");
  });

  it("keeps the original task and project links on directly opened leave-alone reviews", async () => {
    const task = {
      ...record("ready"), draft: null,
      refinement: { targetType: "task" as const, targetId: 27, intent: "improve" as const, proposal: {
        intent: "improve" as const, summary: "Passt so.", disposition: "leave_alone" as const, question: null, changes: [],
      } },
    };
    mockedApi.getIntake.mockResolvedValue(task as never);
    const view = renderPage();
    expect(await screen.findByRole("link", { name: "Zur ursprünglichen Aufgabe" })).toHaveAttribute("href", "/tasks/27");
    view.unmount();

    mockedApi.getIntake.mockResolvedValue({
      ...task,
      refinement: { ...task.refinement, targetType: "project", targetId: 42 },
    } as never);
    renderPage();
    expect(await screen.findByRole("link", { name: "Zur ursprünglichen Aufgabe" })).toHaveAttribute("href", "/projects/42");
  });

  it("returns applied ordinary tasks to the preserved detail and conversions to the resulting project", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record("applied"), draft: null,
      refinement: { targetType: "task", targetId: 27, intent: "structure", proposal: null },
      applyResults: { work: [{ key: "refinement-target", kind: "project", workItemId: 27, role: "story" }], calendar: [], paperlessDocumentIds: [] },
    } as never);
    renderPage({
      pathname: "/intake/i1",
      state: { refinementOrigin: {
        targetType: "task", targetId: 27, originPath: "/today", entry: "task_detail",
        taskDetail: { taskId: 27, queueTaskIds: [28], queueActive: true, focusField: null },
      } },
    });
    expect(await screen.findByText("Project detail returned")).toBeInTheDocument();
  });

  it("provides an exit for calendar-only applied results with no created work", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record("applied"),
      draft: { ...draft, workItems: [] },
      applyResults: { work: [], calendar: [{ key: "event", status: "succeeded", correlationId: "c1", error: null, event: null }], paperlessDocumentIds: [] },
    } as never);
    renderPage();
    expect(await screen.findByRole("heading", { name: "Verarbeitung übernommen" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Zu Machbar" })).toHaveAttribute("href", "/today");
  });

  it("shows diagnostics for warning-only proposals but not warning-free proposals", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: { ...draft, warnings: [{ message: "Owner 'Robin' is not a household member" }] },
    } as never);
    renderPage();
    expect(await screen.findByText("Owner 'Robin' is not a household member")).toBeInTheDocument();
    expect(diagnosticLinks().every((link) => link.getAttribute("href") === "/api/intake/i1")).toBe(true);

    cleanup();
    mockedApi.getIntake.mockResolvedValue({
      ...record(),
      draft: { ...draft, warnings: [] },
    } as never);
    renderPage();
    await screen.findByRole("heading", { name: "Elternabend" });
    expect(screen.queryByRole("link", { name: "Diagnosedaten öffnen" })).not.toBeInTheDocument();
  });

  it("retries a partial result exactly once without requiring a valid draft or PATCH", async () => {
    mockedApi.getIntake.mockResolvedValue({
      ...record("partially_applied"),
      draft: { ...draft, calendarEvents: [{ ...draft.calendarEvents[0]!, endDateTime: null }] },
    } as never);
    renderPage();
    await screen.findByRole("heading", { name: "Teilweise übernommen" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1));
    expect(mockedApi.applyIntake).toHaveBeenCalledWith("i1", { expectedRevision: 2 });
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "Verarbeitung übernommen" })).toBeInTheDocument();
  });

  it.each([
    ["calendar_not_configured", "Kein Kalender ist konfiguriert."],
    ["unexpected_error", "Etwas ist schiefgelaufen."],
  ])("displays synchronous partial retry failure %s and clears it on success", async (code, message) => {
    mockedApi.getIntake.mockResolvedValue(record("partially_applied") as never);
    mockedApi.applyIntake.mockRejectedValueOnce(
      Object.assign(new Error("raw API text"), { name: "ApiError", code }),
    );
    renderPage();
    await screen.findByRole("heading", { name: "Teilweise übernommen" });
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("heading", { name: "Teilweise übernommen" })).toBeInTheDocument();
    expect(mockedApi.applyIntake).toHaveBeenCalledTimes(1);
    expect(mockedApi.updateIntakeDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(mockedApi.applyIntake).toHaveBeenCalledTimes(2));
    expect(mockedApi.applyIntake.mock.calls[1]?.[1]).toEqual({ expectedRevision: 2 });
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it.each([
    "home_assistant_not_connected",
    "home_assistant_protocol_outdated",
    "ai_task_not_configured",
    "ai_task_attachments_unsupported",
    "ai_task_failed",
    "ai_task_invalid_response",
    "calendar_not_configured",
    "calendar_not_writable",
    "calendar_create_failed",
    "calendar_uid_not_recovered",
    "intake_apply_partial",
    "intake_attachment_download_failed",
    "intake_expired",
    "intake_draft_invalid",
  ])("renders the error message for %s", async (code) => {
    mockedApi.getIntake.mockResolvedValue(record("analysis_failed", {
      code, message: `message:${code}`, retryable: true,
    }) as never);
    renderPage();
    expect(await screen.findByText(`message:${code}`)).toBeInTheDocument();
  });
});
