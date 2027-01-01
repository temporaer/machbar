import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, browserCalendarDate, type AgendaScope } from "../lib/api";
import type { Task } from "@machbar/shared";
import { useAsync } from "../lib/useAsync";
import { useIdentity } from "../lib/identity";
import { useStrings } from "../lib/strings";
import {
  LoadingState,
  ErrorState,
  EmptyState,
} from "../components/AsyncStates";
import { TaskOutline } from "../components/TaskOutline";
import { QuickAdd } from "../components/QuickAdd";
import { ProjectAgendaRow } from "../components/ProjectAgendaRow";
import { InterventionFocusStrip } from "../components/InterventionFocusStrip";
import { PageHeader } from "../components/PageHeader";
import { ContributionPulse } from "../components/ContributionPulse";
import { ActivityDigest } from "../components/ActivityDigest";
import { readTodayScope, writeTodayScope, nextAgendaScope } from "../lib/todayScope";
import { IconActionGlyph } from "../components/IconActionButton";
import { useVisibleRefreshInterval } from "../lib/refresh";
import type { AttentionTone } from "../lib/attentionTone";
import { useHomeAssistantStatus } from "../lib/useHomeAssistantStatus";
import { compactTaskTrees, flattenTasks } from "../lib/taskHelpers";
import { InteractiveWorkItemView } from "../components/InteractiveWorkItemView";
import { useResponsibilityHandoffActions } from "../lib/useResponsibilityHandoffActions";
import { useResponsibilityHandoffs } from "../lib/useResponsibilityHandoffs";
import { isReadAccessError } from "../lib/errorMessage";

export function TodayPage() {
  const strings = useStrings();
  const { data: homeAssistant } = useHomeAssistantStatus();
  const [scope, setScope] = useState<AgendaScope>(readTodayScope);
  const sections: Array<{
    key: "missedPlans" | "planned" | "overdue" | "dueToday" | "dueSoon";
    label: string;
  }> = [
    { key: "overdue", label: strings.overdue },
    { key: "dueToday", label: strings.dueToday },
    { key: "missedPlans", label: strings.missedPlans },
    { key: "planned", label: strings.plannedToday },
    { key: "dueSoon", label: strings.dueSoon },
  ];
  // `IdentityGate` (mounted above every route in `App.tsx`) normally
  // guarantees a member is selected before this page ever renders, but we
  // still guard against a transient/null `currentMemberId` here (e.g. in
  // isolated tests, or a brief render before the gate kicks in) so the
  // page never throws and never ends up requesting -- or rendering --
  // another member's tasks. Re-fetching whenever `currentMemberId` changes
  // ensures switching identities always shows that member's own agenda.
  const { currentMemberId, members, authEnabled, authenticated } = useIdentity();
  const handoffActions = useResponsibilityHandoffActions();
  const agendaSelectionKey = `${scope}:${currentMemberId ?? "none"}`;
  const accessResource = useMemo(
    () => ({ type: "view" as const, key: `today:${agendaSelectionKey}` }),
    [agendaSelectionKey],
  );
  const {
    data: loadedAgenda,
    loading,
    error,
    refreshError,
    reload,
  } = useAsync(
    async signal => {
      const selectionDate = browserCalendarDate();
      const rethrowRetirement = (cause: unknown) => {
        if (signal.aborted || isReadAccessError(cause) ||
            (cause instanceof Error && cause.name === "AbortError")) throw cause;
      };
      const [agendaResult, inventory] = await Promise.all([
        api.getAgenda(currentMemberId, scope, selectionDate)
          .then(agenda => ({ agenda }))
          .catch((cause: unknown) => {
            rethrowRetirement(cause);
            return { error: cause };
          }),
        api.searchTasks({ includeTerminal: true }, signal, true, scope === "all" ? null : currentMemberId)
          .catch((cause: unknown) => {
            rethrowRetirement(cause);
            return null;
          }),
      ]);
      if ("error" in agendaResult) throw agendaResult.error;
      return {
        selectionKey: agendaSelectionKey,
        selectionDate,
        agenda: agendaResult.agenda,
        inventory,
      };
    },
    [currentMemberId, scope],
    accessResource,
  );
  useVisibleRefreshInterval(reload);
  const {
    handoffs,
    loading: handoffsLoading,
    error: handoffsError,
    refreshError: handoffsRefreshError,
    reload: reloadHandoffs,
  } = useResponsibilityHandoffs(authEnabled && authenticated, currentMemberId);
  const agenda =
    loadedAgenda?.selectionKey === agendaSelectionKey
      ? loadedAgenda.agenda
      : null;
  const agendaDate =
    loadedAgenda?.selectionKey === agendaSelectionKey
      ? loadedAgenda.selectionDate
      : undefined;
  const incomingHandoffs = handoffs.filter((handoff) => handoff.direction === "incoming" && handoff.status === "pending");
  const outgoingHandoffs = handoffs.filter((handoff) =>
    handoff.direction === "outgoing" &&
    (handoff.status === "pending" || handoff.needsAttention));
  const actionableDeclineIds = new Set(outgoingHandoffs
    .filter((handoff) => handoff.status === "declined")
    .map((handoff) => handoff.id));
  const handoffHistory = handoffs.filter((handoff) =>
    handoff.status !== "pending" &&
    !actionableDeclineIds.has(handoff.id)).slice(0, 10);
  const selectScope = (nextScope: AgendaScope) => {
    setScope(nextScope);
    writeTodayScope(nextScope);
  };
  const taskBuckets = {
    missedPlans: agenda?.missedPlans ?? [],
    planned: agenda?.planned ?? [], overdue: agenda?.overdue ?? [],
    dueToday: agenda?.dueToday ?? [], dueSoon: agenda?.dueSoon ?? [],
    revisit: agenda?.revisit ?? [], completedToday: agenda?.completedToday ?? [],
    additional: [...(agenda?.shared ?? []), ...(agenda?.unscheduled ?? [])],
  };
  const visibleTasks = useMemo(
    () => agenda
      ? [
        ...agenda.missedPlans,
        ...agenda.planned,
        ...agenda.overdue,
        ...agenda.dueToday,
        ...agenda.dueSoon,
        ...agenda.revisit,
        ...agenda.completedToday,
        ...agenda.shared,
        ...agenda.unscheduled,
      ]
      : [],
    [agenda],
  );
  const commandTasks = useMemo(
    () => compactTaskTrees(loadedAgenda?.inventory ?? []),
    [loadedAgenda?.inventory],
  );
  // The two viewer-authorized projections can straddle a write. Never
  // substitute an unseen revision or use the pruned agenda as a fallback.
  const commandError = refreshError ?? (loadedAgenda?.inventory === null || flattenTasks(visibleTasks).some(
    task => commandTasks.get(task.id)?.revision !== task.revision,
  ) ? strings.taskCommandUnavailable : null);
  const containsImportantTask = (task: Task): boolean =>
    (task.kind === "action" &&
      task.status === "actionable" &&
      task.executable &&
      !task.blocked &&
      task.effectivelyDeferred !== true &&
      task.effectivelyDeferred !== null &&
      task.priority !== null &&
      task.priority <= 2) ||
    task.children.some(containsImportantTask);
  const projectCandidates = (agenda?.projects ?? []).map(entry => ({ ...entry, id: entry.project.id }));
  const projectBuckets = {
    missedPlans: [],
    planned: projectCandidates.filter(entry => entry.attentionBucket === "planned"),
    overdue: projectCandidates.filter(entry => entry.attentionBucket === "overdue"),
    dueToday: projectCandidates.filter(entry => entry.attentionBucket === "dueToday"),
    dueSoon: projectCandidates.filter(entry => entry.attentionBucket === "dueSoon"),
  };
  const revisitTasks = taskBuckets.revisit;
  const completedTodayTasks = taskBuckets.completedToday;
  const importantAdditionalTasks = taskBuckets.additional.filter(containsImportantTask);
  const remainingAdditionalTasks = taskBuckets.additional.filter(
    (task) => !containsImportantTask(task),
  );
  const projectAgenda = Object.values(projectBuckets).flat();
  const projectsByBucket = projectBuckets;
  const visibleSectionTasks: Record<
    "missedPlans" | "planned" | "overdue" | "dueToday" | "dueSoon",
    Task[]
  > = {
    missedPlans: taskBuckets.missedPlans,
    planned: taskBuckets.planned,
    overdue: taskBuckets.overdue,
    dueToday: taskBuckets.dueToday,
    dueSoon: taskBuckets.dueSoon,
  };
  const resolveProjectOwner = (ownerMemberId: number | null) =>
    scope === "all" && ownerMemberId !== null
      ? (members.find((member) => member.id === ownerMemberId) ?? null)
      : null;
  const handoffErrors = authEnabled && authenticated ? Object.entries(handoffActions.errors) : [];
  const handoffQueue =
    handoffsLoading || handoffsError || handoffsRefreshError ||
    handoffErrors.length > 0 ||
    incomingHandoffs.length + outgoingHandoffs.length + handoffHistory.length > 0 ? (
      <section className="section" aria-labelledby="handoffs-heading">
        <h2 className="section-title" id="handoffs-heading">{strings.handoffQueue}</h2>
        {handoffsLoading ? <LoadingState /> : null}
        {handoffsError ? <ErrorState message={handoffsError} onRetry={reloadHandoffs} /> : null}
        {handoffsRefreshError ? <ErrorState message={handoffsRefreshError} onRetry={reloadHandoffs} /> : null}
        {handoffErrors.map(([id, message]) => <div className="task-row-error" role="alert" key={id}>
          <span>{strings.handoffActionError(Number(id))}: </span><span>{message}</span>{" "}
          <button type="button" className="btn" onClick={() => handoffActions.clearError(Number(id))}>{strings.close}</button>
        </div>)}
        {incomingHandoffs.length + outgoingHandoffs.length + handoffHistory.length > 0 ? <div className="list">
          {incomingHandoffs.map((handoff) => {
            const requester = members.find((member) => member.id === handoff.requesterMemberId)?.name ?? strings.unknownMember;
            return <div className="card row-between" key={handoff.id}>
              <div>
                <strong>{handoff.item?.title ?? strings.privateHandoffItem}</strong>
                <div className="text-muted">{handoff.entityType === "task" ? strings.handoffTaskScope : strings.handoffProjectScope} · {strings.handoffRequestedBy(requester)}</div>
                {handoff.item?.currentOwnerMemberId ? <div className="text-muted">{strings.handoffCurrentOwner(members.find((member) => member.id === handoff.item?.currentOwnerMemberId)?.name ?? strings.unknownMember)}</div> : null}
                {handoff.item?.inheritedTaskCount ? <div className="text-muted">{strings.handoffInheritedWork(handoff.item.inheritedTaskCount)}</div> : null}
                {handoff.item ? <Link to={`/${handoff.entityType === "task" ? "tasks" : "projects"}/${handoff.workItemId}`} className="text-link">{strings.handoffViewDetails}</Link> : null}
              </div>
              <div className="row">
                <button type="button" className="btn" disabled={handoffActions.isPending(handoff.id)} onClick={() => { void handoffActions.resolve(handoff.id, "accept").catch(() => undefined); }}>{strings.handoffAccept}</button>
                <button type="button" className="btn" disabled={handoffActions.isPending(handoff.id)} onClick={() => { void handoffActions.resolve(handoff.id, "decline").catch(() => undefined); }}>{strings.handoffDecline}</button>
              </div>
            </div>;
          })}
          {outgoingHandoffs.map((handoff) => {
            const recipient = members.find((member) => member.id === handoff.recipientMemberId)?.name ?? strings.unknownMember;
            return <div className="card row-between" key={handoff.id}>
              <div>
                <strong>{handoff.item?.title ?? strings.privateHandoffItem}</strong>
                <div className="text-muted">{handoff.entityType === "task" ? strings.handoffTaskScope : strings.handoffProjectScope} · {handoff.status === "declined" ? strings.handoffDeclinedBy(recipient) : strings.handoffWaitingFor(recipient)}</div>
                {handoff.item ? <Link to={`/${handoff.entityType === "task" ? "tasks" : "projects"}/${handoff.workItemId}`} className="text-link">{strings.handoffViewDetails}</Link> : null}
              </div>
              {handoff.status === "pending" ? <button type="button" className="btn" disabled={handoffActions.isPending(handoff.id)} onClick={() => { void handoffActions.resolve(handoff.id, "withdraw").catch(() => undefined); }}>{strings.handoffWithdraw}</button> :
                <button type="button" className="btn" disabled={handoffActions.isPending(handoff.id)} onClick={() => { void handoffActions.resolve(handoff.id, "retain").catch(() => undefined); }}>{strings.handoffKeepResponsibility}</button>}
            </div>;
          })}
        </div> : null}
        {handoffHistory.length > 0 ? (
          <details className="section">
            <summary className="section-title disclosure-summary">{strings.handoffHistory}</summary>
            <div className="list">
              {handoffHistory.map((handoff) => <div className="card row-between" key={handoff.id}>
                <span>{handoff.item?.title ?? strings.privateHandoffItem}</span>
                <span className="text-muted">{strings.handoffStatus(handoff.status as "accepted" | "declined" | "withdrawn" | "superseded" | "stale")}</span>
              </div>)}
            </div>
          </details>
        ) : null}
      </section>
    ) : null;
  const toneBySection: Record<
    "missedPlans" | "planned" | "overdue" | "dueToday" | "dueSoon",
    AttentionTone
  > = {
    missedPlans: "missed-plan",
    planned: "planned",
    overdue: "overdue",
    dueToday: "due-today",
    dueSoon: "due-soon",
  };
  const hasForegroundAttention =
    sections.some(
      (section) =>
        visibleSectionTasks[section.key].length > 0 ||
        projectsByBucket[section.key].length > 0,
    ) || revisitTasks.length > 0 || importantAdditionalTasks.length > 0;
  const renderAgendaSection = (section: (typeof sections)[number]) => (
    <div className="section" key={section.key}>
      <div className="section-title">{section.label}</div>
      {visibleSectionTasks[section.key].length > 0 ? (
        <TaskOutline
          key={agendaSelectionKey}
          tasks={visibleSectionTasks[section.key]}
          emptyMessage={strings.noItems}
          preserveRootOrder
          showSwipeHint={false}
          compactDescendants
          attentionTone={toneBySection[section.key]}
          {...(agendaDate ? { attentionDate: agendaDate } : {})}
        />
      ) : null}
      {projectsByBucket[section.key].length > 0 ? (
        <div
          className={`list${
            visibleSectionTasks[section.key].length > 0
              ? " today-project-agenda-list"
              : ""
          }`}
        >
          {projectsByBucket[section.key].map((entry) => (
            <ProjectAgendaRow
              key={entry.project.id}
              entry={entry}
              owner={resolveProjectOwner(entry.project.ownerMemberId)}
              attentionTone={toneBySection[section.key]}
            />
          ))}
        </div>
      ) : null}
    </div>
  );

  return (
    <InteractiveWorkItemView
      accessResource={accessResource}
      enabled={agenda !== null}
      readUnavailable={error !== null || commandError !== null}
      visibleTasks={visibleTasks}
      commandTasks={commandTasks}
    >
      <div className="today-page">
        <PageHeader
          title={strings.today}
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
              <Link
                to="/more/week"
                className="page-header-button"
                aria-label={strings.weekPlanning}
                title={strings.weekPlanning}
              >
                <IconActionGlyph kind="schedule" />
              </Link>
              <button
                type="button"
                className="page-header-button today-scope-toggle"
                aria-label={
                  scope === "mine"
                    ? strings.todayHouseholdScope
                    : scope === "all"
                      ? strings.todayWorkScope
                      : strings.todayMineScope
                }
                aria-pressed={scope !== "mine"}
                title={
                  scope === "mine"
                    ? strings.todayHouseholdScope
                    : scope === "all"
                      ? strings.todayWorkScope
                      : strings.todayMineScope
                }
                onClick={() => selectScope(nextAgendaScope(scope))}
              >
                <IconActionGlyph
                  kind={
                    scope === "mine" ? "owner" : scope === "all" ? "household" : "work"
                  }
                />
              </button>
              <Link
                to="/more/all"
                className="page-header-button"
                aria-label={strings.search}
                title={strings.search}
              >
                <IconActionGlyph kind="search" />
              </Link>
            </>
          }
        />
        <ActivityDigest />
        <ContributionPulse />
        {loading ? <LoadingState /> : null}
        {error ? <ErrorState message={error} onRetry={reload} /> : null}
        {commandError ? <ErrorState message={commandError} onRetry={reload} /> : null}
        {handoffQueue}
        {agenda ? (
          <InterventionFocusStrip focus={agenda.interventions} />
        ) : null}
        <fieldset className="today-agenda" aria-label={strings.today} disabled={commandError !== null}>
        {agenda
          ? (() => {
              const total =
                sections.reduce((sum, s) => sum + visibleSectionTasks[s.key].length, 0) +
                taskBuckets.additional.length +
                revisitTasks.length +
                completedTodayTasks.length +
                projectAgenda.length;
              const interventionContent =
                agenda.interventions.running.length +
                agenda.interventions.review.length +
                (agenda.interventions.reports?.length ?? 0);
              if (total + interventionContent + incomingHandoffs.length + outgoingHandoffs.length + handoffHistory.length === 0 &&
                  !handoffsLoading && !handoffsError && !handoffsRefreshError)
                return <EmptyState message={strings.todayEmpty} />;
              return (
                <>
                  {sections
                    .filter(
                      (section) =>
                        section.key !== "dueSoon" &&
                        (visibleSectionTasks[section.key].length > 0 ||
                          projectsByBucket[section.key].length > 0),
                    )
                    .map(renderAgendaSection)}
                  {revisitTasks.length > 0 ? (
                    <div className="section" key="revisit">
                      <div className="section-title">{strings.revisit}</div>
                      <TaskOutline
                        key={agendaSelectionKey}
                        tasks={revisitTasks}
                        emptyMessage={strings.noItems}
                        preserveRootOrder
                        showRevisitDate
                        showSwipeHint={false}
                        compactDescendants
                        attentionTone="revisit"
                        {...(agendaDate ? { attentionDate: agendaDate } : {})}
                      />
                    </div>
                  ) : null}
                  {sections
                    .filter(
                      (section) =>
                        section.key === "dueSoon" &&
                        (visibleSectionTasks[section.key].length > 0 ||
                          projectsByBucket[section.key].length > 0),
                    )
                    .map(renderAgendaSection)}
                  {importantAdditionalTasks.length > 0 ? (
                    <div className="section">
                      <div className="section-title">
                        {strings.otherImportantTasks} ({importantAdditionalTasks.length})
                      </div>
                      <TaskOutline
                        key={agendaSelectionKey}
                        tasks={importantAdditionalTasks}
                        emptyMessage={strings.noItems}
                        preserveRootOrder
                        showSwipeHint={false}
                        compactDescendants
                        attentionTone="available"
                        {...(agendaDate ? { attentionDate: agendaDate } : {})}
                      />
                    </div>
                  ) : null}
                  {remainingAdditionalTasks.length > 0 ? (
                    <details className="section" open={!hasForegroundAttention}>
                      <summary className="section-title disclosure-summary">
                        {strings.unscheduled} ({remainingAdditionalTasks.length})
                      </summary>
                      <TaskOutline
                        key={agendaSelectionKey}
                        tasks={remainingAdditionalTasks}
                        emptyMessage={strings.noItems}
                        preserveRootOrder
                        showSwipeHint={false}
                        compactDescendants
                        attentionTone="available"
                        {...(agendaDate ? { attentionDate: agendaDate } : {})}
                      />
                    </details>
                  ) : null}
                  {completedTodayTasks.length > 0 ? (
                    <details className="section" key="completedToday">
                      <summary className="section-title disclosure-summary">
                        {strings.completedToday} ({completedTodayTasks.length})
                      </summary>
                      <p className="page-subtitle">{strings.completedTodayHint}</p>
                      <TaskOutline
                        key={agendaSelectionKey}
                        tasks={completedTodayTasks}
                        emptyMessage={strings.noItems}
                        preserveRootOrder
                        showSwipeHint={false}
                        compactDescendants
                      />
                    </details>
                  ) : null}
                </>
              );
            })()
          : null}
        </fieldset>
        <QuickAdd {...(scope === "work" ? { defaultScope: "work" as const } : {})} />
      </div>
    </InteractiveWorkItemView>
  );
}
