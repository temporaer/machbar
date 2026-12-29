import { markdownValue, setMarkdownValue } from "../test/markdownEditor";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SharePage } from "./SharePage";
import { api } from "../lib/api";
import { RefreshProvider, useRefresh } from "../lib/refresh";
import { makeProject, makeTask } from "../test/fixtures";
import {
  deletePendingShareTarget,
  readPendingShareTarget,
} from "../lib/pendingShareTarget";

vi.mock("../lib/api", () => ({
  api: {
    getProjects: vi.fn(),
    getTags: vi.fn(),
    getHomeAssistantStatus: vi.fn(),
    searchTasks: vi.fn(),
    getAgenda: vi.fn(),
    appendTaskNotes: vi.fn(),
    appendProjectNotes: vi.fn(),
    updateTask: vi.fn(),
    updateProject: vi.fn(),
    createTask: vi.fn(),
    createProject: vi.fn(),
    uploadPaperlessDocument: vi.fn(),
    createIntake: vi.fn(),
  },
  paperlessDocumentThumbnailUrl: (id: number) =>
    `/api/integrations/paperless/documents/${id}/thumbnail`,
}));

vi.mock("../lib/pendingShareTarget", () => ({
  readPendingShareTarget: vi.fn(),
  deletePendingShareTarget: vi.fn(),
}));

vi.mock("../lib/identity", () => ({
  useIdentity: () => ({ currentMemberId: 1, members: [{ id: 1, name: "Mira" }] }),
}));

const mockedApi = vi.mocked(api, true);
const mockedReadPendingShareTarget = vi.mocked(readPendingShareTarget);
const mockedDeletePendingShareTarget = vi.mocked(deletePendingShareTarget);

function createLocalStorageMock() {
  let store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store = new Map<string, string>();
    },
  };
}

const localStorageMock = createLocalStorageMock();

const emptyAgenda = {
  missedPlans: [],
  projects: [],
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

function renderPage() {
  const router = createMemoryRouter([{
    path: "*", element: (
      <RefreshProvider>
        <SharePage />
        <RefreshButton />
        <CurrentPath />
      </RefreshProvider>
    ),
  }]);
  return render(<RouterProvider router={router} />);
}

function RefreshButton() {
  const { bump } = useRefresh();
  return <button onClick={() => void bump()}>Refresh test</button>;
}

function LifetimeShare() {
  const [identity, setIdentity] = useState(1);
  const [open, setOpen] = useState(true);
  return <>
    <button onClick={() => setOpen(false)}>Retire share</button>
    <button onClick={() => { setOpen(false); setIdentity(2); }}>Replace identity</button>
    <RefreshProvider key={identity}>
      <RefreshVersion />
      {open ? <SharePage /> : null}
    </RefreshProvider>
  </>;
}

function RefreshVersion() {
  const { version } = useRefresh();
  return <output data-testid="refresh-version">{version}</output>;
}

async function openMaterialSearch() {
  const intent = await screen.findByRole("button", { name: "Material ablegen" });
  if (intent.getAttribute("aria-pressed") !== "true") await userEvent.click(intent);
  if (!screen.queryByLabelText("Aufgaben und Projekte durchsuchen")) {
    await userEvent.click(screen.getByRole("button", { name: "Ziel suchen …" }));
  }
  return screen.findByLabelText("Aufgaben und Projekte durchsuchen");
}

async function chooseMaterial() {
  const intent = await screen.findByRole("button", { name: "Material ablegen" });
  if (intent.getAttribute("aria-pressed") !== "true") await userEvent.click(intent);
}

async function openNoteSearch() {
  const intent = await screen.findByRole("button", { name: "An Notiz anhängen" });
  if (intent.getAttribute("aria-pressed") !== "true") await userEvent.click(intent);
  if (!screen.queryByLabelText("Notizziele durchsuchen")) {
    await userEvent.click(screen.getByRole("button", { name: "Notizziel suchen …" }));
  }
  return screen.findByLabelText("Notizziele durchsuchen");
}

async function setAnnotation(value: string) {
  await userEvent.click(
    await screen.findByRole("button", { name: /Anmerkung hinzufügen|Anmerkung bearbeiten/ }),
  );
  await userEvent.type(screen.getByLabelText("Notiz"), value);
  await userEvent.click(screen.getByRole("button", { name: "Speichern" }));
}

async function editShareContent(title: string, source: string) {
  await userEvent.click(screen.getByRole("button", { name: "Inhalt bearbeiten" }));
  await userEvent.clear(screen.getByLabelText("Titel"));
  await userEvent.type(screen.getByLabelText("Titel"), title);
  await userEvent.clear(screen.getByLabelText("Quelle"));
  await userEvent.type(screen.getByLabelText("Quelle"), source);
  await userEvent.click(screen.getByRole("button", { name: "Speichern" }));
}

function CurrentPath() {
  const { pathname } = useLocation();
  return <output data-testid="current-path">{pathname}</output>;
}

async function appendToSelectedTarget() {
  await userEvent.click(screen.getByRole("button", { name: /An Notizen/ }));
}

describe("SharePage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, "localStorage", {
      value: localStorageMock,
      configurable: true,
    });
    window.localStorage.clear();
    mockedApi.getProjects.mockResolvedValue([]);
    mockedApi.getTags.mockResolvedValue([]);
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
    mockedApi.searchTasks.mockResolvedValue([]);
    mockedApi.getAgenda.mockResolvedValue(emptyAgenda);
    mockedDeletePendingShareTarget.mockResolvedValue();
    window.history.replaceState(null, "", "/");
  });

  it("shows all intents without opening a destination or submitting", async () => {
    window.history.replaceState(null, "", "/?title=Quelle&text=Text#/share");
    renderPage();

    expect(await screen.findByRole("button", { name: "Material ablegen" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Aufgabe erfassen" })).toBeVisible();
    expect(screen.getByRole("button", { name: "An Notiz anhängen" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Mit KI verarbeiten" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Ziel suchen …" })).not.toBeInTheDocument();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(mockedApi.createIntake).not.toHaveBeenCalled();
  });

  it("requires saving or cancelling one editor before opening another", async () => {
    window.history.replaceState(null, "", "/?title=Quelle&text=Text#/share");
    renderPage();
    const source = await screen.findByRole("button", { name: "Inhalt bearbeiten" });
    const annotation = screen.getByRole("button", { name: "Anmerkung hinzufügen" });
    const header = document.querySelector(".share-action-header")!;

    await userEvent.click(source);
    await userEvent.clear(screen.getByLabelText("Titel"));
    await userEvent.type(screen.getByLabelText("Titel"), "Bearbeitet");
    expect(annotation).toBeDisabled();
    expect(header).toContainElement(screen.getByRole("button", { name: "Speichern" }));
    expect(header).toContainElement(screen.getByRole("button", { name: "Abbrechen" }));
    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));
    expect(source).toHaveFocus();
    await userEvent.click(annotation);
    await userEvent.type(screen.getByLabelText("Notiz"), "Entwurf");
    expect(source).toBeDisabled();
    expect(header).toContainElement(screen.getByRole("button", { name: "Abbrechen" }));
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
    expect(annotation).toHaveFocus();
    expect(screen.getByText("Bearbeitet")).toBeVisible();
    expect(screen.queryByText("Entwurf")).not.toBeInTheDocument();
  });

  it("preserves destination, annotation and task draft when switching intents", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 4, title: "Sammlung" })]);
    window.history.replaceState(null, "", "/?title=Quelle&text=Text#/share");
    renderPage();
    await setAnnotation("Behalten");
    await userEvent.type(await openMaterialSearch(), "Sammlung");
    await userEvent.click(await screen.findByRole("button", { name: /Sammlung/ }));
    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));
    await userEvent.clear(screen.getByLabelText("Nur Titel reicht"));
    await userEvent.type(screen.getByLabelText("Nur Titel reicht"), "Eigener Titel");
    await userEvent.click(screen.getByRole("button", { name: "Material ablegen" }));
    expect(screen.getByText("Behalten")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeEnabled();
    expect(screen.getByText(/Aktuelles Ziel/)).toHaveTextContent("Sammlung");
    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));
    expect(screen.getByLabelText("Nur Titel reicht")).toHaveValue("Eigener Titel");
    expect(mockedApi.createTask).not.toHaveBeenCalled();
  });

  it("tracks visual viewport offsets and size for the Share workspace", async () => {
    const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const viewport = Object.assign(new EventTarget(), {
      offsetTop: 20, offsetLeft: 5, width: 350, height: 500,
    });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    try {
      window.history.replaceState(null, "", "/?title=Quelle&text=Text#/share");
      const { container, unmount } = renderPage();
      await screen.findByRole("button", { name: "Material ablegen" });
      const page = container.querySelector<HTMLElement>(".share-workspace")!;
      expect(page.style.getPropertyValue("--share-viewport-top")).toBe("20px");
      expect(page.style.getPropertyValue("--share-viewport-height")).toBe("500px");
      act(() => {
        viewport.offsetTop = 42;
        viewport.height = 280;
        viewport.dispatchEvent(new Event("resize"));
      });
      expect(page.style.getPropertyValue("--share-viewport-top")).toBe("42px");
      expect(page.style.getPropertyValue("--share-viewport-height")).toBe("280px");
      unmount();
    } finally {
      if (original) Object.defineProperty(window, "visualViewport", original);
      else Reflect.deleteProperty(window, "visualViewport");
    }
  });

  it("prefills the reused Capture editor from a shared page", async () => {
    window.history.replaceState(
      null,
      "",
      "/?title=Farmladen&url=https%3A%2F%2Fmaps.example%2Ffarm#/share",
    );
    renderPage();

    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));

    expect(screen.getByLabelText("Nur Titel reicht")).toHaveValue("Farmladen");
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("https://maps.example/farm");
    expect(window.location.search).toBe("");
  });

  it("refreshes untouched capture fields from saved share edits when reopened", async () => {
    window.history.replaceState(
      null,
      "",
      "/?title=Original&text=Ursprüngliche%20Quelle#/share",
    );
    renderPage();

    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
    await editShareContent("Aktueller Titel", "Aktuelle Quelle");
    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));

    expect(screen.getByLabelText("Nur Titel reicht")).toHaveValue("Aktueller Titel");
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Aktuelle Quelle");
  });

  it("preserves task-specific capture edits while saved share edits refresh untouched fields", async () => {
    window.history.replaceState(
      null,
      "",
      "/?title=Original&text=Ursprüngliche%20Quelle#/share",
    );
    renderPage();

    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));
    await userEvent.clear(screen.getByLabelText("Nur Titel reicht"));
    await userEvent.type(screen.getByLabelText("Nur Titel reicht"), "Aufgabentitel");
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
    await editShareContent("Aktueller Titel", "Aktuelle Quelle");
    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));

    expect(screen.getByLabelText("Nur Titel reicht")).toHaveValue("Aufgabentitel");
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Aktuelle Quelle");
  });

  it.each([
    ["  Für später  ", "Geteilte Nachricht\n\nhttps://example.com/story\n\nFür später"],
    ["   ", "Geteilte Nachricht\n\nhttps://example.com/story"],
  ])("passes shared text/link and optional note to Verarbeiten (%s)", async (note, expectedText) => {
    mockedApi.createIntake.mockResolvedValue({ id: "intake-1" });
    window.history.replaceState(
      null,
      "",
      "/?text=Geteilte%20Nachricht&url=https%3A%2F%2Fexample.com%2Fstory#/share",
    );
    renderPage();
    await setAnnotation(note);
    await userEvent.click(screen.getByRole("button", { name: "Mit KI verarbeiten" }));
    await userEvent.click(screen.getByRole("button", { name: "Verarbeiten" }));
    await waitFor(() => expect(mockedApi.createIntake).toHaveBeenCalledWith({
      text: expectedText,
      files: [],
    }));
  });

  it("shows an explicit exit instead of inert targets for an empty payload", async () => {
    window.history.replaceState(null, "", "/#/share");
    renderPage();

    expect(
      screen.getByText("Es wurde kein Inhalt zum Teilen übergeben."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zu Machbar" })).toBeInTheDocument();
    expect(screen.queryByText("+ Neue Aufgabe")).not.toBeInTheDocument();
  });

  it("shows a recoverable message when the service worker could not stage files", () => {
    window.history.replaceState(
      null,
      "",
      "/?shareError=storage#/share",
    );
    renderPage();

    expect(
      screen.getByText(
        "Der geteilte Inhalt konnte auf diesem Gerät nicht zwischengespeichert werden.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zu Machbar" })).toBeInTheDocument();
  });

  it("searches tasks and appends the incoming block immediately", async () => {
    const task = makeTask({ id: 8, title: "Urlaub planen", projectTitle: "Sommer" });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.appendTaskNotes.mockResolvedValue(task);
    window.history.replaceState(
      null,
      "",
      "/?text=Gasthaus%20Gutenberg&url=https%3A%2F%2Fmaps.example%2Fg#/share",
    );
    renderPage();

    await userEvent.type(await openNoteSearch(), "Urlaub");
    await userEvent.click(screen.getByRole("button", { name: /Urlaub planen/ }));
    expect(screen.queryByLabelText("Notizziele durchsuchen")).not.toBeInTheDocument();
    expect(mockedApi.appendTaskNotes).not.toHaveBeenCalled();
    await appendToSelectedTarget();

    await waitFor(() =>
      expect(mockedApi.appendTaskNotes).toHaveBeenCalledWith(
        8,
        "Gasthaus Gutenberg\n\nhttps://maps.example/g",
      ),
    );
    expect(await screen.findByText("Zu „Urlaub planen“ hinzugefügt")).toBeInTheDocument();
    expect(
      JSON.parse(window.localStorage.getItem("machbar:recent-share-note-targets") ?? "[]"),
    ).toEqual([{ kind: "task", id: 8 }]);
    expect(window.localStorage.getItem("machbar:recent-share-targets")).toBeNull();
  });

  it("appends to Project notes only after the explicit action", async () => {
    const project = makeProject({ id: 14, title: "Sommerreise" });
    mockedApi.getProjects.mockResolvedValue([project]);
    mockedApi.appendProjectNotes.mockResolvedValue(project as never);
    window.history.replaceState(
      null,
      "",
      "/?text=Hotel%20pr%C3%BCfen&url=https%3A%2F%2Fhotel.example#/share",
    );
    renderPage();

    await userEvent.type(await openNoteSearch(), "Sommerreise");
    await userEvent.click(screen.getByRole("button", { name: /Sommerreise/ }));
    expect(mockedApi.appendProjectNotes).not.toHaveBeenCalled();
    await appendToSelectedTarget();

    await waitFor(() =>
      expect(mockedApi.appendProjectNotes).toHaveBeenCalledWith(
        14,
        "Hotel prüfen\n\nhttps://hotel.example",
      ),
    );
    expect(mockedApi.createTask).not.toHaveBeenCalled();
  });

  it("saves editable shared content in a project and opens the new material", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 4, title: "Sammlung" })]);
    mockedApi.createTask.mockResolvedValue(
      makeTask({ id: 92, kind: "reference", title: "Bearbeiteter Titel" }),
    );
    window.history.replaceState(
      null,
      "",
      "/?title=Original&text=Zitierter%20Text&url=https%3A%2F%2Fexample.test#/share",
    );
    renderPage();

    await editShareContent("Bearbeiteter Titel", "https://edited.example/source");
    await userEvent.click(screen.getByRole("button", { name: "Inhalt bearbeiten" }));
    await userEvent.clear(screen.getByLabelText("Titel"));
    await userEvent.type(screen.getByLabelText("Titel"), "Verwerfen");
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
    expect(screen.getByRole("heading", { name: "Bearbeiteter Titel" })).toBeInTheDocument();
    await chooseMaterial();
    expect(screen.getByRole("heading", { name: "Bearbeiteter Titel" })).toBeInTheDocument();
    await setAnnotation("Für später prüfen");

    expect(
      screen.getByText(
        (_, element) => element?.classList.contains("share-current-destination") ?? false,
      ),
    ).toHaveTextContent("Projekt wählen");
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeDisabled();
    await userEvent.type(await openMaterialSearch(), "Sammlung");
    await userEvent.click(await screen.findByRole("button", { name: /Sammlung/ }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        {
          kind: "reference",
          title: "Bearbeiteter Titel",
          notes: "https://edited.example/source\n\nFür später prüfen",
          projectId: 4,
          parentTaskId: null,
        },
        expect.any(Object),
      ),
    );
    expect(await screen.findByRole("button", { name: "Ansehen" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Ansehen" }));
    expect(screen.getByTestId("current-path")).toHaveTextContent("/tasks/92");
  });

  it("shows recent material destinations and creates a Reference under the selected Project", async () => {
    const project = makeProject({ id: 4, title: "Geburtstag" });
    mockedApi.getProjects.mockResolvedValue([project as never]);
    mockedApi.createTask.mockResolvedValue(
      makeTask({ id: 90, kind: "reference", title: "Kuchenidee", projectId: 4 }),
    );
    window.localStorage.setItem(
      "machbar:recent-share-targets",
      JSON.stringify([{ kind: "project", id: 4 }]),
    );
    window.history.replaceState(null, "", "/?text=Kuchenidee#/share");
    renderPage();

    await chooseMaterial();
    expect(await screen.findByRole("heading", { name: "Zuletzt verwendet" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Heute" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Geburtstag/ }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith({
        kind: "reference",
        title: "Kuchenidee",
        notes: "",
        projectId: 4,
        parentTaskId: null,
      }, expect.any(Object)),
    );
    expect(mockedApi.appendProjectNotes).not.toHaveBeenCalled();
  });

  it("fills recent material slots from eligible destinations after stale entries", async () => {
    const projects = [
      makeProject({ id: 4, title: "Ziel vier" }),
      makeProject({ id: 5, title: "Ziel fünf" }),
    ];
    mockedApi.getProjects.mockResolvedValue(projects);
    mockedApi.searchTasks.mockResolvedValue([
      makeTask({ id: 1, title: "Aktion eins", kind: "action" }),
      makeTask({ id: 2, title: "Aktion zwei", kind: "action" }),
      makeTask({ id: 3, title: "Aktion drei", kind: "action" }),
    ]);
    window.localStorage.setItem(
      "machbar:recent-share-targets",
      JSON.stringify([
        { kind: "task", id: 1 },
        { kind: "task", id: 2 },
        { kind: "task", id: 3 },
        { kind: "project", id: 4 },
        { kind: "project", id: 5 },
      ]),
    );
    window.history.replaceState(null, "", "/?title=Material#/share");
    renderPage();

    await chooseMaterial();
    expect(await screen.findByRole("button", { name: /Ziel vier/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Ziel fünf/ })).toBeInTheDocument();
  });

  it("shows project ancestors reached through a task parent", async () => {
    const outer = makeProject({ id: 4, title: "Außen" });
    const subproject = makeProject({ id: 5, title: "Teilprojekt", parentId: 11 });
    const container = makeTask({
      id: 11,
      kind: "reference",
      title: "Behälter",
      projectId: 4,
    });
    mockedApi.getProjects.mockResolvedValue([outer, subproject]);
    mockedApi.searchTasks.mockResolvedValue([container]);
    window.localStorage.setItem(
      "machbar:recent-share-targets",
      JSON.stringify([{ kind: "project", id: 5 }]),
    );
    window.history.replaceState(null, "", "/?title=Material#/share");
    renderPage();

    await chooseMaterial();
    const recent = await screen.findByRole("button", { name: /Teilprojekt/ });
    expect(recent).toHaveTextContent("Außen › Behälter › Teilprojekt");
  });

  it("closes material destination search after choosing a result", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 4, title: "Geburtstag" }),
    ]);
    window.history.replaceState(null, "", "/?title=Kuchenidee#/share");
    renderPage();

    await userEvent.type(await openMaterialSearch(), "Geburtstag");
    await userEvent.click(await screen.findByRole("button", { name: /Geburtstag/ }));

    expect(screen.queryByLabelText("Aufgaben und Projekte durchsuchen")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Als Material speichern" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        (_, element) => element?.classList.contains("share-current-destination") ?? false,
      ),
    ).toHaveTextContent("Geburtstag");
  });

  it("files into the exact recent nested Reference in two taps", async () => {
    const project = makeProject({ id: 4, title: "Sommerurlaub" });
    const parent = makeTask({
      id: 11,
      kind: "reference",
      title: "Unterkunft",
      projectId: 4,
      projectTitle: "Sommerurlaub",
    });

    const destination = makeTask({
      id: 12,
      kind: "reference",
      title: "Unterkunft B",
      projectId: 4,
      parentTaskId: 11,
      projectTitle: "Sommerurlaub",
    });
    mockedApi.getProjects.mockResolvedValue([project]);
    mockedApi.searchTasks.mockResolvedValue([parent, destination]);
    mockedApi.createTask.mockResolvedValue(
      makeTask({ id: 93, kind: "reference", title: "Buchungsbestätigung" }),
    );
    window.localStorage.setItem(
      "machbar:recent-share-targets",
      JSON.stringify([{ kind: "task", id: 12 }]),
    );
    window.history.replaceState(null, "", "/?title=Bestätigung&url=https%3A%2F%2Fexample.test#/share");
    renderPage();

    const recent = await screen.findByRole("button", { name: /Unterkunft B/ });
    expect(recent).toHaveTextContent("Sommerurlaub › Unterkunft › Unterkunft B");
    expect(screen.getByRole("heading", { name: "Zuletzt verwendet · Material ablegen" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Als Material speichern" })).not.toBeInTheDocument();
    recent.focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Ziel suchen …" })).toHaveFocus();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Material ablegen" })).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByText(
        (_, element) => element?.classList.contains("share-current-destination") ?? false,
      ),
    ).toHaveTextContent("Sommerurlaub › Unterkunft › Unterkunft B");
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        {
          kind: "reference",
          title: "Bestätigung",
          notes: "https://example.test",
          projectId: 4,
          expectedParentProjectId: 4,
          parentTaskId: 12,
        },
        expect.any(Object),
      ),
    );
    expect(mockedApi.createTask).toHaveBeenCalledOnce();
    expect(JSON.parse(window.localStorage.getItem("machbar:recent-share-targets") ?? "[]")).toEqual([
      { kind: "task", id: 12 },
    ]);
  });

  it("only offers eligible recent material shortcuts and disables them while editing", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 4, title: "Sammlung" })]);
    mockedApi.searchTasks.mockResolvedValue([
      makeTask({ id: 12, kind: "reference", title: "Ohne Projekt", projectId: null }),
      makeTask({ id: 13, kind: "action", title: "Aufgabe" }),
      makeTask({ id: 14, kind: "reference", title: "Im Projekt", projectId: 4 }),
    ]);
    window.localStorage.setItem("machbar:recent-share-targets", JSON.stringify([
      { kind: "task", id: 12 }, { kind: "task", id: 13 }, { kind: "task", id: 14 },
    ]));
    window.history.replaceState(null, "", "/?title=Material#/share");
    renderPage();

    const target = await screen.findByRole("button", { name: /Im Projekt/ });
    expect(screen.queryByRole("button", { name: /Ohne Projekt|Aufgabe ·/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aufgabe erfassen" })).toBeVisible();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Inhalt bearbeiten" }));
    expect(target).toBeDisabled();
  });

  it("keeps the first screen compact with a long title and three recent targets", async () => {
    const projects = [
      makeProject({ id: 1, title: "Ziel Eins" }),
      makeProject({ id: 2, title: "Ziel Zwei" }),
      makeProject({ id: 3, title: "Ziel Drei" }),
    ];
    const longTitle =
      "Eine ungewöhnlich lange Überschrift für einen geteilten Reiseartikel";
    mockedApi.getProjects.mockResolvedValue(projects);
    window.localStorage.setItem(
      "machbar:recent-share-targets",
      JSON.stringify([
        { kind: "project", id: 1 },
        { kind: "project", id: 2 },
        { kind: "project", id: 3 },
      ]),
    );
    window.history.replaceState(
      null,
      "",
      `/?title=${encodeURIComponent(longTitle)}&url=https%3A%2F%2Fexample.test%2Farticle#/share`,
    );
    renderPage();

    expect(await screen.findByRole("heading", { name: longTitle })).toBeInTheDocument();
    expect(screen.getByText("example.test")).toBeInTheDocument();
    await chooseMaterial();
    expect(await screen.findByRole("button", { name: /Ziel Eins/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Ziel Zwei/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Ziel Drei/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeDisabled();
    expect(screen.queryByLabelText("Titel")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Aufgaben und Projekte durchsuchen")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Notiz")).not.toBeInTheDocument();
  });

  it("never turns a stale selected material destination into a standalone save", async () => {
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 4, title: "Sommerurlaub" })]);
    const destination = makeTask({
      id: 17,
      kind: "reference",
      title: "Reiseplan",
      projectId: 4,
      projectTitle: "Sommerurlaub",
    });

    mockedApi.searchTasks
      .mockResolvedValueOnce([destination])
      .mockResolvedValueOnce([]);
    mockedApi.createTask
      .mockRejectedValueOnce(
        Object.assign(new Error("stale"), {
          name: "ApiError",
          code: "stale_write_conflict",
        }),
      );
    window.localStorage.setItem(
      "machbar:recent-share-targets",
      JSON.stringify([{ kind: "task", id: 17 }]),
    );
    window.history.replaceState(null, "", "/?title=Link&url=https%3A%2F%2Fexample.test#/share");
    renderPage();

    await chooseMaterial();
    await userEvent.click(await screen.findByRole("button", { name: /Reiseplan/ }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() => expect(mockedApi.searchTasks).toHaveBeenCalledTimes(2));
    expect(
      screen.getByText(
        (_, element) => element?.classList.contains("share-current-destination") ?? false,
      ),
    ).toHaveTextContent("Projekt wählen");
    expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeDisabled();
    expect(mockedApi.createTask).toHaveBeenCalledOnce();

    mockedApi.createTask.mockResolvedValueOnce(makeTask({ id: 94, kind: "reference", title: "Link" }));
    await userEvent.type(await openMaterialSearch(), "Sommerurlaub");
    await userEvent.click(await screen.findByRole("button", { name: /Sommerurlaub/ }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 4, parentTaskId: null }),
        expect.any(Object),
      ),
    );
  });

  it("does not reuse a selected project when its refresh fails", async () => {
    mockedApi.getProjects
      .mockResolvedValueOnce([makeProject({ id: 4, title: "Sommerurlaub" })])
      .mockRejectedValue(new Error("Project refresh failed"));
    mockedApi.createTask.mockRejectedValueOnce(
      Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" }),
    );
    window.localStorage.setItem(
      "machbar:recent-share-targets",
      JSON.stringify([{ kind: "project", id: 4 }]),
    );
    window.history.replaceState(null, "", "/?title=Link&url=https%3A%2F%2Fexample.test#/share");
    renderPage();

    await chooseMaterial();
    await userEvent.click(await screen.findByRole("button", { name: /Sommerurlaub/ }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() => expect(mockedApi.getProjects).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeDisabled(),
    );
    expect(mockedApi.createTask).toHaveBeenCalledOnce();
  });

  it("requires reselection when a selected folder moves during a background refresh", async () => {
    mockedApi.getProjects.mockResolvedValue([
      makeProject({ id: 4, title: "Alt" }),
      makeProject({ id: 5, title: "Neu" }),
    ]);
    const folder = makeTask({ id: 17, kind: "reference", title: "Ordner", projectId: 4 });
    mockedApi.searchTasks.mockResolvedValueOnce([folder]).mockResolvedValue([{ ...folder, projectId: 5 }]);
    window.localStorage.setItem("machbar:recent-share-targets", JSON.stringify([{ kind: "task", id: 17 }]));
    window.history.replaceState(null, "", "/?title=Link&url=https%3A%2F%2Fexample.test#/share");
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: /Ordner/ }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh test" }));
    await waitFor(() => expect(mockedApi.searchTasks).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeDisabled());
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /Ordner/ }));
    expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeEnabled();
  });

  it.each(["projects", "tasks"] as const)("retries a failed %s refresh without losing the share", async (resource) => {
    const project = makeProject({ id: 4, title: "Reise" });
    const folder = makeTask({ id: 17, kind: "reference", title: "Ordner", projectId: 4 });
    mockedApi.getProjects.mockResolvedValue([project]);
    mockedApi.searchTasks.mockResolvedValue([folder]);
    const fetch = resource === "projects" ? mockedApi.getProjects : mockedApi.searchTasks;
    window.localStorage.setItem("machbar:recent-share-targets", JSON.stringify([{ kind: "task", id: 17 }]));
    window.history.replaceState(null, "", "/?title=Link&url=https%3A%2F%2Fexample.test#/share");
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: /Ordner/ }));
    await setAnnotation("Meine Notiz");
    fetch.mockRejectedValueOnce(new Error("Offline"));
    await userEvent.click(screen.getByRole("button", { name: "Refresh test" }));
    expect(await screen.findByRole("button", { name: "Erneut versuchen" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeDisabled();
    expect(mockedApi.createTask).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Als Material speichern" })).toBeEnabled());
    mockedApi.createTask.mockResolvedValueOnce(makeTask());
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ parentTaskId: 17, projectId: 4, notes: expect.stringContaining("Meine Notiz") }),
      expect.any(Object),
    ));
  });

  it("keeps the original project assertion when the folder moves during upload", async () => {
    const folder = makeTask({ id: 17, kind: "reference", title: "Ordner", projectId: 4 });
    mockedApi.getProjects.mockResolvedValue([makeProject({ id: 4 }), makeProject({ id: 5 })]);
    mockedApi.searchTasks.mockResolvedValueOnce([folder]).mockResolvedValue([{ ...folder, projectId: 5 }]);
    mockedReadPendingShareTarget.mockResolvedValue({
      title: "Beleg", text: "", url: "", files: [new File(["pdf"], "receipt.pdf", { type: "application/pdf" })],
    });
    let finishUpload!: (value: { id: number; title: string; originalFileName: string; mimeType: string }) => void;
    mockedApi.uploadPaperlessDocument.mockReturnValueOnce(new Promise((resolve) => { finishUpload = resolve; }));
    mockedApi.createTask.mockRejectedValueOnce(
      Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" }),
    );
    window.localStorage.setItem("machbar:recent-share-targets", JSON.stringify([{ kind: "task", id: 17 }]));
    window.history.replaceState(null, "", "/?shareId=pending-move#/share");
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: /Ordner/ }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
    await waitFor(() => expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledOnce());
    await userEvent.click(screen.getByRole("button", { name: "Refresh test" }));
    await waitFor(() => expect(mockedApi.searchTasks).toHaveBeenCalledTimes(2));
    await act(async () => finishUpload({ id: 1, title: "receipt", originalFileName: "receipt.pdf", mimeType: "application/pdf" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ parentTaskId: 17, projectId: 4, expectedParentProjectId: 4 }),
      expect.any(Object),
    ));
    expect(mockedDeletePendingShareTarget).not.toHaveBeenCalled();
  });

  it("keeps action tasks eligible for note append but excludes them from material filing", async () => {
    const action = makeTask({
      id: 18,
      title: "Flug buchen",
      projectId: 4,
      projectTitle: "Sommerurlaub",
    });
    mockedApi.searchTasks.mockResolvedValue([action]);
    mockedApi.appendTaskNotes.mockResolvedValue(action);
    window.history.replaceState(null, "", "/?text=Preisvergleich#/share");
    renderPage();

    await userEvent.type(await openMaterialSearch(), "Flug buchen");
    expect(screen.queryByRole("button", { name: /Flug buchen/ })).not.toBeInTheDocument();
    expect(screen.getByText("Kein Ziel passt zu dieser Suche.")).toBeInTheDocument();

    await userEvent.type(await openNoteSearch(), "Flug buchen");
    await userEvent.click(await screen.findByRole("button", { name: /Flug buchen/ }));
    await userEvent.click(screen.getByRole("button", { name: "An Notizen anhängen" }));
    await waitFor(() =>
      expect(mockedApi.appendTaskNotes).toHaveBeenCalledWith(18, "Preisvergleich"),
    );
  });

  it("previews and applies a Calendar deadline atomically to a Task without one", async () => {
    const task = makeTask({
      id: 8,
      revision: 3,
      title: "Elternabend vorbereiten",
      notes: "Bestehende Notiz",
    });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.updateTask.mockResolvedValue(
      makeTask({ ...task, revision: 4, dueDate: "2026-09-15" }),
    );
    window.history.replaceState(
      null,
      "",
      "/?title=Elternabend&text=15.%20Sept.%202026%20%E2%80%A2%2019%3A00%E2%80%9321%3A00%20%E2%80%A2%20Details%20ansehen%0Ahttps%3A%2F%2Fcalendar.app.google%2Fabc123#/share",
    );
    renderPage();

    expect(await screen.findByText("Fällig: 15.09.2026")).toBeInTheDocument();
    await userEvent.type(await openNoteSearch(), "Elternabend vorbereiten");
    await userEvent.click(
      screen.getByRole("button", { name: /Elternabend vorbereiten/ }),
    );
    await appendToSelectedTarget();

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(8, {
        notes:
          "Bestehende Notiz\n\nElternabend\n\n15. Sept. 2026 • 19:00–21:00 • Details ansehen\nhttps://calendar.app.google/abc123",
        dueDate: "2026-09-15",
        expectedRevision: 3,
      }),
    );
    expect(mockedApi.appendTaskNotes).not.toHaveBeenCalled();
  });

  it("saves material in a Project and never applies a Calendar deadline", async () => {
    const project = makeProject({
      id: 4,
      title: "Geburtstag",
      dueDate: "2026-09-21",
    });
    mockedApi.getProjects.mockResolvedValue([project]);
    mockedApi.createTask.mockResolvedValue(
      makeTask({ id: 90, kind: "reference", title: "Pauls Geburtstag", projectId: 4 }),
    );
    window.history.replaceState(
      null,
      "",
      "/?title=Pauls%20Geburtstag&text=21.%20September%202026%20%E2%80%A2%2015%3A00%0Ahttps%3A%2F%2Fcalendar.app.google%2Fbirthday#/share",
    );
    renderPage();

    await userEvent.type(await openMaterialSearch(), "Geburtstag");
    await userEvent.click(screen.getByRole("button", { name: /Geburtstag/ }));
    await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith({
        kind: "reference",
        title: "Pauls Geburtstag",
        notes: "21. September 2026 • 15:00\nhttps://calendar.app.google/birthday",
        projectId: 4,
        parentTaskId: null,
      }, expect.any(Object)),
    );
    expect(mockedApi.updateProject).not.toHaveBeenCalled();
    expect(mockedApi.appendProjectNotes).not.toHaveBeenCalled();
  });

  it("retains a failed task draft and creation identity through a stale Calendar conflict", async () => {
    const task = makeTask({ id: 8, revision: 3, title: "Geschenk kaufen", dueDate: "2026-09-20" });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.createTask.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(makeTask());
    mockedApi.updateTask.mockRejectedValueOnce(
      Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" }),
    );
    window.history.replaceState(
      null, "",
      "/?title=Pauls%20Geburtstag&text=21.%20September%202026%20%E2%80%A2%2015%3A00%0Ahttps%3A%2F%2Fcalendar.app.google%2Fbirthday#/share",
    );
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Aufgabe erfassen" }));
    await userEvent.clear(screen.getByLabelText("Nur Titel reicht"));
    await userEvent.type(screen.getByLabelText("Nur Titel reicht"), "Eigener Entwurf");
    setMarkdownValue(screen.getByLabelText("Notizen"), "Meine Notizen");
    await userEvent.click(screen.getByRole("button", { name: "Zusätzliche Angaben" }));
    await userEvent.click(screen.getByRole("button", { name: "+ Person" }));
    await userEvent.click(screen.getByRole("button", { name: "Mira" }));
    const titleInput = screen.getByLabelText("Nur Titel reicht");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(1));
    const firstIntent = mockedApi.createTask.mock.calls[0]![1];
    expect(await screen.findByRole("alert")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "An Notiz anhängen" }));
    await userEvent.type(await openNoteSearch(), "Geschenk");
    await userEvent.click(screen.getByRole("button", { name: /Geschenk kaufen/ }));
    await appendToSelectedTarget();
    expect(screen.queryByRole("button", { name: "Erstellen" })).not.toBeInTheDocument();
    const header = document.querySelector(".share-action-header")!;
    expect(header).toContainElement(screen.getByRole("button", { name: "Bestehende Deadline behalten" }));
    expect(header).toContainElement(screen.getByRole("button", { name: "21.09.2026 übernehmen" }));
    expect(screen.getByRole("button", { name: "21.09.2026 übernehmen" })).toHaveAccessibleDescription(
      "„Geschenk kaufen“ ist bereits am 20.09.2026 fällig. Kalendertermin: 21.09.2026.",
    );
    expect(screen.getByRole("button", { name: "Inhalt bearbeiten" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Anmerkung hinzufügen" })).toBeDisabled();
    expect(titleInput.closest(".share-capture")).toHaveAttribute("hidden");
    expect(mockedApi.createTask).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "21.09.2026 übernehmen" }));
    await waitFor(() => expect(mockedApi.updateTask).toHaveBeenCalledTimes(1));
    await screen.findByText(/Dieser Eintrag wurde auf einem anderen Gerät geändert/);
    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));
    expect(screen.getByLabelText("Nur Titel reicht")).toBe(titleInput);
    expect(screen.getByLabelText("Nur Titel reicht")).toHaveValue("Eigener Entwurf");
    expect(markdownValue(screen.getByLabelText("Notizen"))).toBe("Meine Notizen");
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledTimes(2));
    expect(mockedApi.createTask.mock.calls[1]![1]).toBe(firstIntent);
    expect(mockedApi.createTask.mock.calls[1]![0]).toEqual(expect.objectContaining({
      title: "Eigener Entwurf", notes: "Meine Notizen", ownerMemberId: 1,
      ownerInheritanceMode: "explicit",
    }));
  });

  it("keeps an existing Task deadline after an inline Calendar conflict choice", async () => {
    const task = makeTask({
      id: 8,
      title: "Geschenk kaufen",
      dueDate: "2026-09-20",
    });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.appendTaskNotes.mockResolvedValue(task);
    window.history.replaceState(
      null,
      "",
      "/?title=Pauls%20Geburtstag&text=21.%20September%202026%20%E2%80%A2%2015%3A00%0Ahttps%3A%2F%2Fcalendar.app.google%2Fbirthday#/share",
    );
    renderPage();

    await userEvent.type(await openNoteSearch(), "Geschenk");
    await userEvent.click(screen.getByRole("button", { name: /Geschenk kaufen/ }));
    await appendToSelectedTarget();

    expect(
      screen.getByText(
        "„Geschenk kaufen“ ist bereits am 20.09.2026 fällig. Kalendertermin: 21.09.2026.",
      ),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Bestehende Deadline behalten" }),
    );

    await waitFor(() =>
      expect(mockedApi.appendTaskNotes).toHaveBeenCalledOnce(),
    );
    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("prefills the existing Capture form with the parsed Calendar deadline", async () => {
    window.history.replaceState(
      null,
      "",
      "/?title=Elternabend&text=15.%20September%202026%20%E2%80%A2%2019%3A00%0Ahttps%3A%2F%2Fcalendar.app.google%2Fabc123#/share",
    );
    renderPage();

    await userEvent.click(
      await screen.findByRole("button", { name: "Aufgabe erfassen" }),
    );

    expect(screen.getByLabelText("Fällig")).toHaveValue("15.09.2026");
  });

  it("reloads destinations and reports a stale atomic Calendar update", async () => {
    const task = makeTask({
      id: 8,
      revision: 3,
      title: "Elternabend vorbereiten",
      notes: "Bestehende Notiz",
    });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.updateTask.mockRejectedValue(
      Object.assign(new Error("stale"), {
        name: "ApiError",
        code: "stale_write_conflict",
      }),
    );
    window.history.replaceState(
      null,
      "",
      "/?title=Elternabend&text=15.%20September%202026%20%E2%80%A2%2019%3A00%0Ahttps%3A%2F%2Fcalendar.app.google%2Fabc123#/share",
    );
    renderPage();

    await userEvent.type(await openNoteSearch(), "Elternabend");
    await userEvent.click(
      screen.getByRole("button", { name: /Elternabend vorbereiten/ }),
    );
    await appendToSelectedTarget();

    expect(
      await screen.findByText(
        "Dieser Eintrag wurde auf einem anderen Gerät geändert. Die neueste Version wurde geladen und dein Entwurf beibehalten.",
      ),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(mockedApi.getProjects).toHaveBeenCalledTimes(2);
      expect(mockedApi.searchTasks).toHaveBeenCalledTimes(2);
    });
  });

  it("loads a mixed multi-file POST share and appends all references to an existing task", async () => {
    const task = makeTask({ id: 8, title: "Belege" });
    const files = [
      new File(["image"], "receipt.jpg", { type: "image/jpeg" }),
      new File(["pdf"], "manual.pdf", { type: "application/pdf" }),
    ];
    mockedReadPendingShareTarget.mockResolvedValue({
      title: "Unterlagen",
      text: "Bitte ablegen",
      url: "",
      files,
    });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.uploadPaperlessDocument
      .mockResolvedValueOnce({
        id: 41,
        title: "receipt",
        originalFileName: "receipt.jpg",
        mimeType: "image/jpeg",
      })
      .mockResolvedValueOnce({
        id: 42,
        title: "manual",
        originalFileName: "manual.pdf",
        mimeType: "application/pdf",
      });
    mockedApi.appendTaskNotes.mockResolvedValue(task);
    window.history.replaceState(null, "", "/?shareId=pending-1#/share");
    renderPage();

    expect(await screen.findByText("2 geteilte Anhänge")).toBeInTheDocument();
    await userEvent.type(await openNoteSearch(), "Belege");
    await userEvent.click(screen.getByRole("button", { name: /Belege/ }));
    await appendToSelectedTarget();

    await waitFor(() =>
      expect(mockedApi.appendTaskNotes).toHaveBeenCalledWith(
        8,
        "Unterlagen\n\nBitte ablegen\n\n![receipt.jpg](paperless:41)\n\n[manual.pdf](paperless:42)",
      ),
    );
    expect(mockedDeletePendingShareTarget).toHaveBeenCalledWith("pending-1");
    expect(window.location.search).toBe("");
  });

  it("uploads pending files before the reused CaptureForm creates a task", async () => {
    const file = new File(["pdf"], "receipt.pdf", {
      type: "application/pdf",
    });
    mockedReadPendingShareTarget.mockResolvedValue({
      title: "Beleg",
      text: "",
      url: "",
      files: [file],
    });
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 51,
      title: "receipt",
      originalFileName: "receipt.pdf",
      mimeType: "application/pdf",
    });
    const createdTask = makeTask({ id: 51, title: "Beleg" });
    mockedApi.createTask.mockResolvedValue(createdTask);
    window.history.replaceState(null, "", "/?shareId=pending-2#/share");
    renderPage();

    await userEvent.click(
      await screen.findByRole("button", { name: "Aufgabe erfassen" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Beleg",
          notes: "[receipt.pdf](paperless:51)",
        }), expect.any(Object),
      ),
    );
    await waitFor(() => expect(mockedDeletePendingShareTarget).toHaveBeenCalledWith("pending-2"));
  });

  it("preserves the optional share note when creating a new task", async () => {
    const file = new File(["pdf"], "receipt.pdf", {
      type: "application/pdf",
    });
    mockedReadPendingShareTarget.mockResolvedValue({
      title: "Beleg",
      text: "Bitte ablegen",
      url: "",
      files: [file],
    });
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 52,
      title: "receipt",
      originalFileName: "receipt.pdf",
      mimeType: "application/pdf",
    });
    const createdTask = makeTask({ id: 52, title: "Beleg" });
    mockedApi.createTask.mockResolvedValue(createdTask);
    window.history.replaceState(null, "", "/?shareId=pending-4#/share");
    renderPage();

    await setAnnotation("Für die Steuer");
    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));

    await waitFor(() =>
      expect(mockedApi.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Beleg",
          notes:
            "Bitte ablegen\n\n[receipt.pdf](paperless:52)\n\nFür die Steuer",
        }), expect.any(Object),
      ),
    );
  });

  it("retries only the failed file when switching from note append to task capture", async () => {
    const files = ["one.pdf", "two.pdf"].map(name => new File([name], name, { type: "application/pdf" }));
    mockedReadPendingShareTarget.mockResolvedValue({ title: "Beleg", text: "", url: "", files });
    mockedApi.searchTasks.mockResolvedValue([makeTask({ id: 8, title: "Belege" })]);
    mockedApi.uploadPaperlessDocument
      .mockResolvedValueOnce({ id: 1, title: "one", originalFileName: "one.pdf", mimeType: "application/pdf" })
      .mockRejectedValueOnce(new Error("Upload interrupted"))
      .mockResolvedValueOnce({ id: 2, title: "two", originalFileName: "two.pdf", mimeType: "application/pdf" });
    mockedApi.createTask.mockResolvedValue(makeTask({ title: "Beleg" }));
    window.history.replaceState(null, "", "/?shareId=partial-upload#/share");
    renderPage();
    await userEvent.type(await openNoteSearch(), "Belege");
    await userEvent.click(screen.getByRole("button", { name: /Belege/ }));
    await appendToSelectedTarget();
    expect(await screen.findByRole("alert")).toHaveTextContent("Upload interrupted");
    expect(mockedApi.appendTaskNotes).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Aufgabe erfassen" }));
    await userEvent.click(screen.getByRole("button", { name: "Erstellen" }));
    await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ notes: "[one.pdf](paperless:1)\n\n[two.pdf](paperless:2)" }), expect.any(Object),
    ));
    expect(mockedApi.uploadPaperlessDocument.mock.calls.map(([file]) => file.name))
      .toEqual(["one.pdf", "two.pdf", "two.pdf"]);
  });

  it("reuses successful uploads when appending is retried", async () => {
    const task = makeTask({ id: 8, title: "Belege" });
    const file = new File(["pdf"], "receipt.pdf", {
      type: "application/pdf",
    });
    mockedReadPendingShareTarget.mockResolvedValue({
      title: "",
      text: "",
      url: "",
      files: [file],
    });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 61,
      title: "receipt",
      originalFileName: "receipt.pdf",
      mimeType: "application/pdf",
    });
    mockedApi.appendTaskNotes
      .mockRejectedValueOnce(new Error("Temporary append failure"))
      .mockResolvedValueOnce(task);
    window.history.replaceState(null, "", "/?shareId=pending-3#/share");
    renderPage();

    await userEvent.type(await openNoteSearch(), "Belege");
    const destination = screen.getByRole("button", { name: /Belege/ });
    await userEvent.click(destination);
    await appendToSelectedTarget();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Temporary append failure",
    );
    await appendToSelectedTarget();

    await waitFor(() =>
      expect(mockedApi.appendTaskNotes).toHaveBeenCalledTimes(2),
    );
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1);
  });

  it.each(["note", "material"] as const)("does not publish a retired %s write's success", async (mode) => {
    const task = makeTask({ id: 8, title: "Belege" });
    const project = makeProject({ id: 4, title: "Sammlung" });
    mockedApi.searchTasks.mockResolvedValue([task]);
    mockedApi.getProjects.mockResolvedValue([project]);
    let finish!: (result: typeof task) => void;
    const result = new Promise<typeof task>(resolve => { finish = resolve; });
    if (mode === "note") mockedApi.appendTaskNotes.mockReturnValueOnce(result);
    else mockedApi.createTask.mockReturnValueOnce(result);
    mockedReadPendingShareTarget.mockResolvedValue({ title: "Quelle", text: "", url: "", files: [] });
    window.history.replaceState(null, "", "/?shareId=retired#/share");
    const { unmount } = renderPage();
    if (mode === "note") {
      await userEvent.type(await openNoteSearch(), "Belege");
      await userEvent.click(screen.getByRole("button", { name: /Belege/ }));
      await appendToSelectedTarget();
      await waitFor(() => expect(mockedApi.appendTaskNotes).toHaveBeenCalledOnce());
    } else {
      await userEvent.type(await openMaterialSearch(), "Sammlung");
      await userEvent.click(screen.getByRole("button", { name: /Sammlung/ }));
      await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
      await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalledOnce());
    }
    unmount();
    await act(async () => { finish(task); });
    expect(mockedDeletePendingShareTarget).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(mode === "note" ? "machbar:recent-share-note-targets" : "machbar:recent-share-targets")).toBeNull();
  });

  it.each(["note", "calendar", "material"] as const)(
    "invalidates the original scope once for a %s write, but not a replacement identity",
    async (mode) => {
      for (const lifetime of ["mounted", "retired", "replacement"] as const) {
        window.localStorage.clear();
        const task = makeTask({ id: 8, title: "Belege", dueDate: null });
        mockedApi.searchTasks.mockResolvedValue([task]);
        mockedApi.getProjects.mockResolvedValue([makeProject({ id: 4, title: "Sammlung" })]);
        let finish!: (result: typeof task) => void;
        const pending = new Promise<typeof task>(resolve => { finish = resolve; });
        if (mode === "note") mockedApi.appendTaskNotes.mockReturnValueOnce(pending);
        else if (mode === "calendar") mockedApi.updateTask.mockReturnValueOnce(pending);
        else mockedApi.createTask.mockReturnValueOnce(pending);
        window.history.replaceState(null, "", mode === "calendar"
          ? "/?title=Termin&text=15.%20September%202026%20%E2%80%A2%2019%3A00%0Ahttps%3A%2F%2Fcalendar.app.google%2Fabc123#/share"
          : "/?title=Quelle#/share");
        const router = createMemoryRouter([{ path: "*", element: <LifetimeShare /> }]);
        const view = render(<RouterProvider router={router} />);
        if (mode === "material") {
          await userEvent.type(await openMaterialSearch(), "Sammlung");
          await userEvent.click(screen.getByRole("button", { name: /Sammlung/ }));
          await userEvent.click(screen.getByRole("button", { name: "Als Material speichern" }));
          await waitFor(() => expect(mockedApi.createTask).toHaveBeenCalled());
        } else {
          await userEvent.type(await openNoteSearch(), "Belege");
          await userEvent.click(screen.getByRole("button", { name: /Belege/ }));
          await appendToSelectedTarget();
          await waitFor(() => expect(mode === "note" ? mockedApi.appendTaskNotes : mockedApi.updateTask).toHaveBeenCalled());
        }
        if (lifetime !== "mounted") {
          await userEvent.click(screen.getByRole("button", { name: lifetime === "replacement" ? "Replace identity" : "Retire share" }));
        }
        await act(async () => { finish(task); });
        expect(screen.getByTestId("refresh-version")).toHaveTextContent(lifetime === "replacement" ? "0" : "1");
        view.unmount();
        vi.clearAllMocks();
      }
    },
  );
});
