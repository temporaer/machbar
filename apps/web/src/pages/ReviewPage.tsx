import { flattenTasks } from "../lib/taskHelpers";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  ReviewCategory,
  ReviewItem,
  ReviewReason,
  Task,
} from "@machbar/shared";
import { useLocation, useNavigate } from "react-router-dom";
import { api, type ProjectWithActions } from "../lib/api";
import { useAsync, type AsyncState } from "../lib/useAsync";
import { useProjectActions } from "../lib/useProjectActions";
import type { WorkItemCommand } from "../lib/commands";
import { useWorkItemCommands } from "../lib/useWorkItemCommands";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { useProjectWorkflow } from "../lib/projectWorkflowContext";
import { useTaskActions, useTaskCommandEligibility } from "../lib/useTaskActions";
import { useIdentity } from "../lib/identity";
import {
  useTaskDetail,
  type TaskDetailFocusField,
} from "../lib/taskDetailContext";
import { useStrings } from "../lib/strings";
import { ErrorState, EmptyState, LoadingState } from "../components/AsyncStates";
import { PageHeader } from "../components/PageHeader";
import { ViewCompletionNotice } from "../components/ViewCompletionNotice";
import { RefinementTools } from "../components/RefinementTools";
import { ChildPolicyPrompt } from "../components/ChildPolicyPrompt";
import { InteractionScopeProvider } from "../lib/interactionScope";
import "./ReviewPage.css";

interface ReviewReturn {
  issueKey: string;
  issueIndex: number;
}

interface ReviewLocationState {
  reviewReturn?: ReviewReturn;
}

const categoryOrder: ReviewCategory[] = [
  "clarification_repair",
  "completion",
  "reconsider",
];

function reviewItemKey(item: ReviewItem): string {
  return `${item.entityType}:${item.entityId}:${item.category}:${item.reason}`;
}

function ReviewCard({ cardRef, children }: {
  cardRef: (element: HTMLElement | null) => void;
  children: ReactNode;
}) {
  return <article className="card review-item" ref={cardRef} tabIndex={-1}>{children}</article>;
}

export function ReviewPage() {
  const { currentMemberId } = useIdentity();
  const accessResource = useMemo(
    () => ({ type: "view" as const, key: `review:${currentMemberId}` }),
    [currentMemberId],
  );
  const itemsRead = useAsync(() => api.getReviewItems(), [currentMemberId], accessResource);
  const projectsRead = useAsync(() => api.getProjects(), [], accessResource);
  const tasksRead = useAsync(() => api.searchTasks({}), [], accessResource);
  const cachedReadsAvailable = [itemsRead, projectsRead, tasksRead].every(read => read.data !== null);
  const readUnavailable = [itemsRead, projectsRead, tasksRead].some(
    read => read.error !== null || read.refreshError !== null,
  );
  return (
    <InteractionScopeProvider>
      <ViewCompletionNotice
        accessResource={accessResource}
        enabled={cachedReadsAvailable}
        readUnavailable={readUnavailable}
      >
        <ReviewPageContent
          accessResource={accessResource}
          itemsRead={itemsRead}
          projectsRead={projectsRead}
          tasksRead={tasksRead}
          readUnavailable={readUnavailable}
        />
      </ViewCompletionNotice>
    </InteractionScopeProvider>
  );
}

function ReviewPageContent({
  accessResource,
  itemsRead,
  projectsRead,
  tasksRead,
  readUnavailable,
}: {
  accessResource: { type: "view"; key: string };
  itemsRead: AsyncState<ReviewItem[]>;
  projectsRead: AsyncState<ProjectWithActions[]>;
  tasksRead: AsyncState<Task[]>;
  readUnavailable: boolean;
}) {
  const strings = useStrings();
  const navigate = useNavigate();
  const location = useLocation();
  const taskDetail = useTaskDetail();
  const { currentMemberId } = useIdentity();
  const taskWorkflow = useTaskWorkflow();
  const projectWorkflow = useProjectWorkflow();
  const dispatch = useWorkItemCommands();
  const itemRefs = useRef(new Map<string, HTMLElement>());
  const [workflowReturn, setWorkflowReturn] = useState<ReviewReturn | null>(null);
  const [workflowOpened, setWorkflowOpened] = useState(false);
  const [planningOpen, setPlanningOpen] = useState(false);
  const {
    data: items,
    loading: itemsLoading,
    error: itemsError,
    refreshError: itemsRefreshError,
    reload: reloadItems,
  } = itemsRead;
  const {
    data: projects,
    loading: projectsLoading,
    error: projectsError,
    refreshError: projectsRefreshError,
    reload: reloadProjects,
  } = projectsRead;
  const {
    data: tasks,
    loading: tasksLoading,
    error: tasksError,
    refreshError: tasksRefreshError,
    reload: reloadTasks,
  } = tasksRead;
  const projectActions = useProjectActions();
  const taskActions = useTaskActions();
  const commandEligibility = useTaskCommandEligibility();
  const projectById = useMemo(
    () => new Map((projects ?? []).map((project) => [project.id, project])),
    [projects],
  );
  const taskById = useMemo(
    () => new Map(flattenTasks(tasks ?? []).map((task) => [task.id, task])),
    [tasks],
  );
  const candidates = (items ?? []).map(item => ({ ...item, id: reviewItemKey(item) }));
  const buckets = {
    clarification_repair: candidates.filter(item => item.category === "clarification_repair"),
    completion: candidates.filter(item => item.category === "completion"),
    reconsider: candidates.filter(item => item.category === "reconsider"),
  };
  const visibleItems = categoryOrder.flatMap(category => buckets[category]);
  const groups = categoryOrder.map(category => ({ category, items: buckets[category] }))
    .filter(group => group.items.length > 0);

  const focusReturnedItem = (origin: ReviewReturn) => {
    const candidates = visibleItems;
    const target =
      candidates.find((item) => reviewItemKey(item) === origin.issueKey) ??
      candidates[Math.min(origin.issueIndex, candidates.length - 1)];
    if (!target) return;
    requestAnimationFrame(() => {
      const element = itemRefs.current.get(reviewItemKey(target));
      element?.scrollIntoView?.({ block: "nearest" });
      element?.focus();
    });
  };

  useEffect(() => {
    const origin = (location.state as ReviewLocationState | null)?.reviewReturn;
    if (!origin || !items) return;
    focusReturnedItem(origin);
    navigate(location.pathname, { replace: true, state: null });
  }, [items, location.pathname, location.state, navigate]);

  useEffect(() => {
    if (!workflowReturn) return;
    const anyOpen =
      taskDetail.openTaskId !== null ||
      taskWorkflow.current !== null ||
      projectWorkflow.current !== null;
    if (anyOpen) {
      setWorkflowOpened(true);
      return;
    }
    if (!workflowOpened) return;
    const origin = workflowReturn;
    setWorkflowReturn(null);
    setWorkflowOpened(false);
    reloadItems();
    focusReturnedItem(origin);
  }, [
    taskDetail.openTaskId,
    taskWorkflow.current,
    projectWorkflow.current,
    workflowReturn,
    workflowOpened,
  ]);

  const reasonText = (reason: ReviewReason): string => {
    switch (reason) {
      case "missing_driver":
        return strings.reviewReasonMissingDriver;
      case "no_viable_progress_path":
        return strings.reviewReasonNoProgressPath;
      case "xl_without_children":
        return strings.reviewReasonXlWithoutChildren;
      case "waiting_without_followup":
        return strings.reviewReasonWaiting;
      case "broken_blocker_path":
        return strings.reviewReasonBlocked;
      case "completion_review":
        return strings.reviewReasonCompletion;
      case "backlog_planned_work":
        return strings.reviewReasonBacklogPlannedWork;
      case "backlog_revisit_reached":
        return strings.reviewReasonBacklogRevisitReached;
      case "project_revisit_reached":
        return strings.reviewReasonProjectRevisitReached;
      case "task_scheduled_before_resurface":
        return strings.reviewReasonTaskScheduledBeforeResurface;
      case "task_due_before_resurface":
        return strings.reviewReasonTaskDueBeforeResurface;
      case "project_due_before_resurface":
        return strings.reviewReasonProjectDueBeforeResurface;
      case "completed_project_open_work":
        return strings.reviewReasonCompletedProjectOpenWork;
      case "active_stale":
      case "backlog_stale":
      case "backlog_due":
      case "standalone_someday_stale":
        return strings.reviewReasonAge;
      default:
        return strings.reviewReasonGeneric;
    }
  };
  const categoryLabel = (category: ReviewCategory): string => {
    switch (category) {
      case "clarification_repair":
        return strings.reviewCategoryStructure;
      case "completion":
        return strings.reviewCategoryCompletion;
      case "reconsider":
      default:
        return strings.reviewCategoryRoutine;
    }
  };
  const actionLabel = (item: ReviewItem): string => {
    if (item.reason === "backlog_revisit_reached") {
      return strings.reviewRescheduleRevisit;
    }
    switch (item.suggestedAction.code) {
      case "assign_driver":
        return strings.assignDriver;
      case "add_next_action":
        return strings.addNextAction;
      case "plan_task":
        return strings.plan;
      case "defer_project":
        return strings.deferProject;
      case "activate_project":
        return strings.activateProject;
      case "project_lifecycle":
        return strings.projectLifecycle;
      case "set_followup":
        return strings.reviewActionSetFollowup;
      case "resolve_blocker":
        return strings.reviewActionResolveBlocker;
      case "add_child":
        return strings.addChild;
      case "review_completion":
        return strings.completeStory;
      case "review_project":
      case "review_task":
      default:
        return strings.reviewOpenDetails;
    }
  };
  const openTask = (
    taskId: number,
    item: ReviewItem,
    issueIndex: number,
    focus?: TaskDetailFocusField,
  ) => {
    dispatchWithReturn(
      focus ? { type: "task.open", taskId, focusField: focus } : { type: "task.open", taskId },
      item,
      issueIndex,
    );
  };
  /**
   * Dispatches a repair as a semantic command and remembers which review
   * issue it came from, so closing the focused workflow returns focus to
   * that row and refreshes the queue. Review owns *which* repair a reason
   * calls for; it does not own how that repair is edited — that is the
   * task/project workflow host's job (see `useWorkItemCommands()`).
   */
  const dispatchWithReturn = (
    command: WorkItemCommand,
    item: ReviewItem,
    issueIndex: number,
  ) => {
    setWorkflowReturn({ issueKey: reviewItemKey(item), issueIndex });
    setWorkflowOpened(false);
    dispatch(command);
  };
  /** Repairs that genuinely belong on the project page rather than in a sheet. */
  const openProjectPage = (item: ReviewItem, issueIndex: number, focus?: string) => {
    const projectId = item.projectId ?? item.entityId;
    navigate(`/projects/${projectId}${focus ? `?focus=${focus}` : ""}`, {
      state: { reviewReturn: { issueKey: reviewItemKey(item), issueIndex } },
    });
  };
  const repair = (item: ReviewItem, issueIndex: number) => {
    const targetId = item.suggestedAction.targetEntityId ?? item.entityId;
    const story = projectById.get(item.projectId ?? item.entityId);
    switch (item.suggestedAction.code) {
      case "assign_driver":
        if (story) {
          dispatchWithReturn({ type: "story.assignDriver", story }, item, issueIndex);
          return;
        }
        openProjectPage(item, issueIndex, "driver");
        return;
      case "add_next_action":
        openProjectPage(item, issueIndex, "next-action");
        return;
      case "plan_task":
        dispatchWithReturn({ type: "task.plan", taskId: targetId }, item, issueIndex);
        return;
      case "defer_project":
        if (story) {
          dispatchWithReturn({ type: "story.defer", story }, item, issueIndex);
          return;
        }
        openProjectPage(item, issueIndex, "planning");
        return;
      case "activate_project":
      case "project_lifecycle":
        openProjectPage(item, issueIndex);
        return;
      case "review_completion":
        if (story) {
          dispatchWithReturn({ type: "story.complete", story }, item, issueIndex);
          return;
        }
        openProjectPage(item, issueIndex, "completion");
        return;
      case "set_followup":
        dispatchWithReturn(
          { type: "task.availability", taskId: targetId },
          item,
          issueIndex,
        );
        return;
      case "resolve_blocker":
        // Dependencies stay a real collection section of the task document,
        // so this is a genuine `task.open` intent — not a semantic command
        // borrowing the detail sheet as an editor.
        openTask(targetId, item, issueIndex, "dependencies");
        return;
      case "add_child":
        dispatchWithReturn({ type: "task.split", taskId: targetId }, item, issueIndex);
        return;
      case "review_task":
        openTask(targetId, item, issueIndex);
        return;
      case "review_project":
      default:
        openProjectPage(item, issueIndex);
    }
  };
  const openDetails = (item: ReviewItem, issueIndex: number) => {
    if (item.entityType === "task") {
      openTask(item.entityId, item, issueIndex);
      return;
    }
    navigate(`/projects/${item.entityId}`, {
      state: { reviewReturn: { issueKey: reviewItemKey(item), issueIndex } },
    });
  };

  const projectDecisionButtons = (item: ReviewItem) => {
    const project = projectById.get(item.entityId);
    if (!project) return null;
    const displayed = project;
    if (item.reason === "backlog_revisit_reached") {
      const issueIndex = visibleItems.findIndex(candidate => reviewItemKey(candidate) === reviewItemKey(item));
      return (
        <>
          {displayed.availableActions.includes("activate") ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                dispatchWithReturn(
                  { type: "story.activate", story: displayed },
                  item,
                  issueIndex,
                )
              }
            >
              {strings.activateProject}
            </button>
          ) : null}
          {displayed.availableActions.includes("archive") ? (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => void projectActions.archive(displayed)}
            >
              {strings.reviewArchive}
            </button>
          ) : null}
        </>
      );
    }
    return (
      <>
        {displayed.availableActions.includes("activate") ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => dispatchWithReturn(
              { type: "story.activate", story: displayed },
              item,
              visibleItems.findIndex(candidate => reviewItemKey(candidate) === reviewItemKey(item)),
            )}
          >
            {strings.reviewStart}
          </button>
        ) : null}
        {displayed.availableActions.includes("return_to_backlog") ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void projectActions.runAction(displayed, "return_to_backlog")}
          >
            {strings.reviewBacklog}
          </button>
        ) : null}
        {displayed.availableActions.includes("complete") ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              if (displayed.acceptanceCriteria.some((criterion) => !criterion.checked)) {
                navigate(`/projects/${displayed.id}?focus=completion`, {
                  state: {
                    reviewReturn: {
                      issueKey: reviewItemKey(item),
                      issueIndex: visibleItems.findIndex(candidate => reviewItemKey(candidate) === reviewItemKey(item)),
                    },
                  },
                });
                return;
              }
              void projectActions.runAction(displayed, "complete");
            }}
          >
            {strings.completeStory}
          </button>
        ) : null}
        {displayed.availableActions.includes("archive") ? (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => void projectActions.archive(displayed)}
          >
            {strings.reviewArchive}
          </button>
        ) : null}
        {item.category === "reconsider" ? (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => void projectActions.acknowledgeReview(displayed)}
          >
            {strings.reviewKeep}
          </button>
        ) : null}
      </>
    );
  };

  const taskDecisionButtons = (item: ReviewItem) => {
    const task = taskById.get(item.entityId);
    if (!task) return null;
    const displayed: Task = task;
    return (
      <>
        {displayed.status !== "actionable" ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={!commandEligibility?.active}
            onClick={() => void taskActions.setStatus(displayed, "actionable")}
          >
            {strings.classifyAsAction}
          </button>
        ) : null}
        {displayed.status !== "someday" ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={!commandEligibility?.active}
            onClick={() => void taskActions.setStatus(displayed, "someday")}
          >
            {strings.reviewSomeday}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={!commandEligibility?.active}
          onClick={() => taskActions.requestCancel(displayed)}
        >
          {strings.reviewCancel}
        </button>
        {item.category === "reconsider" ? (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => void taskActions.acknowledgeReview(displayed)}
          >
            {strings.reviewKeep}
          </button>
        ) : null}
      </>
    );
  };

  const loading = itemsLoading || projectsLoading || tasksLoading;
  const error = itemsError ?? projectsError ?? tasksError;
  const refreshError = itemsRefreshError ?? projectsRefreshError ?? tasksRefreshError;
  return (
    <div>
      <PageHeader title={strings.reviewTitle} />
      {loading ? <LoadingState /> : null}
      {error ? (
        <ErrorState
          message={error}
          onRetry={() => {
            reloadItems();
            reloadProjects();
            reloadTasks();
          }}
        />
      ) : null}
      {refreshError ? (
        <ErrorState
          message={refreshError}
          onRetry={() => {
            if (itemsRefreshError) reloadItems();
            if (projectsRefreshError) reloadProjects();
            if (tasksRefreshError) reloadTasks();
          }}
        />
      ) : null}
      {items ? (
        <section
          className="section"
          aria-labelledby="review-queue-heading"
          {...(readUnavailable ? { inert: "" } : {})}
        >
          <h2 id="review-queue-heading" className="section-title">
            {strings.reviewPrimaryQueue}
          </h2>
          {visibleItems.length === 0 ? <EmptyState message={strings.reviewEmpty} /> : null}
          {groups.map((group) => (
            <section className="review-group" key={group.category}>
              <h3>{categoryLabel(group.category)}</h3>
              <div className="review-list">
                {group.items.map((item) => {
                  const actions = item.entityType === "task" ? taskActions : projectActions;
                  const pending = actions.isPending(item.entityId);
                  const mutationError = actions.errors[item.entityId];
                  const issueIndex = visibleItems.findIndex(candidate => reviewItemKey(candidate) === reviewItemKey(item));
                  const equivalentInspection =
                    item.suggestedAction.code === (item.entityType === "task" ? "review_task" : "review_project") &&
                    (item.suggestedAction.targetEntityType ?? item.entityType) === item.entityType &&
                    (item.suggestedAction.targetEntityId ?? item.entityId) === item.entityId &&
                    (item.entityType !== "project" || (item.projectId ?? item.entityId) === item.entityId);
                  return (
                  <ReviewCard
                    key={reviewItemKey(item)}
                    cardRef={(element) => {
                      if (element) itemRefs.current.set(reviewItemKey(item), element);
                      else itemRefs.current.delete(reviewItemKey(item));
                    }}
                  >
                    <div className="review-item-heading">
                      <strong>{item.entityTitle}</strong>
                      {item.projectTitle && item.entityType === "task" ? (
                        <span className="text-muted"> · {item.projectTitle}</span>
                      ) : null}
                    </div>
                    <p>{reasonText(item.reason)}</p>
                    <fieldset className="review-item-actions" disabled={pending || readUnavailable} aria-busy={pending}
                      style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                      {!equivalentInspection ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => repair(item, issueIndex)}
                        >
                          {actionLabel(item)}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => openDetails(item, issueIndex)}
                      >
                        {strings.reviewOpenDetails}
                      </button>
                      {item.entityType === "project"
                        ? projectDecisionButtons(item)
                        : taskDecisionButtons(item)}
                    </fieldset>
                    {mutationError ? <div role="alert" className="capture-error">
                      {mutationError}
                      <button type="button" className="btn btn-sm btn-ghost"
                        onClick={() => actions.clearError(item.entityId)}>{strings.close}</button>
                    </div> : null}
                  </ReviewCard>
                  );
                })}
              </div>
            </section>
          ))}
        </section>
      ) : null}
      <details
        className="section review-planning-tools"
        open={planningOpen}
        onToggle={(event) => setPlanningOpen(event.currentTarget.open)}
      >
        <summary className="section-title disclosure-summary">
          {strings.reviewPlanningTools}
        </summary>
        {planningOpen ? (
          <>
            <p className="text-muted">{strings.reviewPlanningToolsHint}</p>
            <RefinementTools />
          </>
        ) : null}
      </details>
      {!readUnavailable && taskActions.pendingTask && taskActions.pendingAction &&
      taskActions.pendingDecisionOwner === null &&
      taskActions.pendingCommandEligibilityId === (commandEligibility?.id ?? null) ? (
        <ChildPolicyPrompt
          taskTitle={taskActions.pendingTask.title}
          action={taskActions.pendingAction}
          busy={taskActions.pendingIds.has(taskActions.pendingTask.id)}
          {...(taskActions.errors[taskActions.pendingTask.id] ? { error: taskActions.errors[taskActions.pendingTask.id] } : {})}
          onChoose={taskActions.resolvePolicy}
          onClose={taskActions.cancelPrompt}
        />
      ) : null}
    </div>
  );
}
