import { localizedErrorMessage } from "../lib/errorMessage";
import type { Tag, Task } from "@machbar/shared";
import type { ProjectWithActions, CreationIntent } from "../lib/api";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { useRefresh } from "../lib/refresh";
import { useStrings } from "../lib/strings";
import { useIdentity } from "../lib/identity";
import { useProjectActions } from "../lib/useProjectActions";
import {
  classifyProjectListItem,
  countScopeHiddenMatches,
  filterAndSortProjects,
  foldForSearch,
  type ProjectVisibilityScope,
} from "../lib/projectListFilter";
import {
  groupItemsByTagKind,
  type GroupableTagKind,
} from "../lib/tagGrouping";
import { LoadingState, ErrorState, EmptyState } from "../components/AsyncStates";
import { ProjectStoryRow } from "../components/ProjectStoryRow";
import { TaskOutline } from "../components/TaskOutline";
import { BottomSheet } from "../components/BottomSheet";
import { TagGroupingOptions } from "../components/TagGroupingControl";
import { ListOptionDisclosureTrigger } from "../components/ListOptionDisclosure";
import { CollapsibleGroup } from "../components/CollapsibleGroup";
import { PageHeader } from "../components/PageHeader";
import { useLocale } from "../lib/locale";
import { IconActionGlyph } from "../components/IconActionButton";
import { InteractionScopeProvider } from "../lib/interactionScope";
import { nextAgendaScope, readTodayScope, writeTodayScope } from "../lib/todayScope";
import { useHomeAssistantStatus } from "../lib/useHomeAssistantStatus";
import { selectLaterInventoryRoots } from "../lib/laterInventory";
import { ViewCompletionNotice } from "../components/ViewCompletionNotice";
import { useTaskActions, useTaskCommandEligibility } from "../lib/useTaskActions";
import { ChildPolicyPrompt } from "../components/ChildPolicyPrompt";
import { WorkItemKeyboardNavMount } from "../components/WorkItemKeyboardNavMount";
import { flattenTasks, sameDecisionTree } from "../lib/taskHelpers";

/**
 * The Vorhaben tab: current and terminal projects are user stories, and every
 * row carries the full Scrum-style workflow directly — right swipe (or the dedicated primary
 * button on larger screens) performs the status-appropriate next step, while
 * left swipe or ⋯ reveals the targeted chips plus the remaining legal
 * transitions.
 * See `components/ProjectStoryRow.tsx` for the gesture behaviour and
 * `lib/useProjectActions.ts` for the optimistic retention.
 */
export function ProjectsPage() {
  return (
    <InteractionScopeProvider>
      <ProjectsPageContent />
    </InteractionScopeProvider>
  );
}

function ProjectsPageContent() {
  const strings = useStrings();
  const { data: homeAssistant } = useHomeAssistantStatus();
  const { locale } = useLocale();
  const navigate = useNavigate();
  const { currentMemberId } = useIdentity();
  const [scope, setScope] = useState<ProjectVisibilityScope>(readTodayScope);
  const [query, setQuery] = useState("");
  const { data: projects, loading, error, refreshError, reload } = useAsync(
    () => api.getProjects(),
    [currentMemberId],
  );
  const accessResource = useMemo(
    () => ({ type: "view" as const, key: `projects-later:${currentMemberId}` }),
    [currentMemberId],
  );
  const {
    data: tasks,
    loading: tasksLoading,
    error: tasksError,
    refreshError: tasksRefreshError,
    reload: reloadTasks,
  } = useAsync(
    (signal) => api.searchTasks({ includeTerminal: true }, signal, true),
    [currentMemberId],
    accessResource,
  );
  const { bump } = useRefresh();
  const actions = useProjectActions();
  const [creating, setCreating] = useState(false);
  const createFormId = useId();
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [creationError, setCreationError] = useState<string | null>(null);
  const selectScope = (nextScope: ProjectVisibilityScope) => {
    setScope(nextScope);
    writeTodayScope(nextScope);
  };
  const [groupBy, setGroupBy] = useState<GroupableTagKind | null>(null);
  const [groupingOpen, setGroupingOpen] = useState(false);
  const groupingTriggerRef = useRef<HTMLButtonElement>(null);

  const creationIntent = useRef<CreationIntent>({});
  useEffect(() => { if (!creating) creationIntent.current = {}; }, [creating]);
  const submit = async () => {
    const trimmed = title.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setCreationError(null);
    try {
      const created = await api.createProject({
        title: trimmed,
        ...(scope === "work" ? { scope: "work" } : {}),
      }, creationIntent.current);
      setTitle("");
      setCreating(false);
      bump();
      navigate(`/projects/${created.id}`, { state: { createdProjectId: created.id } });
    } catch (cause) {
      setCreationError(localizedErrorMessage(cause, strings));
    } finally {
      setSaving(false);
    }
  };

  const allProjects = projects ?? [];
  const allTasks = useMemo(() => {
    const source = tasks ?? [];
    const items = source.map((task) => ({ ...task, children: [] as Task[] }));
    const byId = new Map(items.map((task) => [task.id, task]));
    for (const task of items) {
      if (task.parentTaskId !== null) byId.get(task.parentTaskId)?.children.push(task);
    }
    for (const task of items) {
      task.children.sort((a, b) => a.position - b.position || a.id - b.id);
    }
    return items;
  }, [tasks]);
  const commandTasksById = useMemo(() => {
    const byId = new Map<number, Task>();
    const visit = (task: Task) => {
      if (byId.has(task.id)) return;
      byId.set(task.id, task);
      task.children.forEach(visit);
    };
    allTasks.forEach(visit);
    return byId;
  }, [allTasks]);

  const now = new Date();
  const filteredProjects = filterAndSortProjects(allProjects, {
    query,
    scope,
    currentMemberId,
    locale,
    now,
  });
  const hiddenMatchCount =
    scope === "mine"
      ? countScopeHiddenMatches(allProjects, query, currentMemberId)
      : 0;
  const laterInventory = selectLaterInventoryRoots(allProjects, allTasks, {
    query,
    scope,
    currentMemberId,
    locale,
    projectsComplete: projects !== null && refreshError === null,
    tasksComplete: tasks !== null && tasksError === null && tasksRefreshError === null,
  });
  const laterProjects = laterInventory.projects;
  const laterTasks = laterInventory.tasks;
  const laterTaskGroups = groupBy
    ? groupItemsByTagKind(laterTasks, groupBy, locale)
    : laterTasks.length
      ? [{ tag: null, items: laterTasks }]
      : [];
  // Keep workflow meaning ahead of tag grouping: actionable, review, and
  // stuck work stays in the foreground; healthy waiting and deferred work
  // share one quiet folded section, and terminal work remains folded below.
  const classifications = new Map(
    filteredProjects.map((project) => [project.id, classifyProjectListItem(project, now)]),
  );
  const activeCandidates = filteredProjects.filter((project) => {
    const classification = classifications.get(project.id);
    return (
      classification === "active-actionable" ||
      classification === "active-review" ||
      classification === "active-stuck"
    ) && project.effectivelyDeferred !== true;
  });
  const quietCandidates = filteredProjects.filter((project) => {
    const classification = classifications.get(project.id);
    return (
      (classification === "active-waiting" || classification === "active-deferred") &&
      project.effectivelyDeferred !== true
    );
  });
  const terminalCandidates = filteredProjects.filter((project) => {
    const classification = classifications.get(project.id);
    return classification === "completed" || classification === "archived";
  });
  type Section = "active" | "quiet" | "backlog" | "terminal";
  type PlacementNode = { id: number | string; revision?: number; tag?: Tag | null; project?: ProjectWithActions; children?: PlacementNode[] };
  const groupCandidates = (section: Section, projects: ProjectWithActions[]): PlacementNode[] => {
    const groups = groupBy ? groupItemsByTagKind(projects, groupBy, locale) : projects.length ? [{ tag: null, items: projects }] : [];
    return groups.map(group => ({ id: `${section}:${groupBy ?? "all"}:${group.tag?.id ?? "none"}`, tag: group.tag,
      children: group.items.map(project => ({ id: project.id, revision: project.revision, project })) }));
  };
  const sections = {
    active: groupCandidates("active", activeCandidates), quiet: groupCandidates("quiet", quietCandidates),
    backlog: groupCandidates("backlog", laterProjects), terminal: groupCandidates("terminal", terminalCandidates),
  };
  const groupsFor = (section: Section) => sections[section].flatMap(node => {
    const items = (node.children ?? []).flatMap(child => child.project ? [child.project] : []);
    return items.length ? [{ tag: node.tag ?? null, items }] : [];
  });
  const projectsFor = (section: Section) => groupsFor(section).flatMap(group => group.items);
  const activeProjects = projectsFor("active");
  const quietProjects = projectsFor("quiet");
  const backlogProjects = projectsFor("backlog");
  const terminalProjects = projectsFor("terminal");
  const laterCount = backlogProjects.length + laterTasks.length;
  const renderGroups = (
    sectionKey: Section,
    headingLevel: 2 | 3,
  ) =>
    groupsFor(sectionKey).map((group) =>
      groupBy ? (
        <CollapsibleGroup
          key={`${sectionKey}-${groupBy}-${group.tag?.id ?? "none"}`}
          title={group.tag?.name ?? strings.withoutTagKindLabels[groupBy]}
          headingLevel={headingLevel}
        >
          <ul className="list story-row-list">
            {group.items.map((project) => (
              <ProjectStoryRow
                key={project.id}
                story={project}
                variant={sectionKey === "quiet" ? "quiet" : "card"}
              />
            ))}
          </ul>
        </CollapsibleGroup>
      ) : (
        <ul className="list story-row-list" key={`${sectionKey}-all`}>
          {group.items.map((project) => (
            <ProjectStoryRow
              key={project.id}
              story={project}
              variant={sectionKey === "quiet" ? "quiet" : "card"}
            />
          ))}
        </ul>
      ),
    );
  // A non-empty search that actually matches a terminal story should reveal
  // it automatically instead of hiding a real match behind a fold; with no
  // search (or no terminal matches) the section stays folded by default.
  const revealTerminalProjects = query.trim() !== "" && terminalProjects.length > 0;
  const revealQuietProjects = query.trim() !== "" && quietProjects.length > 0;
  const revealLater = query.trim() !== "" && laterCount > 0;
  const readError = error ?? tasksError;
  const readsLoading = loading || tasksLoading;
  const inventoryComplete = projects !== null && tasks !== null &&
    refreshError === null && tasksRefreshError === null;
  const inventoryIncomplete = !inventoryComplete &&
    (projects !== null || tasks !== null || readError !== null ||
      refreshError !== null || tasksRefreshError !== null);
  const taskReadUnavailable = tasksError !== null || tasksRefreshError !== null;
  const inventoryEmpty = inventoryComplete && allProjects.length === 0 && laterCount === 0 &&
    (["all", "work"] as const).every((inventoryScope) =>
      selectLaterInventoryRoots(allProjects, allTasks, {
        query: "",
        scope: inventoryScope,
        currentMemberId,
        locale,
      }).tasks.length === 0,
    );

  return (
    <ViewCompletionNotice
      accessResource={accessResource}
      enabled={tasks !== null}
      readUnavailable={taskReadUnavailable}
      interactionKey={JSON.stringify([scope, foldForSearch(query.trim())])}
      sharedAcrossInteractions
    >
    <WorkItemKeyboardNavMount />
    <div className="projects-page">
      <PageHeader
        title={strings.projects}
        actions={
          <>
            {homeAssistant?.intakeReady ? (
              <Link
                to="/more/cleanup-round"
                className="page-header-button cleanup-round-shortcut"
                aria-label={strings.cleanupRoundShortcutLabel}
                title={strings.cleanupRoundShortcutTitle}
              >
                <span aria-hidden="true">✨</span>
              </Link>
            ) : null}
            <button
              type="button"
              className="page-header-button projects-scope-toggle"
              aria-label={
                scope === "mine"
                  ? strings.projectHouseholdScope
                  : scope === "all"
                    ? strings.projectWorkScope
                    : strings.projectMineScope
              }
              aria-pressed={scope !== "mine"}
              title={
                scope === "mine"
                  ? strings.projectHouseholdScope
                  : scope === "all"
                    ? strings.projectWorkScope
                    : strings.projectMineScope
              }
              onClick={() => selectScope(nextAgendaScope(scope))}
            >
              <IconActionGlyph
                kind={scope === "mine" ? "owner" : scope === "all" ? "household" : "work"}
              />
            </button>
          </>
        }
      />
      <div className="stack projects-controls">
        <input
          aria-label={strings.search}
          placeholder={strings.projectSearchPlaceholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {hiddenMatchCount > 0 ? (
          <div className="row">
            <p className="text-muted">{strings.projectHiddenMatchesHint(hiddenMatchCount)}</p>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setScope("all")}
            >
              {strings.showAllProjects}
            </button>
          </div>
        ) : null}
        <div className="project-list-options">
          <ListOptionDisclosureTrigger
            label={strings.grouping}
            value={groupBy ? strings.tagKindLabels[groupBy] : strings.noGrouping}
            expanded={groupingOpen}
            controls="project-grouping-options"
            onClick={() => setGroupingOpen((current) => !current)}
            buttonRef={groupingTriggerRef}
          />
          <div className="project-list-options-panel" hidden={!groupingOpen}>
            <TagGroupingOptions
              id="project-grouping-options"
              value={groupBy}
              hidden={!groupingOpen}
              onChange={(nextValue) => {
                setGroupBy(nextValue);
                setGroupingOpen(false);
                groupingTriggerRef.current?.focus();
              }}
            />
          </div>
        </div>
      </div>
      {readsLoading ? <LoadingState /> : null}
      {readError ? <ErrorState message={readError} onRetry={() => { reload(); reloadTasks(); }} /> : null}
      {refreshError ? <ErrorState message={refreshError} onRetry={reload} /> : null}
      {tasksRefreshError ? <ErrorState message={tasksRefreshError} onRetry={reloadTasks} /> : null}
      {inventoryIncomplete ? (
        <p className="text-muted" role="status">
          {refreshError || tasksRefreshError
            ? strings.laterInventoryStale
            : error || tasksError
              ? strings.laterInventoryFailed
              : strings.laterInventoryPartial}
        </p>
      ) : null}
      {projects !== null || tasks !== null ? (
        inventoryEmpty ? (
          <EmptyState message={strings.noProjects} />
        ) : inventoryComplete &&
          activeProjects.length + quietProjects.length + laterCount + terminalProjects.length === 0 ? (
          <EmptyState message={strings.noMatchingProjects} />
        ) : (
          <>
            {activeProjects.length > 0 ? (
              <section
                className="section"
                data-project-section="active"
                aria-label={strings.activeProjectsSection}
              >
                {renderGroups("active", 2)}
              </section>
            ) : null}
            {quietProjects.length > 0 ? (
              <details
                className="section"
                data-project-section="quiet"
                aria-labelledby="quiet-projects-heading"
                open={revealQuietProjects}
              >
                <summary className="section-title disclosure-summary">
                  <span id="quiet-projects-heading" role="heading" aria-level={2}>
                    {strings.quietProjectsSection(quietProjects.length)}
                  </span>
                </summary>
                {renderGroups("quiet", 3)}
              </details>
            ) : null}
            {laterCount > 0 || !inventoryComplete ? (
              <details
                className="section"
                data-project-section="later"
                aria-labelledby="later-heading"
                open={revealLater}
              >
                <summary className="section-title disclosure-summary">
                  <span id="later-heading" role="heading" aria-level={2}>
                    {inventoryComplete ? strings.laterSection(laterCount) : strings.laterSectionIncomplete}
                  </span>
                </summary>
                {backlogProjects.length > 0 ? (
                  <section aria-labelledby="later-projects-heading">
                    <h3 id="later-projects-heading" className="section-title">
                      {strings.laterProjectsGroup(backlogProjects.length)}
                    </h3>
                    {renderGroups("backlog", 3)}
                  </section>
                ) : null}
                {laterTasks.length > 0 ? (
                  <section aria-labelledby="later-tasks-heading">
                    <h3 id="later-tasks-heading" className="section-title">
                      {strings.laterTasksGroup(laterTasks.length)}
                    </h3>
                    <div {...(taskReadUnavailable ? { inert: "" } : {})}>
                      {laterTaskGroups.map((group) =>
                        groupBy ? (
                          <CollapsibleGroup
                            key={`later-task-${groupBy}-${group.tag?.id ?? "none"}`}
                            title={group.tag?.name ?? strings.withoutTagKindLabels[groupBy]}
                            headingLevel={3}
                          >
                            <TaskOutline
                              tasks={group.items}
                              emptyMessage={strings.noMatchingProjects}
                              showSwipeHint={false}
                              preserveRootOrder
                              renderChildPolicyPrompt={false}
                              commandTasks={commandTasksById}
                            />
                          </CollapsibleGroup>
                        ) : (
                          <TaskOutline
                            key="later-task-all"
                            tasks={group.items}
                            emptyMessage={strings.noMatchingProjects}
                            showSwipeHint={false}
                            preserveRootOrder
                            renderChildPolicyPrompt={false}
                            commandTasks={commandTasksById}
                          />
                        ),
                      )}
                    </div>
                  </section>
                ) : null}
              </details>
            ) : null}
            {terminalProjects.length > 0 ? (
              <details
                className="section"
                data-project-section="terminal"
                open={revealTerminalProjects}
              >
                <summary className="section-title disclosure-summary">
                  {strings.finishedProjectsSection(terminalProjects.length)}
                </summary>
                {renderGroups("terminal", 3)}
              </details>
            ) : null}
          </>
        )
      ) : null}
      <LaterTaskDecision taskIds={new Set(flattenTasks(laterTasks).map(task => task.id))} commandTasks={commandTasksById} />
      <button
        type="button"
        className="quick-add-fab"
        aria-label={strings.addProject}
        onClick={() => setCreating(true)}
      >
        +
      </button>
      {creating ? (
        <BottomSheet
          title={strings.newProject}
          onClose={() => setCreating(false)}
          labelledBy="new-project-title"
          headerActions={
            <button type="submit" form={createFormId} className="btn btn-primary" disabled={saving || !title.trim()}>
              {strings.createProjectAction}
            </button>
          }
        >
          <form
            id={createFormId}
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="field">
              <label htmlFor="new-project-name">{strings.projectTitle}</label>
              <input id="new-project-name" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
            </div>
            <p className="text-muted">{strings.titleEnough}</p>
            {creationError ? <p role="alert">{creationError}</p> : null}
            <div className="row">
              <button type="button" className="btn" onClick={() => setCreating(false)}>
                {strings.cancel}
              </button>
            </div>
          </form>
        </BottomSheet>
      ) : null}
    </div>
    </ViewCompletionNotice>
  );
}

function LaterTaskDecision({ taskIds, commandTasks }: {
  taskIds: ReadonlySet<number>;
  commandTasks: ReadonlyMap<number, Task>;
}) {
  const actions = useTaskActions();
  const eligibility = useTaskCommandEligibility();
  const pendingId = actions.pendingTask?.id;
  const ownsDecision = actions.pendingDecisionOwner === null &&
    actions.pendingCommandEligibilityId === eligibility?.id;
  const isVisible = pendingId !== undefined && taskIds.has(pendingId);
  const currentTask = pendingId === undefined ? undefined : commandTasks.get(pendingId);
  const isCurrent = !!currentTask && !!actions.pendingTask && sameDecisionTree(actions.pendingTask, currentTask);
  useLayoutEffect(() => {
    if (eligibility && ownsDecision && pendingId !== undefined && (!isVisible || !isCurrent)) {
      actions.retirePendingDecisions(eligibility, pendingId);
    }
  }, [actions.retirePendingDecisions, eligibility, isCurrent, isVisible, ownsDecision, pendingId]);
  if (
    !eligibility?.active ||
    !ownsDecision ||
    !isVisible ||
    !isCurrent ||
    !actions.pendingTask ||
    !actions.pendingAction
  ) return null;
  return (
    <ChildPolicyPrompt
      taskTitle={actions.pendingTask.title}
      action={actions.pendingAction}
      busy={actions.pendingIds.has(actions.pendingTask.id)}
      {...(actions.errors[actions.pendingTask.id] ? { error: actions.errors[actions.pendingTask.id] } : {})}
      onChoose={actions.resolvePolicy}
      onClose={actions.cancelPrompt}
    />
  );
}
