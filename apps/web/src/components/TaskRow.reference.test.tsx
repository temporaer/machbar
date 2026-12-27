import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "../test/testUtils";
import { TaskOutline } from "./TaskOutline";
import { api } from "../lib/api";
import { makeMember, makeTask } from "../test/fixtures";
import { TaskWorkflowHost } from "./TaskWorkflowHost";

vi.mock("../lib/api", () => ({
  api: {
    getMembers: vi.fn(),
    getTask: vi.fn(),
    completeTask: vi.fn(),
    cancelTask: vi.fn(),
    reopenTask: vi.fn(),
    updateTask: vi.fn(),
    moveTask: vi.fn(),
    makeTaskAction: vi.fn(),
  },
  paperlessDocumentDownloadUrl: (id: number) => `/paperless/${id}/download`,
  paperlessDocumentPreviewUrl: (id: number) => `/paperless/${id}/preview`,
  paperlessDocumentThumbnailUrl: (id: number) => `/paperless/${id}/thumbnail`,
}));

const mockedApi = vi.mocked(api, true);

describe("TaskRow – reference presentation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.getMembers.mockResolvedValue([makeMember({ id: 1 })]);
  });

  it("renders a reference row without a completion checkbox, status controls, or next-action badge", async () => {
    const reference = makeTask({
      id: 1,
      kind: "reference",
      title: "Unterkunft",
      notes: "https://example.com/ Gute Lage",
    });
    renderWithProviders(<TaskOutline tasks={[reference]} emptyMessage="Nichts da" />);

    await screen.findByText("Unterkunft");
    expect(screen.queryByRole("button", { name: "Erledigt" })).not.toBeInTheDocument();
    expect(screen.queryByText("Aktiv")).not.toBeInTheDocument();
  });

  it("uses a neutral material surface in an attention outline without task lifecycle chrome", async () => {
    const reference = makeTask({
      id: 1,
      kind: "reference",
      title: "Unterkunft",
      status: "actionable",
      notes: "Eine ruhige Notiz",
    });
    const action = makeTask({
      id: 2,
      kind: "action",
      title: "Buchen",
      dueDate: "2026-12-27",
      children: [reference],
    });
    const { container } = renderWithProviders(
      <TaskOutline
        tasks={[action]}
        emptyMessage="Nichts da"
        attentionTone="due-today"
        attentionDate="2026-12-27"
      />,
    );

    await screen.findByText("Unterkunft");
    const row = container.querySelector(`[data-workitem-id="${reference.id}"]`)!;
    expect(row).toHaveClass("task-row-reference");
    expect(row).not.toHaveClass("task-row-attention-urgent");
    expect(row).not.toHaveClass("task-row-surface-actionable");
    expect(row.querySelector(".task-row-checkbox")).toBeNull();
    expect(row.querySelector(".task-row-reference-glyph")).toBeNull();
    expect(row.querySelector(".material-card-icon svg")).toBeInTheDocument();
    expect(row.querySelector(".material-card-kind")).toHaveTextContent("Material");
    expect(container.querySelector(`[data-workitem-id="${action.id}"]`))
      .toHaveClass("task-row-attention-urgent");
  });

  it("renders the reference's primary web link as an openable link and the remaining text separately", async () => {
    const reference = makeTask({
      id: 1,
      kind: "reference",
      title: "Camping Wang",
      notes: "https://camping-wang.ch/\n\nDirekt am See",
    });
    renderWithProviders(
      <>
        <TaskOutline tasks={[reference]} emptyMessage="Nichts da" />
        <TaskWorkflowHost />
      </>,
    );

    const link = await screen.findByRole("link", { name: /camping-wang\.ch/ });
    expect(link).toHaveAttribute("href", "https://camping-wang.ch/");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link.closest("button")).toBeNull();
    expect(await screen.findByText("Direkt am See")).toBeInTheDocument();
  });

  it("keeps notes, additional safe links, and multiple Paperless attachments in mixed material", async () => {
    const reference = makeTask({
      id: 3,
      kind: "reference",
      title: "Reiseunterlagen",
      notes:
        "[Reiseplan](https://travel.example/plan)\n\nPersönliche Notiz\n\n[Hotel](https://hotel.example)\n\n![Extern](https://tracker.example/pixel.png)\n\n![Relativ](/tracking-pixel.png)\n\n![Beleg](paperless:41)\n\n[Ticket](paperless:42)",
    });
    renderWithProviders(<TaskOutline tasks={[reference]} emptyMessage="Nichts da" />);

    const card = (await screen.findByText("Reiseunterlagen")).closest("article")!;
    expect(within(card).getByRole("link", { name: "Link öffnen: Reiseplan, travel.example" }))
      .toHaveAttribute("href", "https://travel.example/plan");
    expect(within(card).getByRole("link", { name: "Hotel" }))
      .toHaveAttribute("href", "https://hotel.example");
    expect(within(card).getByText("Persönliche Notiz")).toBeInTheDocument();
    expect(card.querySelectorAll(".paperless-attachment-tile")).toHaveLength(2);
    expect(card.querySelectorAll("img")).toHaveLength(2);
    expect(Array.from(card.querySelectorAll("img")).every(image =>
      image.getAttribute("src")?.startsWith("/paperless/"),
    )).toBe(true);
  });

  it.each([
    [
      "de",
      "Link öffnen: Reiseplan, travel.example",
      "Link öffnen: travel.example",
      "Link öffnen: www.Travel.example",
    ],
    [
      "en",
      "Open link: Reiseplan, travel.example",
      "Open link: travel.example",
      "Open link: www.Travel.example",
    ],
  ] as const)("keeps named and bare bookmark labels accessible in %s", async (
    locale,
    namedAccessibleName,
    bareAccessibleName,
    wwwAccessibleName,
  ) => {
    const named = makeTask({
      id: 5,
      kind: "reference",
      title: "Named source",
      notes: "[Reiseplan](https://travel.example/plan)\n\n[Stadtplan](https://travel.example/map)",
    });
    const bare = makeTask({
      id: 6,
      kind: "reference",
      title: "Bare source",
      notes: "https://travel.example/overview",
    });
    const wwwNamed = makeTask({
      id: 7,
      kind: "reference",
      title: "WWW source",
      notes: "[www.Travel.example](https://www.travel.example/domain)",
    });
    renderWithProviders(
      <TaskOutline tasks={[named, bare, wwwNamed]} emptyMessage="Nothing here" />,
      { locale },
    );

    expect(await screen.findByRole("link", { name: namedAccessibleName }))
      .toHaveAttribute("href", "https://travel.example/plan");
    expect(screen.getByRole("link", { name: "Stadtplan" }))
      .toHaveAttribute("href", "https://travel.example/map");
    expect(screen.getByRole("link", { name: bareAccessibleName }))
      .toHaveAttribute("href", "https://travel.example/overview");
    expect(screen.getByRole("link", { name: wwwAccessibleName }))
      .toHaveAttribute("href", "https://www.travel.example/domain");
  });

  it.each([
    {
      label: "note",
      notes: "A short source note",
      expectedText: "A short source note",
      notesCount: 1,
      sourceCount: 0,
      attachmentCount: 0,
    },
    {
      label: "web link",
      notes: "[Source](https://source.example/page)",
      expectedText: "source.example",
      notesCount: 0,
      sourceCount: 1,
      attachmentCount: 0,
    },
    {
      label: "Paperless document",
      notes: "[Invoice](paperless:92)",
      expectedText: "Invoice",
      notesCount: 0,
      sourceCount: 0,
      attachmentCount: 1,
    },
  ])("renders a $label reference without empty content placeholders", async ({
    notes,
    expectedText,
    notesCount,
    sourceCount,
    attachmentCount,
  }) => {
    const reference = makeTask({ id: 4, kind: "reference", title: "Source", notes });
    const { container } = renderWithProviders(
      <TaskOutline tasks={[reference]} emptyMessage="Nichts da" />,
    );

    const card = (
      await screen.findByRole("button", { name: "Material öffnen: Source" })
    ).closest("article")!;
    expect(card).toHaveTextContent(expectedText);
    expect(card.querySelectorAll(".material-card-source")).toHaveLength(sourceCount);
    expect(card.querySelectorAll(".material-card-notes")).toHaveLength(notesCount);
    expect(card.querySelectorAll(".paperless-attachment-tile")).toHaveLength(attachmentCount);
    expect(container.querySelector(".material-card-context")).toBeNull();
  });

  it("does not offer positional insertion for a reference in an organizable outline", async () => {
    const reference = makeTask({
      id: 1,
      kind: "reference",
      title: "Camping Wang",
    });
    renderWithProviders(
      <TaskOutline tasks={[reference]} emptyMessage="Nichts da" organizable />,
    );

    await screen.findByText("Camping Wang");
    await userEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    expect(
      screen.queryByRole("button", { name: "Aufgabe danach einfügen" }),
    ).not.toBeInTheDocument();
    expect(document.querySelector(".task-row-successor-slot")).toBeNull();
  });


  it("still renders drag-handle/expand affordances and children for a reference", async () => {
    const child = makeTask({ id: 2, kind: "action", title: "Hotel buchen" });
    const reference = makeTask({
      id: 1,
      kind: "reference",
      title: "Hotels",
      children: [child],
    });
    renderWithProviders(<TaskOutline tasks={[reference]} emptyMessage="Nichts da" />);

    await screen.findByText("Hotels");
    expect(await screen.findByText("Hotel buchen")).toBeInTheDocument();
  });
});
