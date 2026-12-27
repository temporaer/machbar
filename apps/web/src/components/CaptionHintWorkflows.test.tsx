import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import {
  makeMember,
  makePhysicalContext,
  makeTag,
  makeTask,
} from "../test/fixtures";
import { renderWithProviders } from "../test/testUtils";
import { TaskContextsSheet } from "./TaskContextsSheet";
import { TaskOwnerSheet } from "./TaskOwnerSheet";
import { TaskPlanningSheet } from "./TaskPlanningSheet";
import { TaskTagsSheet } from "./TaskTagsSheet";

vi.mock("../lib/api", () => ({
  api: {
    getMembers: vi.fn(),
    getTags: vi.fn(),
    getHomeAssistantStatus: vi.fn(),
    updateTask: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api, true);
const createdAt = new Date(2026, 8, 14, 12).toISOString();

describe("caption hints in focused task workflows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.getMembers.mockResolvedValue([]);
    mockedApi.getTags.mockResolvedValue([]);
    mockedApi.getHomeAssistantStatus.mockResolvedValue(null as never);
  });

  it("commits accepted schedule and deadline hints with one cleaned-title patch", async () => {
    const task = makeTask({
      id: 41,
      revision: 3,
      title: "Fenster morgen putzen, bis Freitag",
      createdAt,
    });
    mockedApi.updateTask.mockResolvedValue({ ...task, revision: 4 } as never);
    renderWithProviders(<TaskPlanningSheet initialTarget="scheduled" task={task} onClose={vi.fn()} />);

    await userEvent.click(
      screen.getByRole("button", { name: /^Planen: 15\./ }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "+ Deadline hinzufügen" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /^Deadline: 18\./ }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Speichern" }));

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(41, {
        scheduledDate: "2026-09-15",
        dueDate: "2026-09-18",
        title: "Fenster putzen",
        expectedRevision: 3,
      }),
    );
  });

  it("does not mutate anything when a staged planning hint is cancelled", async () => {
    const task = makeTask({
      id: 42,
      title: "Fenster morgen putzen",
      createdAt,
    });
    renderWithProviders(<TaskPlanningSheet initialTarget="scheduled" task={task} onClose={vi.fn()} />);

    await userEvent.click(
      screen.getByRole("button", { name: /^Planen: 15\./ }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));

    expect(mockedApi.updateTask).not.toHaveBeenCalled();
  });

  it("passes an accepted member and cleaned title through the owner callback", async () => {
    const anna = makeMember({ id: 7, name: "Anna" });
    const onSelect = vi.fn().mockResolvedValue(undefined);
    renderWithProviders(
      <TaskOwnerSheet
        title="Zuweisen"
        taskTitle="für Anna anrufen"
        createdAt={createdAt}
        members={[anna]}
        ownerMemberId={null}
        ownerInheritanceMode="none"
        inheritedOwnerId={null}
        inheritanceSource={null}
        onClose={vi.fn()}
        onSelect={onSelect}
      />,
    );

    await userEvent.click(
      screen.getAllByRole("button", { name: "Anna" })[0]!,
    );

    expect(onSelect).toHaveBeenCalledWith(
      { ownerMemberId: 7, ownerInheritanceMode: "explicit" },
      "anrufen",
    );
  });

  it("shows a pending task recipient and offers withdrawal before a replacement request", async () => {
    const anna = makeMember({ id: 7, name: "Anna" });
    const onOffer = vi.fn().mockResolvedValue(undefined);
    const onWithdraw = vi.fn().mockResolvedValue(undefined);
    const props = {
      title: "Zuweisen",
      taskTitle: "Task title",
      members: [anna],
      ownerMemberId: 1,
      ownerInheritanceMode: "explicit" as const,
      inheritedOwnerId: null,
      inheritanceSource: null,
      onClose: vi.fn(),
      onSelect: vi.fn().mockResolvedValue(undefined),
      canOffer: true,
      onOffer,
      excludeMemberId: 1,
      onWithdraw,
    };
    const view = renderWithProviders(
      <TaskOwnerSheet {...props} pendingRecipientName="Anna" />,
    );

    expect(screen.getByText("Wartet auf Antwort von Anna")).toBeVisible();
    expect(screen.getByRole("button", { name: "Zurückziehen" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Übergabe anfragen" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Zurückziehen" }));
    expect(onWithdraw).toHaveBeenCalledOnce();
    expect(onOffer).not.toHaveBeenCalled();

    view.rerender(
      <TaskOwnerSheet {...props} pendingRecipientName={null} />,
    );
    expect(screen.getByRole("button", { name: "Übergabe anfragen" })).toBeVisible();
  });

  it("adds an existing tag and cleans only its source phrase", async () => {
    const tag = makeTag({ id: 8, name: "Heizung" });
    const task = makeTask({
      id: 43,
      revision: 2,
      title: "#Heizung prüfen",
      createdAt,
    });
    mockedApi.getTags.mockResolvedValue([tag]);
    mockedApi.updateTask.mockResolvedValue({ ...task, revision: 3 } as never);
    renderWithProviders(<TaskTagsSheet task={task} onClose={vi.fn()} />);

    await userEvent.click(
      (await screen.findAllByRole("button", { name: "Heizung" }))[0]!,
    );

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(43, {
        tagIds: [8],
        title: "prüfen",
        expectedRevision: 2,
      }),
    );
  });

  it("adds a known active context with canonical explicit inheritance semantics", async () => {
    const context = makePhysicalContext({ id: 9, name: "Baumarkt" });
    const task = makeTask({
      id: 44,
      revision: 5,
      title: "Baumarkt Schrauben holen",
      createdAt,
      contextInheritanceMode: "inherit",
    });
    mockedApi.getHomeAssistantStatus.mockResolvedValue({
      connected: true,
      contexts: [context],
    } as never);
    mockedApi.updateTask.mockResolvedValue({ ...task, revision: 6 } as never);
    renderWithProviders(<TaskContextsSheet task={task} onClose={vi.fn()} />);

    await userEvent.click(
      (await screen.findAllByRole("button", { name: "Baumarkt" }))[0]!,
    );

    await waitFor(() =>
      expect(mockedApi.updateTask).toHaveBeenCalledWith(44, {
        contextInheritanceMode: "explicit",
        contextIds: [9],
        title: "Schrauben holen",
        expectedRevision: 5,
      }),
    );
  });

});
