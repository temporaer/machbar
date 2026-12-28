import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "../test/testUtils";
import { QuickAdd } from "./QuickAdd";
import { WorkItemKeyboardNavMount } from "./WorkItemKeyboardNavMount";
import { api } from "../lib/api";
import { makeMember, makeProject, makeTask } from "../test/fixtures";
import { useTaskDetail } from "../lib/taskDetailContext";
import { InteractionScopeProvider } from "../lib/interactionScope";
import { readRecentMaterialTargets } from "../lib/recentShareTargets";
import { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useRefresh } from "../lib/refresh";
import { markdownValue, setMarkdownValue } from "../test/markdownEditor";

function renderQuickAddInStory(storyId: number, ui = <QuickAdd />) {
  return renderWithProviders(
    <InteractionScopeProvider captureTarget={{ kind: "story", storyId }}>
      <WorkItemKeyboardNavMount />
      {ui}
    </InteractionScopeProvider>,
  );
}

vi.mock("../lib/api", () => ({
  api: {
    getMembers: vi.fn(),
    createTask: vi.fn(),
    createProject: vi.fn(),
    getTags: vi.fn(),
    getProjects: vi.fn(),
    searchTasks: vi.fn(),
    getHomeAssistantStatus: vi.fn(),
    moveTask: vi.fn(),
    updateTask: vi.fn(),
    addCriterion: vi.fn(),
    updateProject: vi.fn(),
    uploadPaperlessDocument: vi.fn(),
    searchPaperlessDocuments: vi.fn(),
    preparePaperlessImageForCrop: vi.fn(),
    createIntake: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);
const originalCreateObjectUrl = Object.getOwnPropertyDescriptor(
  URL,
  "createObjectURL",
);
const originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(
  URL,
  "revokeObjectURL",
);

async function openCapture() {
  await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
  expect(screen.getByText("Nur Titel reicht")).toBeInTheDocument();
}

async function openMaterial() {
  await userEvent.click(screen.getByRole("button", { name: "Material ablegen" }));
  return screen.getByRole("textbox", { name: "Titel" });
}

async function cropCapturedPhoto(index = 0, croppedName = "photo-cropped.jpg") {
  Object.defineProperties(URL, {
    createObjectURL: { configurable: true, value: vi.fn(() => "blob:prepared") },
    revokeObjectURL: { configurable: true, value: vi.fn() },
  });
  mockedApi.preparePaperlessImageForCrop.mockResolvedValue(
    new Blob(["prepared"], { type: "image/jpeg" }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
    (callback) => callback(new Blob(["cropped"], { type: "image/jpeg" })),
  );
  await userEvent.click((await screen.findAllByRole("button", { name: "Foto zuschneiden" }))[index]!);
  const image = await screen.findByAltText("Vorschau des Bildausschnitts");
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: 1000 },
    naturalHeight: { configurable: true, value: 800 },
  });
  fireEvent.load(image);
  await userEvent.click(await screen.findByRole("button", { name: "Ausschnitt verwenden" }));
  expect(await screen.findByText(croppedName)).toBeInTheDocument();
}

function OpenTaskProbe() {
  const { openTaskId } = useTaskDetail();
  return <output data-testid="open-task-id">{openTaskId ?? "none"}</output>;
}

describe("QuickAdd", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.setItem("machbar:identity-member-id", "1");
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" })]);
    mockedApi.getTags.mockResolvedValue([]);
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.searchTasks.mockResolvedValue([]);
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

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalCreateObjectUrl) {
      Object.defineProperty(URL, "createObjectURL", originalCreateObjectUrl);
    } else {
      Reflect.deleteProperty(URL, "createObjectURL");
    }
    if (originalRevokeObjectUrl) {
      Object.defineProperty(URL, "revokeObjectURL", originalRevokeObjectUrl);
    } else {
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("processes a staged media source from the header without creating a task", async () => {
    mockedApi.createIntake.mockResolvedValue({ id: "media-intake" } as never);
    const user = userEvent.setup();
    const file = new File(["source"], "source.pdf", { type: "application/pdf" });
    renderWithProviders(<QuickAdd />);
    await user.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await user.click(screen.getByRole("button", { name: "Foto / Datei" }));
    expect(screen.queryByPlaceholderText("Was ist zu tun?")).not.toBeVisible();
    await user.upload(screen.getByLabelText("Datei auswählen"), file);
    await user.click(screen.getByRole("button", { name: "Mit KI verarbeiten" }));
    await user.type(screen.getByLabelText("Anweisung zur Quelle (optional)"), "Summarize");
    const header = screen.getByRole("dialog").querySelector(".sheet-header")!;
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
    await user.click(within(header as HTMLElement).getByRole("button", { name: "Verarbeiten" }));
    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Summarize", files: [file] }),
    ));
    expect(mockedApi.createTask).not.toHaveBeenCalled();
  });

  it("retains cropped media and separate drafts through an intake failure and mode switches", async () => {
    mockedApi.createIntake.mockReset()
      .mockRejectedValueOnce(new Error("Intake offline"))
      .mockResolvedValueOnce({ id: "media-retry" } as never);
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "Manual draft");
    setMarkdownValue(screen.getByLabelText("Notizen"), "Manual notes");
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.type(screen.getByLabelText("Text"), "Text draft");
    await user.click(screen.getByRole("button", { name: "Foto / Datei" }));
    await user.upload(screen.getByLabelText("Datei auswählen"), new File(["photo"], "photo.jpg", { type: "image/jpeg" }));
    await cropCapturedPhoto();
    await user.click(screen.getByRole("button", { name: "Mit KI verarbeiten" }));
    await user.type(screen.getByLabelText("Anweisung zur Quelle (optional)"), "Media instruction");
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Intake offline");
    await user.click(screen.getByRole("button", { name: "An Aufgabe anhängen" }));
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Manual draft");
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Manual notes");
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    expect(screen.getByLabelText("Text")).toHaveValue("Text draft");
    await user.click(screen.getByRole("button", { name: "Foto / Datei" }));
    await user.click(screen.getByRole("button", { name: "Mit KI verarbeiten" }));
    expect(screen.getByLabelText("Anweisung zur Quelle (optional)")).toHaveValue("Media instruction");
    expect(screen.getByText("photo-cropped.jpg")).toBeVisible();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.createIntake).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledTimes(2));
    const [first, second] = mockedApi.createIntake.mock.calls;
    expect(second?.[0]).toEqual(first?.[0]);
    expect(second?.[0].files).toHaveLength(1);
    expect(second?.[0].files?.[0]?.name).toBe("photo-cropped.jpg");
  });

  it("returns focus to the media AI choice when cancelling its editor", async () => {
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.click(screen.getByRole("button", { name: "Foto / Datei" }));
    const assisted = screen.getByRole("button", { name: "Mit KI verarbeiten" });
    await user.click(assisted);
    await user.click(screen.getByRole("button", { name: "Abbrechen" }));
    await waitFor(() => expect(assisted).toHaveFocus());
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
  });

  it("erfasst Enter als später zu klärende Aufgabe ohne generisches Speichern", async () => {
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 11, title: "Milch kaufen" }));
    renderWithProviders(<QuickAdd />);
    await openCapture();

    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Milch kaufen{enter}");

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith({
        title: "Milch kaufen",
        projectId: null,
        parentTaskId: null,
        createdByMemberId: 1,
        status: "captured",
        dueDate: null,
        scheduledDate: null,
        ownerMemberId: 1,
        ownerInheritanceMode: "explicit",
      }, expect.any(Object)),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Erfasst: Milch kaufen");
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Machbar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Projekt" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Später klären" })).not.toBeInTheDocument();
    expect(screen.queryByText("In Heute hinzugefügt")).not.toBeInTheDocument();
  });

  it("offers direct, text and media modes without losing either draft", async () => {
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    const direct = screen.getByRole("button", { name: "Direkt" });
    const text = screen.getByRole("button", { name: "Text / KI" });
    const media = screen.getByRole("button", { name: "Foto / Datei" });
    expect(direct).toHaveAttribute("aria-pressed", "true");
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "Manual draft");
    await user.click(text);
    await user.type(screen.getByLabelText("Text"), "Source draft");
    await user.click(media);
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Manual draft");
    expect(screen.getByRole("button", { name: "Foto erfassen" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Datei erfassen" })).toBeVisible();
    await user.upload(screen.getByLabelText("Datei auswählen"), new File(["source"], "source.pdf", { type: "application/pdf" }));
    await user.click(direct);
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Manual draft");
    expect(screen.getByText("source.pdf")).toBeVisible();
    await user.click(text);
    expect(screen.getByLabelText("Text")).toHaveValue("Source draft");
    expect(screen.getByText("source.pdf")).toBeVisible();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
  });

  it("keeps the active primary capture action in the sheet header", async () => {
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    const dialog = screen.getByRole("dialog");
    const header = dialog.querySelector(".sheet-header")!;
    expect(within(header as HTMLElement).getByRole("button", { name: "Erstellen" })).toBeDisabled();
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "Header action");
    expect(within(header as HTMLElement).getByRole("button", { name: "Erstellen" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    expect(within(header as HTMLElement).getByRole("button", { name: "Verarbeiten" })).toBeDisabled();
    await user.type(screen.getByLabelText("Text"), "Assisted");
    expect(within(header as HTMLElement).getByRole("button", { name: "Verarbeiten" })).toBeEnabled();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
  });

  it("bewahrt den Projektkontext für schnelle Aufgaben", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Projekt Reise" })]);
    mockedApi.createTask.mockResolvedValue(makeTask({ title: "Angebot senden", projectId: 7 }));
    renderQuickAddInStory(7);
    await openCapture();

    expect(screen.getByText("Ziel: Projekt Reise")).toBeInTheDocument();

    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Angebot senden");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 7,
          status: "actionable",
        }), expect.any(Object),
      ),
    );
  });

  it("saves material as a Reference under the project and offers to view it", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Projekt Reise" })]);
    mockedApi.createTask.mockResolvedValue(
      makeTask({ id: 77, kind: "reference", title: "Reiseplan", projectId: 7 }),
    );
    renderQuickAddInStory(7, <><QuickAdd /><OpenTaskProbe /></>);
    await openCapture();
    await userEvent.type(await openMaterial(), "Reiseplan");
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        {
          kind: "reference",
          title: "Reiseplan",
          projectId: 7,
          parentTaskId: null,
          createdByMemberId: 1,
        },
        expect.any(Object),
      ),
    );
    expect(await screen.findByText("Material gespeichert: Reiseplan")).toBeInTheDocument();
    expect(readRecentMaterialTargets()).toEqual([{ kind: "project", id: 7 }]);
    await userEvent.click(screen.getByRole("button", { name: "Ansehen" }));
    expect(screen.getByTestId("open-task-id")).toHaveTextContent("77");
  });

  it("does not upload or file under the preselected project on Enter in destination search", async () => {
    const user = userEvent.setup();
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 7, title: "Reise" }), makeProject({ id: 8, title: "Archiv" }),
    ]);
    renderQuickAddInStory(7);
    await openCapture();
    await user.upload(screen.getByLabelText("Datei auswählen"), new File(["draft"], "draft.pdf", { type: "application/pdf" }));
    await user.type(await openMaterial(), "Rechnung");
    await user.click(screen.getByRole("button", { name: "Ziel suchen …" }));
    await user.type(screen.getByRole("searchbox"), "Archiv");
    expect(fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" })).toBe(false);
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Archiv/ })).toBeEnabled();
  });

  it("does not create a task when Paperless search is submitted from Capture notes", async () => {
    mockedApi.searchPaperlessDocuments.mockResolvedValue([]);
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Task draft");
    await userEvent.click(screen.getByRole("button", { name: "Anhang einfügen" }));
    await userEvent.click(screen.getByRole("button", { name: "Aus Paperless …" }));
    await userEvent.type(screen.getByRole("searchbox"), "Invoice");
    await userEvent.click(screen.getByRole("button", { name: "Suchen" }));

    await waitFor(() => expect(mockedApi.searchPaperlessDocuments).toHaveBeenCalledWith("Invoice"));
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
  });

  it("does not file material when Enter submits Paperless search from Material notes", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Reise" })]);
    mockedApi.searchPaperlessDocuments.mockResolvedValue([]);
    renderQuickAddInStory(7);
    await openCapture();
    await userEvent.type(await openMaterial(), "Material draft");
    await userEvent.click(screen.getByRole("button", { name: "Anhang einfügen" }));
    await userEvent.click(screen.getByRole("button", { name: "Aus Paperless …" }));
    await userEvent.type(screen.getByRole("searchbox"), "Invoice{Enter}");

    await waitFor(() => expect(mockedApi.searchPaperlessDocuments).toHaveBeenCalledWith("Invoice"));
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
  });

  it("keeps task modifiers separate and requires reselection after a nested target moves", async () => {
    const user = userEvent.setup();
    const folder = makeTask({ id: 21, title: "Belege", projectId: 7, kind: "reference" });
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 7, title: "Reise" }), makeProject({ id: 8, title: "Archiv" }),
    ]);
    mockedApi.searchTasks.mockResolvedValue([folder]);
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 88, kind: "reference", projectId: 8 }));
    function RefreshButton() {
      const { bump } = useRefresh();
      return <button onClick={() => void bump()}>Refresh</button>;
    }
    renderQuickAddInStory(7, <><QuickAdd /><RefreshButton /></>);
    await openCapture();
    const manual = screen.getByPlaceholderText("Was ist zu tun?");
    await user.type(manual, "Rechnung :S");
    await user.type(await openMaterial(), "Archiv :M");
    const chooseFolder = async () => {
      await user.click(screen.getByRole("button", { name: "Ziel suchen …" }));
      await user.type(screen.getByRole("searchbox"), "Belege");
      await user.click(screen.getByRole("button", { name: /Belege/ }));
    };
    await chooseFolder();
    mockedApi.searchTasks.mockResolvedValue([{ ...folder, projectId: 8 }]);
    fireEvent.click(screen.getByText("Refresh"));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Als Material speichern" }));
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    await chooseFolder();
    await user.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith({
      kind: "reference", title: "Archiv :M", projectId: 8, parentTaskId: 21,
      expectedParentProjectId: 8, createdByMemberId: 1,
    }, expect.any(Object)));
    await user.click(screen.getByRole("button", { name: "Direkt" }));
    expect(manual).toHaveValue("Rechnung :S");
    expect(screen.getByRole("button", { name: /: S$/ })).toBeVisible();
  });

  it("removes a staged file across modes without uploading or clearing the drafts", async () => {
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.upload(screen.getByLabelText("Datei auswählen"), new File(["draft"], "draft.pdf"));
    await user.type(await openMaterial(), "Material draft");
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.click(screen.getByRole("button", { name: "Entfernen: draft.pdf" }));
    expect(await openMaterial()).toHaveValue("Material draft");
    expect(screen.queryByText("draft.pdf")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Foto / Datei" }));
    await user.click(screen.getByRole("button", { name: "Mit KI verarbeiten" }));
    expect(screen.getByRole("button", { name: "Verarbeiten" })).toBeDisabled();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
  });

  it("keeps a failed material draft and retries with the same creation intent", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Projekt Reise" })]);
    mockedApi.createTask
      .mockRejectedValueOnce(new Error("Temporary create failure"))
      .mockResolvedValueOnce(
        makeTask({ id: 78, kind: "reference", title: "Notiz" }),
      );
    renderQuickAddInStory(7);
    await openCapture();
    const title = await openMaterial();
    await userEvent.type(title, "Notiz");
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Temporary create failure");
    expect(title).toHaveValue("Notiz");
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));

    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.createTask.mock.calls[0]?.[1]).toBe(
      mockedApi.createTask.mock.calls[1]?.[1],
    );
    expect(await screen.findByText("Material gespeichert: Notiz")).toBeInTheDocument();
  });

  it("requires a visible project before uploading or creating material but still captures Inbox tasks", async () => {
    const user = userEvent.setup();
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 79, title: "Inbox task" }));
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.upload(
      screen.getByLabelText("Datei auswählen"),
      new File(["draft"], "draft.pdf", { type: "application/pdf" }),
    );
    await user.click(screen.getByRole("button", { name: "An Aufgabe anhängen" }));
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "Inbox task");
    await user.type(await openMaterial(), "Material");
    await user.click(screen.getByRole("button", { name: "Als Material speichern" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Wähle ein verfügbares Projekt für Material.");
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 1, title: "draft", originalFileName: "draft.pdf", mimeType: "application/pdf",
    });
    await user.click(screen.getByRole("button", { name: "Direkt" }));
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Inbox task");
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: null, status: "captured" }),
      expect.any(Object),
    ));
    expect(mockedApi.createTask.mock.calls[0]?.[0]).not.toHaveProperty("kind", "reference");
  });

  it("rejects a project context that is no longer visible before uploading", async () => {
    const user = userEvent.setup();
    renderQuickAddInStory(99);
    await openCapture();
    await user.upload(
      screen.getByLabelText("Datei auswählen"),
      new File(["draft"], "draft.pdf", { type: "application/pdf" }),
    );
    await user.type(await openMaterial(), "Stale project");
    await user.click(screen.getByRole("button", { name: "Als Material speichern" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Wähle ein verfügbares Projekt für Material.");
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
  });

  it("retries an initial project load failure without losing a material draft", async () => {
    mockedApi.getProjects
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("Project load failed"))
      .mockResolvedValue([makeProject({ id: 7, title: "Projekt Reise" })]);
    renderQuickAddInStory(7);
    await openCapture();
    const title = await openMaterial();
    await userEvent.type(title, "Material");
    const notes = within(title.closest("form")!).getByLabelText("Notizen");
    setMarkdownValue(notes, "Entwurf");
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["draft"], "draft.pdf", { type: "application/pdf" }));
    await openMaterial();
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
    expect(await screen.findByText("Projekt Reise", { selector: ".share-current-destination strong" })).toBeInTheDocument();
    expect(title).toHaveValue("Material");
    expect(markdownValue(notes)).toBe("Entwurf");
    expect(screen.getByText("draft.pdf")).toBeInTheDocument();
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 1, title: "draft", originalFileName: "draft.pdf", mimeType: "application/pdf",
    });
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 79, kind: "reference", projectId: 7 }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "reference", projectId: 7, notes: expect.stringContaining("Entwurf") }),
      expect.any(Object),
    ));
  });

  it("does not use a retained project after a failed refresh", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Projekt Reise" })]);
    function RefreshButton() {
      const { bump } = useRefresh();
      return <button onClick={() => void bump()}>Refresh</button>;
    }
    renderQuickAddInStory(7, <><QuickAdd /><RefreshButton /></>);
    await openCapture();
    expect(await screen.findByText("Ziel: Projekt Reise")).toBeInTheDocument();
    const title = await openMaterial();
    await userEvent.type(title, "Material");
    const notes = within(title.closest("form")!).getByLabelText("Notizen");
    setMarkdownValue(notes, "Entwurf");
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["draft"], "draft.pdf", { type: "application/pdf" }));
    await openMaterial();
    mockedApi.getProjects.mockRejectedValue(new Error("Project refresh failed"));
    fireEvent.click(screen.getByText("Refresh"));
    await screen.findByRole("button", { name: "Erneut versuchen" });
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Projekt Reise" })]);
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Erneut versuchen" })).not.toBeInTheDocument());
    expect(title).toHaveValue("Material");
    expect(markdownValue(notes)).toBe("Entwurf");
    expect(screen.getByText("draft.pdf")).toBeInTheDocument();
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 1, title: "draft", originalFileName: "draft.pdf", mimeType: "application/pdf",
    });
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 79, kind: "reference", projectId: 7 }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "reference", projectId: 7, notes: expect.stringContaining("Entwurf") }),
      expect.any(Object),
    ));
  });

  it("allows a contextual capture to change its destination to the inbox", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Projekt Reise" })]);
    mockedApi.createTask.mockResolvedValue(makeTask({ title: "Rechnung prüfen", projectId: null }));
    renderQuickAddInStory(7);
    await openCapture();
    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Rechnung prüfen");
    await userEvent.click(screen.getByRole("button", { name: "+ Projekt" }));
    await userEvent.click(screen.getByRole("button", { name: "Eingang" }));
    expect(screen.getByText("Ziel: Eingang")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: null, status: "captured" }), expect.any(Object),
      ),
    );
  });

  it("retains a capture draft after failure and retries", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 42, title: "Keller" })]);
    mockedApi.createTask
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(makeTask({ id: 92, title: "Maße aufnehmen", projectId: 42 }));
    renderQuickAddInStory(42);
    await openCapture();
    const title = screen.getByPlaceholderText("Was ist zu tun?");
    await userEvent.type(title, "Maße aufnehmen");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    expect(await screen.findByRole("alert")).toBeVisible();
    expect(title).toHaveValue("Maße aufnehmen");
    expect(mockedApi.createTask).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.createTask.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
      title: "Maße aufnehmen",
      projectId: 42,
    }));
    expect(await screen.findByText("Erfasst: Maße aufnehmen")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("");
  });

  it("retains a failed capture draft when changing destination to inbox", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 12, 12, 0, 0));
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 42, title: "Keller A" })]);
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 704,
      title: "Material",
      originalFileName: "material.pdf",
      mimeType: "application/pdf",
    });
    mockedApi.createTask
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(makeTask({ id: 93, title: "Material bestellen" }));
    renderQuickAddInStory(42);

    try {
      await openCapture();
      await userEvent.upload(
        screen.getByLabelText("Datei auswählen"),
        new File(["material"], "material.pdf", { type: "application/pdf" }),
      );
      await userEvent.click(screen.getByRole("button", { name: "An Aufgabe anhängen" }));
      const title = screen.getByPlaceholderText("Was ist zu tun?");
      await userEvent.type(title, "Material bestellen !15.11");
      await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
      expect(await screen.findByRole("alert")).toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "+ Projekt" }));
      await userEvent.click(screen.getByRole("button", { name: "Eingang" }));
      await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

      await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
      expect(mockedApi.createTask.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
        title: "Material bestellen",
        projectId: null,
        dueDate: "2026-11-15",
        notes: "[material.pdf](paperless:704)",
      }));
      expect(mockedApi.createTask.mock.calls[1]?.[0]).not.toHaveProperty("activationResolution");
      expect(await screen.findByText("Erfasst: Material bestellen")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains a failed capture draft when changing project destination", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 12, 12, 0, 0));
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 42, title: "Keller A" }),
      makeProject({ id: 43, title: "Keller B" }),
    ]);
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 705,
      title: "Material",
      originalFileName: "material.pdf",
      mimeType: "application/pdf",
    });
    mockedApi.createTask
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(makeTask({ id: 94, title: "Material bestellen", projectId: 43 }));
    renderQuickAddInStory(42);

    try {
      await openCapture();
      await userEvent.upload(
        screen.getByLabelText("Datei auswählen"),
        new File(["material"], "material.pdf", { type: "application/pdf" }),
      );
      await userEvent.click(screen.getByRole("button", { name: "An Aufgabe anhängen" }));
      const title = screen.getByPlaceholderText("Was ist zu tun?");
      await userEvent.type(title, "Material bestellen !15.11");
      await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
      expect(await screen.findByRole("alert")).toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "+ Projekt" }));
      await userEvent.type(screen.getByRole("searchbox", { name: "Projekte suchen" }), "Keller B");
      await userEvent.click(screen.getByRole("button", { name: "Keller B" }));
      await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

      await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
      expect(mockedApi.createTask.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
        title: "Material bestellen",
        projectId: 43,
        dueDate: "2026-11-15",
        notes: "[material.pdf](paperless:705)",
      }));
      expect(mockedApi.createTask.mock.calls[1]?.[0]).not.toHaveProperty("activationResolution");
      expect(await screen.findByText("Erfasst: Material bestellen")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves selected short-syntax entities and strips resolved tokens from capture title", async () => {
    const hanna = makeMember({ id: 2, name: "Hanna" });
    const tag = { id: 9, name: "Haushalt", color: "#64748b", kind: "area" as const, groupingMode: "auto" as const, sortPosition: null };
    const context = {
      id: 10,
      source: "home_assistant" as const,
      externalId: "zone.home",
      name: "Zuhause",
      active: true,
      updatedAt: "2026-09-07T10:00:00.000Z",
    };
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1, name: "Mira" }), hanna]);
    mockedApi.getTags.mockResolvedValue([tag]);
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Urlaub" })]);
    mockedApi.getHomeAssistantStatus.mockResolvedValue({
      connected: true,
      instanceId: "ha",
      protocolVersion: 1,
      connectedAt: "2026-09-07T09:00:00.000Z",
      lastUpdateAt: "2026-09-07T10:00:00.000Z",
      stale: false,
      supportedProtocolVersion: 3,
      protocolOutdated: false,
      lastRequestPollAt: null,
      workerOnline: false,
      intake: null,
      intakeReady: false,
      people: [],
      contexts: [context],
    });
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 90, title: "Tickets buchen" }));
    // Pin only `Date` (not timers) so the "!15.9" short-syntax due date
    // deterministically resolves to the current year regardless of the
    // real-world date userEvent's internal delays keep using real timers.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 7, 12, 0, 0));
    renderWithProviders(<QuickAdd />);
    await openCapture();

    const input = screen.getByPlaceholderText("Was ist zu tun?");
    await userEvent.type(input, "Tickets buchen >Ur");
    await userEvent.click(await screen.findByRole("button", { name: "Urlaub active" }));
    await userEvent.type(input, " @Han");
    await userEvent.click(await screen.findByRole("button", { name: "Hanna" }));
    await userEvent.type(input, " #Haus");
    await userEvent.click(await screen.findByRole("button", { name: "Haushalt area" }));
    await userEvent.type(input, " %Zu");
    await userEvent.click(await screen.findByRole("button", { name: "Zuhause" }));
    await userEvent.type(input, " !15.9 :S");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    try {
      await waitFor(() =>
        expect(mockedApi.createTask).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Tickets buchen",
            projectId: 7,
            ownerMemberId: 2,
            ownerInheritanceMode: "explicit",
            dueDate: "2026-09-15",
            size: "S",
            tagIds: [9],
            contextIds: [10],
            contextInheritanceMode: "explicit",
          }), expect.any(Object),
        ),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("behält Titel und Fehler nach einem fehlgeschlagenen Erfassen", async () => {
    mockedApi.createTask.mockRejectedValue(new Error("Netzwerkfehler"));
    renderWithProviders(<QuickAdd />);
    await openCapture();

    const input = screen.getByPlaceholderText("Was ist zu tun?");
    await userEvent.type(input, "Nicht verlieren");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Netzwerkfehler");
    expect(input).toHaveValue("Nicht verlieren");
  });

  it("keeps selected material local until capture and reuses a completed upload on retry", async () => {
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 88,
      title: "receipt",
      originalFileName: "receipt.jpg",
      mimeType: "image/jpeg",
    });

    mockedApi.createTask
      .mockRejectedValueOnce(new Error("Create failed"))
      .mockResolvedValueOnce(makeTask({ id: 88, title: "Receipt" }));
    renderWithProviders(<QuickAdd />);

    await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Foto aufnehmen"),
      new File(["image"], "receipt.jpg", { type: "image/jpeg" }),
    );

    expect(screen.getByText("receipt.jpg")).toBeInTheDocument();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "An Aufgabe anhängen" }));
    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Receipt");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Create failed");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1);
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
    expect(mockedApi.createTask).toHaveBeenLastCalledWith(
      expect.objectContaining({
        notes: "![receipt.jpg](paperless:88)",
      }), expect.any(Object),
    );
  });

  it("crops a captured photo before its deferred upload", async () => {
    Object.defineProperties(URL, {
      createObjectURL: {
        configurable: true,
        value: vi.fn(() => "blob:prepared"),
      },
      revokeObjectURL: { configurable: true, value: vi.fn() },
    });

    mockedApi.preparePaperlessImageForCrop.mockResolvedValue(
      new Blob(["prepared"], { type: "image/jpeg" }),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      (callback) => callback(new Blob(["cropped"], { type: "image/jpeg" })),
    );
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 89,
      title: "photo-cropped",
      originalFileName: "photo-cropped.jpg",
      mimeType: "image/jpeg",
    });
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 89, title: "Photo" }));
    renderWithProviders(<QuickAdd />);

    await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Foto aufnehmen"),
      new File(
        [
          new Uint8Array([
            0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x03, 0xe8,
          ]),
        ],
        "photo.jpg",
        { type: "image/jpeg" },
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Foto zuschneiden" }));
    expect(
      await screen.findByRole("dialog", { name: "Foto zuschneiden" }),
    ).toBeInTheDocument();
    const image = await screen.findByAltText("Vorschau des Bildausschnitts");
    Object.defineProperties(image, {
      naturalWidth: { configurable: true, value: 1000 },
      naturalHeight: { configurable: true, value: 800 },
    });
    fireEvent.load(image);
    expect(mockedApi.preparePaperlessImageForCrop).toHaveBeenCalledWith(
      expect.objectContaining({ name: "photo.jpg" }),
      expect.any(AbortSignal),
    );
    await userEvent.click(screen.getByRole("button", { name: "Ausschnitt verwenden" }));
    expect(await screen.findByText("photo-cropped.jpg")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "An Aufgabe anhängen" }));
    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Photo");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalled());
    const uploadedFile = mockedApi.uploadPaperlessDocument.mock.calls[0]?.[0];
    expect(uploadedFile).toBeInstanceOf(File);
    expect(uploadedFile?.name).toBe("photo-cropped.jpg");
  });

  it("submits the cropped current file when cropping after switching to AI processing", async () => {
    mockedApi.createIntake.mockResolvedValue({ id: "intake-1" } as never);
    const original = new File(["photo"], "photo.jpg", { type: "image/jpeg" });
    renderWithProviders(<QuickAdd />);
    await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Datei auswählen"),
      original,
    );
    await userEvent.click(screen.getByRole("button", { name: "Mit KI verarbeiten" }));
    await cropCapturedPhoto();
    await userEvent.click(screen.getByRole("button", { name: "Verarbeiten" }));

    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledTimes(1));
    const submittedFiles = mockedApi.createIntake.mock.calls[0]?.[0].files;
    expect(submittedFiles).toHaveLength(1);
    const submitted = submittedFiles?.[0];
    expect(submitted).toBeInstanceOf(File);
    expect(submitted?.name).toBe("photo-cropped.jpg");
    expect(submitted).not.toBe(original);
  });

  it("keeps a crop from the normal capture form when switching to AI processing", async () => {
    mockedApi.createIntake.mockResolvedValue({ id: "intake-2" } as never);
    const original = new File(["photo"], "photo.jpg", { type: "image/jpeg" });
    renderWithProviders(<QuickAdd />);
    await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await userEvent.upload(
      screen.getByLabelText("Datei auswählen"),
      original,
    );
    await cropCapturedPhoto();
    await userEvent.click(screen.getByRole("button", { name: "Mit KI verarbeiten" }));
    expect(await screen.findByText("photo-cropped.jpg")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Verarbeiten" }));

    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledTimes(1));
    const submittedFiles = mockedApi.createIntake.mock.calls[0]?.[0].files;
    expect(submittedFiles).toHaveLength(1);
    expect(submittedFiles?.[0]?.name).toBe("photo-cropped.jpg");
    expect(submittedFiles?.[0]).not.toBe(original);
  });

  it("crops a locally added intake file without replacing the seeded capture or other files", async () => {
    mockedApi.createIntake.mockResolvedValue({ id: "intake-3" } as never);
    const seeded = new File(["seed"], "photo.jpg", { type: "image/jpeg" });
    const local = new File(["extra"], "extra.jpg", { type: "image/jpeg" });
    const other = new File(["notes"], "notes.pdf", { type: "application/pdf" });
    renderWithProviders(<QuickAdd />);
    await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), seeded);
    await userEvent.click(screen.getByRole("button", { name: "Text / KI" }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), [local, other]);
    await cropCapturedPhoto(1, "extra-cropped.jpg");
    await userEvent.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledTimes(1));
    const files = mockedApi.createIntake.mock.calls[0]?.[0].files;
    expect(files?.map((file) => file.name)).toEqual(["photo.jpg", "extra-cropped.jpg", "notes.pdf"]);
    expect(files?.[0]).toBe(seeded);
    expect(files?.[1]).not.toBe(local);
    expect(files?.[2]).toBe(other);
  });

  it("replaces the seeded crop in place while retaining locally selected files", async () => {
    mockedApi.createIntake.mockResolvedValue({ id: "intake-5" } as never);
    const seeded = new File(["seed"], "photo.jpg", { type: "image/jpeg" });
    const extra = new File(["extra"], "extra.jpg", { type: "image/jpeg" });
    renderWithProviders(<QuickAdd />);
    await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), seeded);
    await userEvent.click(screen.getByRole("button", { name: "Text / KI" }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), extra);
    await cropCapturedPhoto();
    await userEvent.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledTimes(1));
    const files = mockedApi.createIntake.mock.calls[0]?.[0].files;
    expect(files?.map((file) => file.name)).toEqual(["photo-cropped.jpg", "extra.jpg"]);
    expect(files?.[0]).not.toBe(seeded);
    expect(files?.[1]).toBe(extra);
  });

  it("crops a chosen local intake file with no seeded capture without creating a parent pending file", async () => {
    mockedApi.createIntake.mockResolvedValue({ id: "intake-4" } as never);
    const first = new File(["first"], "first.jpg", { type: "image/jpeg" });
    const second = new File(["second"], "photo.jpg", { type: "image/jpeg" });
    renderWithProviders(<QuickAdd />);
    await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));
    await userEvent.click(screen.getByRole("button", { name: "Text / KI" }));
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), [first, second]);
    await cropCapturedPhoto(1);
    await userEvent.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledTimes(1));
    const files = mockedApi.createIntake.mock.calls[0]?.[0].files;
    expect(files?.map((file) => file.name)).toEqual(["first.jpg", "photo-cropped.jpg"]);
    expect(files?.[0]).toBe(first);
    expect(files?.[1]).not.toBe(second);
  });

  it("opens the bounded in-app camera instead of the file capture intent", async () => {
    renderWithProviders(<QuickAdd />);

    await userEvent.click(
      screen.getByRole("button", { name: "Schnell hinzufügen" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Foto / Datei" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Foto erfassen" }),
    );

    expect(
      await screen.findByRole("dialog", { name: "Foto aufnehmen" }),
    ).toBeInTheDocument();
  });

  it("öffnet die Details der neu angelegten Machbar-Aufgabe", async () => {
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 67, title: "Details" }));
    renderWithProviders(
      <>
        <QuickAdd />
        <OpenTaskProbe />
      </>,
    );
    await openCapture();

    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Details");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    expect(screen.queryByText("In Heute hinzugefügt")).not.toBeInTheDocument();
    expect(screen.getByTestId("open-task-id")).toHaveTextContent("none");
    expect(screen.getByText("Erfasst: Details")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Öffnen" }));
    expect(screen.getByTestId("open-task-id")).toHaveTextContent("67");
  });

  it("öffnet die Erfassung per 'c'-Tastenkürzel im aktuellen Projektkontext", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 7, title: "Current project" })]);
    mockedApi.createTask.mockResolvedValue(makeTask({ title: "Angebot senden", projectId: 7 }));
    renderQuickAddInStory(7);

    await userEvent.keyboard("c");
    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Angebot senden");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 7 }), expect.any(Object),
      ),
    );
  });

  it("ignoriert das 'c'-Tastenkürzel, während ein Textfeld fokussiert ist", async () => {
    renderWithProviders(
      <>
        <input aria-label="Anderes Feld" />
        <InteractionScopeProvider>
          <WorkItemKeyboardNavMount />
          <QuickAdd />
        </InteractionScopeProvider>
      </>,
    );

    await userEvent.click(screen.getByLabelText("Anderes Feld"));
    await userEvent.keyboard("c");

    expect(screen.queryByText("Nur Titel reicht")).not.toBeInTheDocument();
  });

  it("öffnet sofort das Titel-Feld und hält Medienaktionen als Nebenwege bereit", async () => {
    renderWithProviders(<QuickAdd />);
    await userEvent.click(screen.getByRole("button", { name: "Schnell hinzufügen" }));

    expect(screen.getByPlaceholderText("Was ist zu tun?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Text / KI" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Foto / Datei" })).toBeVisible();
  });

  it("keeps Create in the header and preserves secondary actions and keyboard access", async () => {
    renderWithProviders(<QuickAdd />);
    await openCapture();

    const create = screen.getByRole("button", { name: "Erstellen" });
    const header = create.closest<HTMLElement>(".sheet-header")!;
    expect(within(header).getByRole("button", { name: "Schließen" })).toBeVisible();
    for (const name of ["Material ablegen", "Abbrechen", "Direkt", "Text / KI", "Foto / Datei"]) {
      expect(screen.getByRole("button", { name })).toBeVisible();
    }
    expect(create).toBeDisabled();
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveFocus();

    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Milch kaufen");
    expect(create).toBeEnabled();
    create.focus();
    await userEvent.tab();
    expect(within(header).getByRole("button", { name: "Schließen" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Direkt" })).toHaveFocus();
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Material ablegen" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveFocus();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
  });

  it("keeps the first Create guarded while pending and retains the draft for retry", async () => {
    let rejectCreate!: (error: Error) => void;
    mockedApi.createTask
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectCreate = reject;
      }))
      .mockResolvedValueOnce(makeTask({ id: 76, title: "Nicht verlieren" }));
    renderWithProviders(<QuickAdd />);
    await openCapture();
    const input = screen.getByPlaceholderText("Was ist zu tun?");
    await userEvent.type(input, "Nicht verlieren");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    expect(input).toBeDisabled();
    expect(screen.getByRole("button", { name: "Erstellen" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Abbrechen" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    expect(mockedApi.createTask).toHaveBeenCalledOnce();

    await act(async () => rejectCreate(new Error("Netzwerkfehler")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Netzwerkfehler");
    expect(input).toHaveValue("Nicht verlieren");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Erfasst: Nicht verlieren");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("");
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveFocus();
    expect(mockedApi.createTask).toHaveBeenCalledTimes(2);
  });

  it("locks switching, attachment changes and closing throughout an upload and failed create", async () => {
    let finishUpload!: (value: Awaited<ReturnType<typeof api.uploadPaperlessDocument>>) => void;
    let rejectCreate!: (error: Error) => void;
    mockedApi.uploadPaperlessDocument.mockImplementationOnce(() => new Promise(resolve => { finishUpload = resolve; }));
    mockedApi.createTask.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCreate = reject; }));
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.upload(screen.getByLabelText("Datei auswählen"), new File(["photo"], "draft.jpg", { type: "image/jpeg" }));
    await user.click(screen.getByRole("button", { name: "An Aufgabe anhängen" }));
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "Retained");
    await user.click(screen.getByRole("button", { name: "+ Projekt" }));
    await user.click(screen.getByRole("button", { name: "Erstellen" }));
    for (const name of ["Schließen", "Direkt", "Text / KI", "Foto / Datei", "Mit KI verarbeiten", "Foto erfassen", "Datei erfassen", "Foto zuschneiden", "+ Projekt", "Eingang"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await act(async () => finishUpload({ id: 8, title: "draft", originalFileName: "draft.jpg", mimeType: "image/jpeg" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "Schließen" })).toBeDisabled();
    await act(async () => rejectCreate(new Error("Create failed")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Create failed");
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Retained");
    expect(screen.getByText("draft.jpg")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mit KI verarbeiten" })).toBeEnabled();
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledOnce();
  });

  it("discards text and files before Back reuses the capture owner for another project", async () => {
    let back!: () => void;
    function ProjectCapture() {
      const navigate = useNavigate();
      const { pathname } = useLocation();
      back = () => navigate(-1);
      return (
        <InteractionScopeProvider captureTarget={{ kind: "story", storyId: Number(pathname.split("/").at(-1)) }}>
          <span>{pathname}</span>
          <QuickAdd />
        </InteractionScopeProvider>
      );
    }
    renderWithProviders(<ProjectCapture />, { initialEntries: ["/projects/4", "/projects/7"] });
    await openCapture();
    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Project seven");
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["draft"], "seven.pdf", { type: "application/pdf" }));
    await act(async () => back());
    await userEvent.click(await screen.findByRole("button", { name: "Verwerfen" }));
    await screen.findByText("/projects/4");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await openCapture();
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("");
    expect(screen.queryByText("seven.pdf")).not.toBeInTheDocument();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
  });

  it("does not open a previous capture while the next capture is pending", async () => {
    let rejectCreate!: (error: Error) => void;
    mockedApi.createTask
      .mockResolvedValueOnce(makeTask({ id: 76, title: "First" }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectCreate = reject; }));
    const user = userEvent.setup();
    renderWithProviders(<><QuickAdd /><OpenTaskProbe /></>);
    await openCapture();
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "First{enter}");
    const previous = await screen.findByRole("button", { name: "Öffnen" });
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "Second{enter}");
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    expect(previous).toBeDisabled();
    await user.click(previous);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("open-task-id")).toHaveTextContent("none");
    await act(async () => rejectCreate(new Error("Retry")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Retry");
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Second");
    expect(previous).toBeEnabled();
    await user.click(previous);
    expect(screen.getByTestId("open-task-id")).toHaveTextContent("none");
    await user.click(screen.getByRole("button", { name: "Verwerfen" }));
    expect(screen.getByTestId("open-task-id")).toHaveTextContent("76");
  });

  it("retires the previous success action when capture is closed and reopened", async () => {
    mockedApi.createTask.mockResolvedValue(makeTask({ id: 76, title: "First" }));
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "First{enter}");
    expect(await screen.findByRole("button", { name: "Öffnen" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Schließen" }));
    await openCapture();
    expect(screen.queryByRole("button", { name: "Öffnen" })).not.toBeInTheDocument();
  });

  it("locks the active intake draft until a failed launch can be retried", async () => {
    let rejectIntake!: (error: Error) => void;
    mockedApi.createIntake.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectIntake = reject; }));
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.type(screen.getByLabelText("Text"), "Retain source");
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    expect(screen.getByRole("button", { name: "Schließen" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Abbrechen" })).toBeDisabled();
    expect(screen.getByLabelText("Text")).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await act(async () => rejectIntake(new Error("Intake failed")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Intake failed");
    expect(screen.getByLabelText("Text")).toHaveValue("Retain source");
    expect(screen.getByRole("button", { name: "Verarbeiten" })).toBeEnabled();
    expect(mockedApi.createIntake).toHaveBeenCalledOnce();
  });

  it("does not navigate after the intake owner has been unmounted", async () => {
    let finishIntake!: (value: Awaited<ReturnType<typeof api.createIntake>>) => void;
    mockedApi.createIntake.mockImplementationOnce(() => new Promise(resolve => { finishIntake = resolve; }));
    function Harness() {
      const [visible, setVisible] = useState(true);
      const location = useLocation();
      return <><output data-testid="location">{location.pathname}</output><button onClick={() => setVisible(false)}>Unmount</button>{visible && <QuickAdd />}</>;
    }
    const user = userEvent.setup();
    renderWithProviders(<Harness />);
    await openCapture();
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.type(screen.getByLabelText("Text"), "Source");
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    fireEvent.click(screen.getByText("Unmount"));
    await act(async () => finishIntake({ id: "retired" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/");
  });

  it.each(["photo", "file"] as const)("keeps %s selection reachable before a title and cancellation write-free", async (mode) => {
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await userEvent.click(screen.getByRole("button", { name: "Foto / Datei" }));
    const input = screen.getByLabelText(mode === "photo" ? "Foto aufnehmen" : "Datei auswählen");
    const chooseFile = vi.spyOn(input as HTMLInputElement, "click");
    await userEvent.click(screen.getByRole("button", {
      name: mode === "photo" ? "Foto erfassen" : "Datei erfassen",
    }));
    if (mode === "photo") {
      expect(await screen.findByRole("dialog", { name: "Foto aufnehmen" })).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Bild auswählen" }));
      expect(screen.queryByRole("dialog", { name: "Foto aufnehmen" })).not.toBeInTheDocument();
    }
    expect(chooseFile).toHaveBeenCalledOnce();
    await userEvent.upload(input, new File(["material"], "material.jpg", { type: "image/jpeg" }));

    expect(screen.getByText("material.jpg")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "An Aufgabe anhängen" }));
    expect(screen.getByRole("button", { name: "Erstellen" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Foto zuschneiden" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
    await userEvent.click(screen.getByRole("button", { name: "Verwerfen" }));
    expect(screen.queryByPlaceholderText("Was ist zu tun?")).not.toBeInTheDocument();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
  });

  it("erhält den Capture-Entwurf beim Wechsel zu Verarbeiten und zurück", async () => {
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await userEvent.type(screen.getByPlaceholderText("Was ist zu tun?"), "Entwurf behalten");
    await userEvent.click(screen.getByRole("button", { name: "Text / KI" }));
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Entwurf behalten");
    await waitFor(() => expect(screen.getByRole("button", { name: "Text / KI" })).toHaveFocus());
  });

  it("preserves intake text and files when returning to manual capture and reopening intake", async () => {
    const user = userEvent.setup();
    const file = new File(["source"], "source.pdf", { type: "application/pdf" });
    mockedApi.createIntake.mockResolvedValue({ id: "intake-keep" } as never);
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.type(screen.getByPlaceholderText("Was ist zu tun?"), "Manual draft");
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.type(screen.getByLabelText("Text"), "Assisted draft");
    await user.upload(screen.getByLabelText("Datei auswählen", { selector: 'input:not(.visually-hidden)' }), file);
    await user.click(screen.getByRole("button", { name: "Abbrechen" }));
    expect(screen.getByPlaceholderText("Was ist zu tun?")).toHaveValue("Manual draft");
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    expect(screen.getByLabelText("Text")).toHaveValue("Assisted draft");
    expect(screen.getByText("source.pdf")).toBeInTheDocument();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledWith({
      text: "Assisted draft", files: [file],
    }));
  });

  it("starts a fresh intake draft after closing and reopening capture", async () => {
    const user = userEvent.setup();
    renderWithProviders(<QuickAdd />);
    await openCapture();
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    await user.type(screen.getByLabelText("Text"), "Old draft");
    await user.upload(
      screen.getByLabelText("Datei auswählen", { selector: 'input:not(.visually-hidden)' }),
      new File(["source"], "old.pdf", { type: "application/pdf" }),
    );
    await user.click(screen.getByRole("button", { name: "Schließen" }));
    await user.click(screen.getByRole("button", { name: "Weiter bearbeiten" }));
    expect(screen.getByLabelText("Text")).toHaveValue("Old draft");
    expect(screen.getByText("old.pdf")).toBeVisible();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Verwerfen" }));
    await openCapture();
    await user.click(screen.getByRole("button", { name: "Text / KI" }));
    expect(screen.getByLabelText("Text")).toHaveValue("");
    expect(screen.queryByText("old.pdf")).not.toBeInTheDocument();
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
  });
});
