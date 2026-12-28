import { ProjectTaskEntrySheet } from "../components/ProjectTaskEntrySheet";
import { NotesAppend } from "../components/NotesAppend";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  useParams,
  Link,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { api } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { useStrings } from "../lib/strings";
import { LoadingState, ErrorState } from "../components/AsyncStates";
import { TaskOutline } from "../components/TaskOutline";
import { ProjectStoryRow } from "../components/ProjectStoryRow";
import { QuickAdd } from "../components/QuickAdd";
import { countTasks, flattenTasks } from "../lib/taskHelpers";
import { useIdentity } from "../lib/identity";
import { formatDate, formatDateTime } from "../lib/format";
import { formatRevisitAt } from "../lib/relativeDate";
import { useHouseholdTimezone } from "../lib/householdTimezone";
import { ProjectStuckNotice } from "../components/ProjectStuckNotice";
import { ExternalRefBadge } from "../components/ExternalRefBadge";
import { DetailNotesPreview } from "../components/DetailNotesPreview";
import { NativeShareButton } from "../components/NativeShareButton";
import { CalendarExportButton } from "../components/CalendarExportButton";
import { serializeProjectForShare } from "../lib/shareText";
import { buildProjectShareUrl } from "../lib/shareUrls";
import { WorkItemDetailDisclosure } from "../components/WorkItemDetailSection";
import { MemberLabel } from "../components/MemberAvatar";
import { IconActionButton } from "../components/IconActionButton";
import { ProjectStatusBadge } from "../components/StatusBadge";
import { DetailActionMenu } from "../components/DetailActionMenu";
import { DetailPropertyPill } from "../components/DetailPropertyPill";
import { WorkItemBreadcrumbs } from "../components/WorkItemBreadcrumbs";
import { useWorkItemCommands } from "../lib/useWorkItemCommands";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { useTaskDetail } from "../lib/taskDetailContext";
import { useProjectWorkflow } from "../lib/projectWorkflowContext";
import { RecentActivity } from "../components/RecentActivity";
import { useLocale } from "../lib/locale";
import { recordRecentlyViewed } from "../lib/recentlyViewed";
import { useProjectActions } from "../lib/useProjectActions";
import { projectWorkflowLabel } from "../lib/projectWorkflow";
import { storyWorkflowCommand } from "../lib/commands";
import { MarkdownEditor, type MarkdownEditorHandle } from "../components/MarkdownEditor";
import { AcceptanceCriteriaChecklist } from "../components/AcceptanceCriteriaChecklist";
import { appendTextBlock } from "../lib/shareTarget";
import {
  containsPaperlessReference,
  extractPaperlessReferences,
} from "../lib/paperlessAttachments";
import { MarkdownAttachmentSheet } from "../components/MarkdownAttachmentSheet";
import { WorkItemInlineError } from "../components/WorkItemInlineError";
import { PaperlessAttachmentStrip } from "../components/PaperlessAttachmentStrip";
import {
  isReadAccessError,
  isStaleWriteConflict,
  localizedErrorMessage,
} from "../lib/errorMessage";
import { InteractionScopeProvider, useInteractionScope } from "../lib/interactionScope";
import { WorkItemKeyboardNavMount } from "../components/WorkItemKeyboardNavMount";
import { ProjectDeleteChoiceSheet } from "../components/ProjectDeleteChoiceSheet";
import { projectMaterialItems } from "../lib/projectMaterials";
import { ProjectAiPromptSheet } from "../components/ProjectAiPromptSheet";
import { ViewCompletionNotice } from "../components/ViewCompletionNotice";

function ProjectAiPromptButton({
  projectTitle,
  materials,
}: {
  projectTitle: string;
  materials: ReturnType<typeof projectMaterialItems>;
}) {
  const strings = useStrings();
  const [aiPromptOpen, setAiPromptOpen] = useState(false);

  return (
    <>
      <IconActionButton
        kind="sparkles"
        label={strings.projectAiPromptCreate}
        onClick={() => setAiPromptOpen(true)}
      />
      {aiPromptOpen ? (
        <ProjectAiPromptSheet
          projectTitle={projectTitle}
          materials={materials}
          onClose={() => setAiPromptOpen(false)}
        />
      ) : null}
    </>
  );
}

function AddMaterialButton() {
  const strings = useStrings();
  const { captureOpen } = useInteractionScope();

  return (
    <IconActionButton
      kind="add"
      label={strings.addMaterial}
      disabled={!captureOpen}
      onClick={() => captureOpen?.("material")}
    />
  );
}

export function ProjectDetailPage() {
  const strings = useStrings();
  const { locale } = useLocale();
  const { timezone: householdTimezone } = useHouseholdTimezone();
  const location = useLocation();
  const navigate = useNavigate();
  const params = useParams<{ id: string }>();
  const projectId = Number(params.id);
  const [searchParams, setSearchParams] = useSearchParams();
  const focus = searchParams.get("focus");
  const { members, currentMemberId } = useIdentity();
  const accessResource = useMemo(
    () => ({ type: "view" as const, key: `project:${currentMemberId}:${projectId}` }),
    [currentMemberId, projectId],
  );
  const [titleDraft, setTitleDraft] = useState("");
  const [notesDraft, setNotesDraft] = useState("");
  const [titleEditing, setTitleEditing] = useState(false);
  const [notesEditing, setNotesEditing] = useState(false);
  const [savingContent, setSavingContent] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [lifecycleOpen, setLifecycleOpen] = useState(false);
  const statusActionsId = useId();
  const [deleting, setDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const contentBaselineRef = useRef<{
    id: number;
    title: string;
    notes: string;
  } | null>(null);
  const notesRef = useRef<MarkdownEditorHandle>(null);
  const [attachmentOpen, setAttachmentOpen] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [pendingPlanning, setPendingPlanning] = useState<{
    projectId: number;
    taskId: number;
    pathname: string;
  } | null>(null);
  const storyFocusDispatchedRef = useRef<string | null>(null);
  const storyFocusSheetOpenedRef = useRef(false);
  const dispatch = useWorkItemCommands();
  const taskWorkflow = useTaskWorkflow();
  const { openTaskId } = useTaskDetail();
  const projectWorkflow = useProjectWorkflow();
  const projectWorkflowOpen = projectWorkflow.current?.projectId === projectId;
  const closeProjectWorkflowRef = useRef(projectWorkflow.close);
  closeProjectWorkflowRef.current = projectWorkflow.close;
  // `?focus=planning` is a deep link into the canonical `task.plan` workflow
  // for the project's first unplanned task; this page only decides *which*
  // task and cleans up after itself, it never implements planning.
  const planningWorkflow = taskWorkflow.current;
  const planningWorkflowTaskId =
    planningWorkflow?.kind === "plan" ? planningWorkflow.taskId : null;
  const {
    data: loadedProject,
    loading: projectLoading,
    error: projectError,
    refreshError: projectRefreshError,
    reload: reloadProject,
  } = useAsync(() => api.getProject(projectId), [projectId, currentMemberId], accessResource);
  // Recency is a soft ranking boost for search/pickers, not domain state —
  // record it once per genuine open, not on every re-render/reload.
  useEffect(() => {
    if (Number.isFinite(projectId)) recordRecentlyViewed("project", projectId);
  }, [projectId]);
  const projectActions = useProjectActions();
  const project = loadedProject;
  const currentProjectRef = useRef(project);
  currentProjectRef.current = project;
  const contentOpeningRef = useRef(0);
  useEffect(() => {
    contentOpeningRef.current += 1;
    setSavingContent(false);
    setContentError(null);
    setAttachmentOpen(false);
    setAttachmentError(null);
    return () => { contentOpeningRef.current += 1; };
  }, [projectId]);
  const attachments = project ? extractPaperlessReferences(project.notes) : [];
  const projectMaterials = project ? projectMaterialItems(project.tasks) : [];

  const owner = project
    ? members.find((m) => m.id === project.ownerMemberId)
    : undefined;
  const taskCounts = project ? countTasks(project.tasks) : { open: 0, done: 0 };
  const criteriaTotal = project?.acceptanceCriteria.length ?? 0;
  const criteriaDone =
    project?.acceptanceCriteria.filter((c) => c.checked).length ?? 0;
  const criteriaPct =
    criteriaTotal > 0 ? Math.round((criteriaDone / criteriaTotal) * 100) : 0;
  const dueDate = project ? formatDate(project.dueDate, locale) : null;
  const showProjectRevisit =
    project?.status === "backlog" && !project.archivedAt;
  const revisitDate = project && showProjectRevisit && project.revisitAt
    ? formatRevisitAt(project.revisitAt, locale, householdTimezone)
    : null;

  const reviewReturn = (
    location.state as {
      reviewReturn?: { issueKey: string; issueIndex: number };
    } | null
  )?.reviewReturn;

  // Authored text is the only thing this page edits itself; every scalar
  // property is a semantic command (see docs/architecture-rules.md).
  useEffect(() => {
    if (!project) {
      contentBaselineRef.current = null;
      setTitleDraft("");
      setNotesDraft("");
      setTitleEditing(false);
      setNotesEditing(false);
      setAttachmentOpen(false);
      setConfirmingDelete(false);
      return;
    }
    const baseline = contentBaselineRef.current;
    if (baseline?.id !== project.id) {
      contentBaselineRef.current = {
        id: project.id,
        title: project.title,
        notes: project.notes,
      };
      setTitleDraft(project.title);
      setNotesDraft(project.notes);
      setTitleEditing(false);
      setNotesEditing(false);
      return;
    }
    contentBaselineRef.current = {
      id: project.id,
      title: project.title,
      notes: project.notes,
    };
    if (!titleEditing) setTitleDraft(project.title);
    if (!notesEditing) setNotesDraft(project.notes);
  }, [project, titleEditing, notesEditing]);

  const titleDirty = titleDraft !== (contentBaselineRef.current?.title ?? "");
  const notesEditingForProject =
    !!project && notesEditing && contentBaselineRef.current?.id === project.id;
  const notesDirty = project !== null && notesDraft !== project.notes;
  const projectMutationPending =
    savingContent || deleting || (project ? projectActions.isPending(project.id) : false);

  const saveContentField = async (field: "title" | "notes", checklistValue?: string) => {
    if (!project || savingContent) return false;
    if (checklistValue !== undefined && notesEditingForProject) return false;
    const value = field === "title" ? titleDraft.trim() : checklistValue ?? notesDraft;
    if (field === "title" && !value) return false;
    const opening = contentOpeningRef.current;
    setSavingContent(true);
    setContentError(null);
    try {
      const confirmed = await projectActions.update(
        project,
        { [field]: value },
        true,
      );
      if (!confirmed || opening !== contentOpeningRef.current) return false;
      return true;
    } catch (cause) {
      if (opening !== contentOpeningRef.current) return false;
      if (isReadAccessError(cause)) {
        setTitleDraft(currentProjectRef.current?.title ?? "");
        setNotesDraft(currentProjectRef.current?.notes ?? "");
        setTitleEditing(false);
        setNotesEditing(false);
      }
      if (isStaleWriteConflict(cause)) reloadProject();
      setContentError(localizedErrorMessage(cause, strings));
      return false;
    } finally {
      if (opening === contentOpeningRef.current) setSavingContent(false);
    }
  };

  const removeProject = async (deleteTasks: boolean) => {
    if (!project) return;
    setDeleting(true);
    setContentError(null);
    try {
      await api.deleteProject(project.id, { deleteTasks });
      setConfirmingDelete(false);
      navigate(reviewReturn ? "/more/review" : "/projects", {
        ...(reviewReturn ? { state: { reviewReturn } } : {}),
      });
    } catch (cause) {
      setContentError(localizedErrorMessage(cause, strings));
      setDeleting(false);
    }
  };

  const clearRouteFocus = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete("focus");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const planningFocusActive = focus === "planning";

  useEffect(() => {
    if (
      !planningFocusActive ||
      !project ||
      project.id !== projectId ||
      pendingPlanning !== null ||
      planningWorkflowTaskId !== null ||
      // A deep link must never displace a focused surface the user opened.
      openTaskId !== null
    ) {
      return;
    }
    const taskToPlan = flattenTasks(project.tasks).find(
      (task) =>
        task.kind === "action" &&
        task.status !== "done" &&
        task.status !== "cancelled" &&
        !task.dueDate &&
        !task.scheduledDate,
    );
    if (!taskToPlan) return;
    setPendingPlanning({
      projectId,
      taskId: taskToPlan.id,
      pathname: location.pathname,
    });
    clearRouteFocus();
  }, [
    clearRouteFocus,
    location.pathname,
    planningFocusActive,
    pendingPlanning,
    project,
    projectId,
    planningWorkflowTaskId,
    openTaskId,
  ]);

  useEffect(() => {
    if (
      pendingPlanning === null ||
      pendingPlanning.projectId !== projectId ||
      pendingPlanning.pathname !== location.pathname ||
      planningFocusActive ||
      planningWorkflowTaskId !== null
    ) {
      if (pendingPlanning !== null && pendingPlanning.projectId !== projectId) {
        setPendingPlanning(null);
      }
      return;
    }
    const { taskId } = pendingPlanning;
    const timer = window.setTimeout(() => {
      dispatch({ type: "task.plan", taskId, target: "scheduled" });
      setPendingPlanning(null);
    });
    return () => window.clearTimeout(timer);
  }, [
    dispatch,
    location.pathname,
    pendingPlanning,
    planningFocusActive,
    projectId,
    planningWorkflowTaskId,
  ]);

  // Review repair links for the story itself are the same three intents the
  // rail and keyboard dispatch; the route only picks one and then cleans up
  // its query once the workflow it opened is gone.
  const storyFocusCommand =
    focus === "driver"
      ? ("story.assignDriver" as const)
      : focus === "outcome"
        ? ("story.editOutcome" as const)
        : focus === "completion"
          ? ("story.complete" as const)
          : null;

  useEffect(() => {
    if (
      storyFocusCommand === null ||
      !project ||
      project.id !== projectId ||
      storyFocusDispatchedRef.current === `${projectId}:${storyFocusCommand}`
    ) {
      return;
    }
    storyFocusDispatchedRef.current = `${projectId}:${storyFocusCommand}`;
    dispatch({ type: storyFocusCommand, story: project });
  }, [storyFocusCommand, project, projectId, dispatch]);

  useEffect(() => {
    if (
      storyFocusCommand === null ||
      storyFocusDispatchedRef.current !== `${projectId}:${storyFocusCommand}`
    ) {
      return;
    }
    if (projectWorkflowOpen) {
      storyFocusSheetOpenedRef.current = true;
      return;
    }
    // `story.complete` may commit without a sheet, so only treat a closed
    // workflow as "done" once it either opened or had nothing to open.
    storyFocusDispatchedRef.current = null;
    storyFocusSheetOpenedRef.current = false;
    clearRouteFocus();
  }, [storyFocusCommand, projectId, projectWorkflowOpen, clearRouteFocus]);

  useEffect(() => {
    if (storyFocusCommand === null) return;
    return () => {
      if (storyFocusSheetOpenedRef.current) closeProjectWorkflowRef.current();
      storyFocusDispatchedRef.current = null;
      storyFocusSheetOpenedRef.current = false;
    };
  }, [storyFocusCommand, projectId]);

  return (
    <ViewCompletionNotice
      accessResource={accessResource}
      enabled={project !== null}
      readUnavailable={projectError !== null || projectRefreshError !== null}
    >
    <InteractionScopeProvider
      captureTarget={{ kind: "story", storyId: projectId }}
    >
      <WorkItemKeyboardNavMount />
      <div>
        <Link
          to={reviewReturn ? "/more/review" : "/projects"}
          state={reviewReturn ? { reviewReturn } : undefined}
          className="link-plain"
        >
          ← {reviewReturn ? strings.reviewTitle : strings.projects}
        </Link>
        {project?.ancestors?.length ? <WorkItemBreadcrumbs ancestors={project.ancestors} /> : null}
        {projectLoading ? <LoadingState /> : null}
        {projectError ? (
          <ErrorState message={projectError} onRetry={reloadProject} />
        ) : null}
        {project ? (
          <>
            {(location.state as { createdProjectId?: number } | null)?.createdProjectId === project.id ? <p role="status">{strings.projectCreated}</p> : null}
            <div className="page-header project-page-header">
              <div className="row-between project-page-title-row">
                {titleEditing ? (
                  <div className="field project-title-field">
                    <label className="sr-only" htmlFor="project-title">
                      {strings.projectTitle}
                    </label>
                    <input
                      id="project-title"
                      value={titleDraft}
                      autoFocus
                      onChange={(event) => setTitleDraft(event.target.value)}
                    />
                    <div className="row">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={projectMutationPending}
                        onClick={() => {
                          setTitleDraft(project.title);
                          setTitleEditing(false);
                        }}
                      >
                        {strings.cancel}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={
                          !titleDirty || !titleDraft.trim() || projectMutationPending
                        }
                        onClick={() =>
                          void saveContentField("title").then((saved) => {
                            if (saved) setTitleEditing(false);
                          })
                        }
                      >
                        {strings.save}
                      </button>
                    </div>
                  </div>
                ) : (
                  <h1>{project.title}</h1>
                )}
                <div className="row project-page-actions">
                  <IconActionButton
                    kind="edit"
                    label={strings.edit}
                    disabled={projectMutationPending || titleEditing}
                    onClick={() => setTitleEditing(true)}
                  />
                  <IconActionButton
                    kind="sparkles"
                    label={strings.workRefinement}
                    disabled={projectMutationPending || projectWorkflowOpen}
                    onClick={() => dispatch({ type: "story.refine", story: project })}
                  />
                  <DetailActionMenu label={strings.detailActions} resetKey={project.id} disabled={projectMutationPending}
                    items={[
                      { key: "discussion", icon: "followUp", label: project.discussionRequested ? strings.removeDiscussion : strings.addDiscussion,
                        onClick: () => { void dispatch({ type: "story.setDiscussion", story: project, requested: !project.discussionRequested })?.catch(() => {}); } },
                      { key: "attachment", icon: "attachment", label: strings.attach, onClick: () => { setAttachmentError(null); setAttachmentOpen(true); } },
                      { key: "move", icon: "openProject", label: strings.structureMove,
                        onClick: () => dispatch({ type: "story.move", story: project }) },
                      { key: "convert-to-task", icon: "actionable", label: strings.convertProjectToTask,
                        onClick: () => dispatch({ type: "story.convertToTask", story: project }) },
                      { key: "delete", icon: "discard", label: strings.deleteProject, danger: true,
                        onClick: () => setConfirmingDelete(true) },
                    ]}>
                  <NativeShareButton showLabel
                    title={project.title}
                    text={serializeProjectForShare(project, locale)}
                    url={buildProjectShareUrl(project.id)}
                    showStatus
                        />
                  <CalendarExportButton showLabel
                    item={{
                      kind: "project",
                      id: project.id,
                      title: project.title,
                      notes: project.notes,
                      dueDate: project.dueDate,
                    }}
                    showStatus
                        />

                  </DetailActionMenu>
                </div>
              </div>
              <div
                className="project-detail-overview"
                aria-label={strings.projectOverview}
              >
                <div className="project-detail-overview-row">
                  <span className="sr-only">{strings.projectStatus}: </span>
                  <ProjectStatusBadge status={project.status} />
                  {project.availableActions.length > 0 ? <button type="button"
                    className="detail-menu-trigger" disabled={projectMutationPending}
                    aria-expanded={lifecycleOpen} aria-controls={statusActionsId}
                    aria-busy={projectMutationPending || undefined}
                    onClick={() => setLifecycleOpen((current) => !current)}>
                    {strings.changeProjectStatus}
                  </button> : null}
                  <span className="project-detail-task-progress">
                    {strings.taskProgress}: {taskCounts.open}{" "}
                    {strings.openTasks.toLowerCase()} · {taskCounts.done}{" "}
                    {strings.doneTasks.toLowerCase()}
                  </span>
                  {project.status !== "completed" &&
                  project.status !== "archived" &&
                  !project.archivedAt ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={projectMutationPending}
                      onClick={() =>
                        dispatch({ type: "story.planWork", story: project })
                      }
                    >
                      {strings.projectTasksTitle}
                    </button>
                  ) : null}
                </div>
                {lifecycleOpen ? (
                  <div
                    id={statusActionsId}
                    className="story-row-lifecycle"
                    role="group"
                    aria-label={strings.status}
                  >
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled
                      aria-current="true"
                    >
                      {strings.projectStatusLabels[project.status]}
                    </button>
                    {project.availableActions.map((action) => (
                      <button
                        key={action}
                        type="button"
                        className="btn btn-sm"
                        disabled={projectMutationPending}
                        data-workflow-action={action}
                        onClick={() => {
                          setLifecycleOpen(false);
                          dispatch(storyWorkflowCommand(project, action));
                        }}
                      >
                        {action === "complete" ? strings.completeProjectAction : projectWorkflowLabel(action, strings, project.status)}
                      </button>
                    ))}
                  </div>
                ) : null}
                {projectMutationPending ? <p role="status" className="detail-status-feedback">{strings.saving}</p> : null}
                {!contentError && projectActions.errors[project.id] ? <WorkItemInlineError message={projectActions.errors[project.id]!} /> : null}
                {projectRefreshError ? <ErrorState message={`${strings.detailRefreshError} ${projectRefreshError}`} onRetry={reloadProject} /> : null}
                <div className="detail-summary">
                  <div className="detail-summary-group detail-meta-row" aria-label={strings.detailResponsibility}>
                  <h2 className="detail-property-heading">{strings.detailResponsibility}</h2>
                  {owner ? (
                    <DetailPropertyPill
                      label={strings.projectOwner}
                      disabled={projectMutationPending}
                      onClick={() => dispatch({ type: "story.assignDriver", story: project })}
                    >
                      <MemberLabel member={owner} size="xs" />
                    </DetailPropertyPill>
                  ) : (
                    <DetailPropertyPill
                      label={strings.projectOwner}
                      variant="unset"
                      disabled={projectMutationPending}
                      onClick={() => dispatch({ type: "story.assignDriver", story: project })}
                    >
                      {strings.addDriver}
                    </DetailPropertyPill>
                  )}
                  {project.parentId === null ? (
                    <DetailPropertyPill
                      label={strings.detailScope}
                      disabled={projectMutationPending}
                      onClick={async () => {
                        setContentError(null);
                        try {
                          await projectActions.update(
                            project,
                            {
                              scope: project.scope === "work" ? "household" : "work",
                              expectedRevision: project.revision,
                            },
                            true,
                          );
                        } catch (cause) {
                          if (isStaleWriteConflict(cause)) reloadProject();
                          setContentError(localizedErrorMessage(cause, strings));
                        }
                      }}
                    >
                      <span>
                        {project.scope === "work" ? strings.scopeWork : strings.scopeHousehold}
                      </span>
                    </DetailPropertyPill>
                  ) : null}

                  </div>
                  <div className="detail-summary-group detail-meta-row" aria-label={strings.planning}>
                    <h2 className="detail-property-heading">{strings.planning}</h2>
                    <DetailPropertyPill label={dueDate ? strings.due : undefined} variant={dueDate ? "set" : "unset"} disabled={projectMutationPending}
                      onClick={() => dispatch({ type: "story.deadline", story: project })}>{dueDate || strings.addDeadline}</DetailPropertyPill>
                    {showProjectRevisit ? <DetailPropertyPill label={revisitDate ? strings.projectReviewOn : undefined}
                      variant={revisitDate ? "set" : "unset"} disabled={projectMutationPending}
                      onClick={() => dispatch({ type: "story.defer", story: project })}>{revisitDate || strings.projectAddReviewOn}</DetailPropertyPill> : null}
                  </div>
                  <div className="detail-summary-group detail-shortcuts detail-meta-row">
                    <h2 className="detail-property-heading">{strings.detailOrganization}</h2>
                    <DetailPropertyPill ariaLabel={project.tags.length ? `${strings.tags}: ${project.tags.map((tag) => tag.name).join(", ")}` : undefined} variant={project.tags.length ? "set" : "unset"} disabled={projectMutationPending}
                      onClick={() => dispatch({ type: "story.tags", story: project })}>
                      {project.tags.length ? <>{strings.tags}: {project.tags.map((tag) => <span key={tag.id}>{tag.name}</span>)}</> : strings.addTags}
                    </DetailPropertyPill>
                    <DetailPropertyPill ariaLabel={project.contexts.length ? `${strings.physicalContexts}: ${project.contexts.map((context) => context.name).join(", ")}` : undefined} variant={project.contexts.length ? "set" : "unset"} disabled={projectMutationPending}
                      onClick={() => dispatch({ type: "story.contexts", story: project })}>
                      {project.contexts.length ? <>{strings.physicalContexts}: {project.contexts.map((context) => <span key={context.id}>{context.name}</span>)}</> : strings.addContexts}
                    </DetailPropertyPill>

                  </div>
                </div>
              </div>
            </div>
            <PaperlessAttachmentStrip attachments={attachments} />
            {attachmentError ? (
              <WorkItemInlineError message={attachmentError} />
            ) : null}
            {project.stuckReason ? (
              <ProjectStuckNotice reason={project.stuckReason} />
            ) : null}
            {contentError ? (
              <WorkItemInlineError
                message={contentError}
              />
            ) : null}
            <ExternalRefBadge refs={project.externalRefs ?? []} />
            <section className={`section project-notes-section${!project.notes && !notesEditingForProject ? " detail-empty-content" : ""}`}>
              <div className="row-between">
                <h2 className="section-title" id="project-notes-label">
                  {strings.notes}
                </h2>
                {!notesEditingForProject ? (
                  <IconActionButton
                    kind="edit"
                    label={strings.edit}
                    disabled={projectMutationPending}
                    onClick={() => {
                      contentBaselineRef.current = {
                        id: project.id,
                        title: project.title,
                        notes: project.notes,
                      };
                      setNotesDraft(project.notes);
                      setNotesEditing(true);
                    }}
                  />
                ) : null}
              </div>
              <NotesAppend key={project.id} disabled={notesEditingForProject || projectMutationPending} onAppend={async content => {
                const updated = await projectActions.appendNotes(project, content);
                return updated;
              }} />
            {notesEditingForProject ? (
                <>
                  <MarkdownEditor
                    disabled={projectMutationPending}
                    id="project-notes"
                    aria-label={strings.notes}
                    ref={notesRef}
                    value={notesDraft}
                    onChange={setNotesDraft}
                    toolbarLabel={strings.markdownToolbar}
                    rows={6}
                  />
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={projectMutationPending}
                      onClick={() => {
                        setNotesDraft(project.notes);
                        setNotesEditing(false);
                      }}
                    >
                      {strings.cancel}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={!notesDirty || projectMutationPending}
                      onClick={() =>
                        void saveContentField("notes").then((saved) => {
                          if (saved) setNotesEditing(false);
                        })
                      }
                    >
                      {strings.saveNotes}
                    </button>
                  </div>
                </>
              ) : project.notes.trim() ? (
                <DetailNotesPreview key={project.id} value={project.notes}
                  checklistDisabled={projectMutationPending || !!projectRefreshError || notesEditingForProject}
                  onChecklistToggle={value => { void saveContentField("notes", value); }} />
              ) : (
                <p className="text-muted">{strings.noNotes}</p>
              )}

</section>
            <WorkItemDetailDisclosure title={strings.outcomeSectionTitle}
              headingLevel={2}
              summary={criteriaTotal > 0 ? strings.outcomeSectionCount(criteriaDone, criteriaTotal) : undefined}
              defaultOpen resetKey={project.id} className="project-outcome-section"
              actions={<IconActionButton
                  kind="edit"
                  label={strings.structureEditOutcome}
                  disabled={projectMutationPending}
                  onClick={() => dispatch({ type: "story.editOutcome", story: project })}
                />}>
              {criteriaTotal > 0 ? (
                <span className="criteria-progress" aria-hidden="true">
                  <span style={{ width: `${criteriaPct}%` }} />
                </span>
              ) : null}
              <AcceptanceCriteriaChecklist
                ownerType="project"
                workItemId={project.id}
                criteria={project.acceptanceCriteria}
              />
            </WorkItemDetailDisclosure>
            <WorkItemDetailDisclosure
              title={strings.taskSummary}
              headingLevel={2}
              actions={
                <>
                  <ProjectAiPromptButton
                    key={project.id}
                    projectTitle={project.title}
                    materials={projectMaterials}
                  />
                  <AddMaterialButton />
                </>
              }
              defaultOpen resetKey={project.id} className="project-content-tasks">
              {!project.tasks.length && !project.childStories?.length ? <p className="text-muted">{strings.projectEmptyStepsHint}</p> : null}
              {project.childStories?.length ? (
                <ul className="project-story-list">
                  {project.childStories.map((story) => (
                    <ProjectStoryRow key={story.id} story={story} />
                  ))}
                </ul>
              ) : null}
              {project.tasks.length > 0 ? <div {...(projectRefreshError ? { inert: "" } : {})}><TaskOutline
                key={project.id}
                tasks={project.tasks}
                emptyMessage={strings.noTasks}
                organizable
                showSwipeHint={false}
                nextActionInfo={{
                  canonicalId: project.nextAction?.id ?? null,
                  additionalSelectedIds: new Set(
                    (project.additionalNextActions ?? []).map((t) => t.id),
                  ),
                }}
              /></div> : null}
            </WorkItemDetailDisclosure>
            <RecentActivity
              key={`project-activity-${project.id}`}
              filters={{ projectId: project.id }}
              idPrefix={`project-${project.id}-activity`}
            >
              <p className="text-muted task-detail-metadata">{strings.created}: {formatDateTime(project.createdAt, locale)} · {strings.updated}: {formatDateTime(project.updatedAt, locale)}</p>
            </RecentActivity>

          </>
        ) : null}
        {confirmingDelete && project ? (
          <ProjectDeleteChoiceSheet
            projectTitle={project.title}
            busy={deleting}
            onChoose={(deleteTasks) => void removeProject(deleteTasks)}
            onClose={() => setConfirmingDelete(false)}
          />
        ) : null}
        <QuickAdd />
        {focus === "next-action" && project ? <ProjectTaskEntrySheet key={project.id} project={project} onClose={clearRouteFocus} /> : null}
        {attachmentOpen && project ? (
          <MarkdownAttachmentSheet
            key={project.id}
            onClose={() => setAttachmentOpen(false)}
            onInsert={async (markdown) => {
              const opening = contentOpeningRef.current;
              if (notesEditing) {
                notesRef.current?.insertMarkdown(markdown);
                return;
              }
              if (containsPaperlessReference(project.notes, markdown)) return;
              const nextNotes = appendTextBlock(project.notes, markdown);
              setAttachmentError(null);
              try {
                await projectActions.update(
                  project,
                  { notes: nextNotes },
                  true,
                );
              } catch (cause) {
                if (opening !== contentOpeningRef.current) throw cause;
                if (isReadAccessError(cause)) setAttachmentOpen(false);
                if (isStaleWriteConflict(cause)) reloadProject();
                setAttachmentError(localizedErrorMessage(cause, strings));
                throw cause;
              }
            }}
          />
        ) : null}
      </div>
    </InteractionScopeProvider>
    </ViewCompletionNotice>
  );
}
