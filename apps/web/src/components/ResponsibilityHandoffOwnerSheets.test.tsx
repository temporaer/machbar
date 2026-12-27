import { screen, waitFor } from "@testing-library/react";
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
});
