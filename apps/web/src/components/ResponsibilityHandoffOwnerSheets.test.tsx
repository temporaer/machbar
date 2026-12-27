import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type ResponsibilityHandoff } from "../lib/api";
import { useProjectWorkflow } from "../lib/projectWorkflowContext";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { renderWithProviders } from "../test/testUtils";
import { makeMember, makeProject, makeTask } from "../test/fixtures";
import { ProjectWorkflowHost } from "./ProjectWorkflowHost";
import { TaskWorkflowHost } from "./TaskWorkflowHost";

const owner = makeMember({ id: 1, name: "Mira" });
const recipient = makeMember({ id: 2, name: "Jonas" });
const task = makeTask({
  id: 731,
  title: "Assigned task",
  ownerMemberId: owner.id,
  ownerInheritanceMode: "explicit",
  effectiveOwnerId: owner.id,
});
const project = makeProject({
  id: 732,
  title: "Assigned project",
  ownerMemberId: owner.id,
});

function handoff(entityType: "task" | "project", workItemId: number, id: number): ResponsibilityHandoff {
  return {
    id,
    entityType,
    workItemId,
    requesterMemberId: owner.id,
    recipientMemberId: recipient.id,
    requestedAt: "2026-01-01T10:00:00.000Z",
    resolvedAt: null,
    attentionAcknowledgedAt: null,
    status: "pending",
    direction: "outgoing",
    needsAttention: false,
    item: {
      title: entityType === "task" ? task.title : project.title,
      status: entityType === "task" ? task.status : project.status,
      dueDate: null,
      scheduledDate: null,
      revisitAt: null,
      currentOwnerMemberId: owner.id,
      inheritedTaskCount: 0,
    },
  };
}

function TaskControls() {
  const workflow = useTaskWorkflow();
  return <>
    <button type="button" onClick={() => workflow.open("assignOwner", task.id)}>Open task owner</button>
    <TaskWorkflowHost />
  </>;
}

function ProjectControls() {
  const workflow = useProjectWorkflow();
  return <>
    <button type="button" onClick={() => workflow.open("assignDriver", project.id)}>Open project owner</button>
    <ProjectWorkflowHost />
  </>;
}

describe("responsibility handoff owner sheets", () => {
  afterEach(() => vi.restoreAllMocks());

  function mockIdentity() {
    vi.spyOn(api, "getAuthStatus").mockResolvedValue({ enabled: true, authenticated: true, member: owner });
    vi.spyOn(api, "getMembers").mockResolvedValue([owner, recipient]);
  }

  it("loads and withdraws a pending task offer when its owner sheet is reopened", async () => {
    mockIdentity();
    vi.spyOn(api, "getTask").mockResolvedValue(task);
    const pending = handoff("task", task.id, 81);
    vi.spyOn(api, "getResponsibilityHandoffs")
      .mockResolvedValueOnce([pending])
      .mockResolvedValue([{ ...pending, status: "withdrawn", resolvedAt: "2026-01-02T10:00:00.000Z" }]);
    const resolve = vi.spyOn(api, "resolveResponsibilityHandoff").mockResolvedValue({
      ...pending,
      status: "withdrawn",
      resolvedAt: "2026-01-02T10:00:00.000Z",
    });
    renderWithProviders(<TaskControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open task owner" }));
    expect(await screen.findByText("Wartet auf Antwort von Jonas")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Zurückziehen" }));
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(81, "withdraw"));
    expect(await screen.findByRole("button", { name: "Übergabe anfragen" })).toBeVisible();
    expect(api.getResponsibilityHandoffs).toHaveBeenCalled();
  });

  it("shows a failed task handoff read and retries it", async () => {
    mockIdentity();
    vi.spyOn(api, "getTask").mockResolvedValue(task);
    const pending = handoff("task", task.id, 83);
    vi.spyOn(api, "getResponsibilityHandoffs")
      .mockRejectedValueOnce(new Error("Handoff read failed"))
      .mockResolvedValueOnce([pending]);
    renderWithProviders(<TaskControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open task owner" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Handoff read failed");
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(await screen.findByText("Wartet auf Antwort von Jonas")).toBeVisible();
    expect(api.getResponsibilityHandoffs).toHaveBeenCalledTimes(2);
  });

  it("keeps a task handoff visible and retryable after a failed background refresh", async () => {
    mockIdentity();
    vi.spyOn(api, "getTask").mockResolvedValue(task);
    const pending = handoff("task", task.id, 85);
    vi.spyOn(api, "getResponsibilityHandoffs")
      .mockResolvedValueOnce([pending])
      .mockRejectedValueOnce(new Error("Handoff refresh failed"))
      .mockResolvedValueOnce([pending]);
    renderWithProviders(<TaskControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open task owner" }));
    expect(await screen.findByText("Wartet auf Antwort von Jonas")).toBeVisible();
    act(() => window.dispatchEvent(new Event("focus")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Handoff refresh failed");
    expect(screen.getByRole("button", { name: "Zurückziehen" })).toBeEnabled();

    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(api.getResponsibilityHandoffs).toHaveBeenCalledTimes(3));
    expect(screen.queryByText("Handoff refresh failed")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zurückziehen" })).toBeEnabled();
  });

  it("loads and withdraws a pending project offer when its driver sheet is reopened", async () => {
    mockIdentity();
    vi.spyOn(api, "getProject").mockResolvedValue({ ...project, tasks: [] });
    const pending = handoff("project", project.id, 82);
    vi.spyOn(api, "getResponsibilityHandoffs")
      .mockResolvedValueOnce([pending])
      .mockResolvedValue([{ ...pending, status: "withdrawn", resolvedAt: "2026-01-02T10:00:00.000Z" }]);
    const resolve = vi.spyOn(api, "resolveResponsibilityHandoff").mockResolvedValue({
      ...pending,
      status: "withdrawn",
      resolvedAt: "2026-01-02T10:00:00.000Z",
    });
    renderWithProviders(<ProjectControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open project owner" }));
    expect(await screen.findByText("Wartet auf Antwort von Jonas")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Zurückziehen" }));
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(82, "withdraw"));
    expect(await screen.findByRole("button", { name: "Übergabe anfragen" })).toBeVisible();
    expect(api.getResponsibilityHandoffs).toHaveBeenCalled();
  });

  it("shows a failed project handoff read and retries it", async () => {
    mockIdentity();
    vi.spyOn(api, "getProject").mockResolvedValue({ ...project, tasks: [] });
    const pending = handoff("project", project.id, 84);
    vi.spyOn(api, "getResponsibilityHandoffs")
      .mockRejectedValueOnce(new Error("Handoff read failed"))
      .mockResolvedValueOnce([pending]);
    renderWithProviders(<ProjectControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open project owner" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Handoff read failed");
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(await screen.findByText("Wartet auf Antwort von Jonas")).toBeVisible();
    expect(api.getResponsibilityHandoffs).toHaveBeenCalledTimes(2);
  });
});

describe("handoff offer eligibility", () => {
  afterEach(() => vi.restoreAllMocks());

  function mockIdentity() {
    vi.spyOn(api, "getAuthStatus").mockResolvedValue({ enabled: true, authenticated: true, member: owner });
    vi.spyOn(api, "getMembers").mockResolvedValue([owner, recipient]);
    vi.spyOn(api, "getResponsibilityHandoffs").mockResolvedValue([]);
  }

  it.each([
    { state: "terminal", changes: { status: "done" as const } },
    { state: "durably private", changes: { privacyOwnerMemberId: owner.id } },
  ])("keeps direct task assignment but hides offers for $state work", async ({ changes }) => {
    mockIdentity();
    vi.spyOn(api, "getTask").mockResolvedValue({ ...task, ...changes });
    renderWithProviders(<TaskControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open task owner" }));
    expect(await screen.findByRole("group")).toBeVisible();
    expect(screen.getByRole("button", { name: recipient.name })).toBeVisible();
    expect(screen.queryByLabelText("Zuständigkeit zur Übernahme anbieten")).not.toBeInTheDocument();
  });

  it.each([
    { state: "terminal", changes: { status: "archived" as const } },
    { state: "durably private", changes: { privacyOwnerMemberId: owner.id } },
  ])("keeps direct project assignment but hides offers for $state work", async ({ changes }) => {
    mockIdentity();
    vi.spyOn(api, "getProject").mockResolvedValue({ ...project, ...changes, tasks: [] });
    renderWithProviders(<ProjectControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open project owner" }));
    expect(await screen.findByRole("group")).toBeVisible();
    expect(screen.getByRole("button", { name: recipient.name })).toBeVisible();
    expect(screen.queryByLabelText("Zuständigkeit zur Übernahme anbieten")).not.toBeInTheDocument();
  });

  it("does not offer an unowned task when authenticated identity is unresolved", async () => {
    vi.spyOn(api, "getAuthStatus").mockResolvedValue({ enabled: true, authenticated: true, member: null });
    vi.spyOn(api, "getMembers").mockResolvedValue([owner, recipient]);
    vi.spyOn(api, "getResponsibilityHandoffs").mockResolvedValue([]);
    vi.spyOn(api, "getTask").mockResolvedValue({
      ...task,
      ownerMemberId: null,
      ownerInheritanceMode: "none",
      effectiveOwnerId: null,
    });
    renderWithProviders(<TaskControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open task owner" }));
    expect(await screen.findByRole("group")).toBeVisible();
    expect(screen.getByRole("button", { name: recipient.name })).toBeVisible();
    expect(screen.queryByLabelText("Zuständigkeit zur Übernahme anbieten")).not.toBeInTheDocument();
  });

  it("does not offer an unowned project when authenticated identity is unresolved", async () => {
    vi.spyOn(api, "getAuthStatus").mockResolvedValue({ enabled: true, authenticated: true, member: null });
    vi.spyOn(api, "getMembers").mockResolvedValue([owner, recipient]);
    vi.spyOn(api, "getResponsibilityHandoffs").mockResolvedValue([]);
    vi.spyOn(api, "getProject").mockResolvedValue({
      ...project,
      ownerMemberId: null,
      tasks: [],
    });
    renderWithProviders(<ProjectControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open project owner" }));
    expect(await screen.findByRole("group")).toBeVisible();
    expect(screen.getByRole("button", { name: recipient.name })).toBeVisible();
    expect(screen.queryByLabelText("Zuständigkeit zur Übernahme anbieten")).not.toBeInTheDocument();
  });

  it("keeps task-owner assignment available while the handoff list is loading", async () => {
    mockIdentity();
    vi.spyOn(api, "getTask").mockResolvedValue(task);
    vi.spyOn(api, "getResponsibilityHandoffs").mockReturnValue(new Promise<ResponsibilityHandoff[]>(() => {}));
    renderWithProviders(<TaskControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open task owner" }));
    expect(await screen.findByRole("group")).toBeVisible();
    expect(await screen.findByRole("status")).toBeVisible();
    expect(screen.getByRole("button", { name: recipient.name })).toBeEnabled();
    expect(screen.queryByLabelText("Zuständigkeit zur Übernahme anbieten")).not.toBeInTheDocument();
  });

  it("keeps project-driver assignment available while the handoff list is loading", async () => {
    mockIdentity();
    vi.spyOn(api, "getProject").mockResolvedValue({ ...project, tasks: [] });
    vi.spyOn(api, "getResponsibilityHandoffs").mockReturnValue(new Promise<ResponsibilityHandoff[]>(() => {}));
    renderWithProviders(<ProjectControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open project owner" }));
    expect(await screen.findByRole("group")).toBeVisible();
    expect(await screen.findByRole("status")).toBeVisible();
    expect(screen.getByRole("button", { name: recipient.name })).toBeEnabled();
    expect(screen.queryByLabelText("Zuständigkeit zur Übernahme anbieten")).not.toBeInTheDocument();
  });

  it("keeps direct task assignment usable after the handoff list fails to load", async () => {
    mockIdentity();
    vi.spyOn(api, "getTask").mockResolvedValue(task);
    vi.spyOn(api, "getResponsibilityHandoffs").mockRejectedValue(new Error("Handoff read failed"));
    const updateTask = vi.spyOn(api, "updateTask").mockResolvedValue({
      ...task,
      ownerMemberId: recipient.id,
      effectiveOwnerId: recipient.id,
    });
    renderWithProviders(<TaskControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open task owner" }));
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: recipient.name }));
    await waitFor(() => expect(updateTask).toHaveBeenCalled());
  });

  it("keeps direct project assignment usable after the handoff list fails to load", async () => {
    mockIdentity();
    vi.spyOn(api, "getProject").mockResolvedValue({ ...project, tasks: [] });
    vi.spyOn(api, "getResponsibilityHandoffs").mockRejectedValue(new Error("Handoff read failed"));
    const updateProject = vi.spyOn(api, "updateProject").mockResolvedValue({
      ...project,
      ownerMemberId: recipient.id,
    });
    renderWithProviders(<ProjectControls />);

    await userEvent.click(screen.getByRole("button", { name: "Open project owner" }));
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: recipient.name }));
    await waitFor(() => expect(updateProject).toHaveBeenCalled());
  });
});
