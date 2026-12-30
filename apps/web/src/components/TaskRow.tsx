import { NotesTail } from "./NotesTail";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { calendarDateForInstant, isRevisitReached, type Task } from "@machbar/shared";
import { useStrings } from "../lib/strings";
import type { Strings } from "../lib/strings";
import { formatDate, isOverdue } from "../lib/format";
import { useTaskActions } from "../lib/useTaskActions";
import { useInlineCompletionAcknowledgement } from "./ViewCompletionNotice";
import { useWorkItemCommands } from "../lib/useWorkItemCommands";
import { useInteractionScope } from "../lib/interactionScope";
import { useOutlineOrganizeRow } from "../lib/useOutlineOrganize";
import type { OrganizeDirection } from "../lib/useOutlineOrganize";
import { useNextActionBadge } from "../lib/nextActionBadge";
import { INDENT_WIDTH } from "../lib/taskTreeMove";
import { useIdentity } from "../lib/identity";
import { MarkdownNotes } from "./MarkdownNotes";
import {
  formatExactLocalDate,
  formatRevisitAt,
  formatRelativeDueDate,
  formatRelativeScheduleDate,
} from "../lib/relativeDate";
import { TaskCardTags } from "./TaskCardTags";
import { MemberAvatar } from "./MemberAvatar";
import { useLocale } from "../lib/locale";
import { useHouseholdTimezone } from "../lib/householdTimezone";
import { useSwipeCoach } from "../lib/swipeCoach";
import { SwipeCoachHint } from "./SwipeCoachHint";
import { markdownChecklistProgress } from "../lib/markdownChecklist";
import { RowSwipeBackgrounds, RowKebabButton, RowErrorBanner } from "./WorkItemRowChrome";
import { useHorizontalSwipe, DEEP_ACTION_THRESHOLD } from "../lib/useHorizontalSwipe";
import { extractPaperlessReferences, markdownWithoutPaperlessReferences } from "../lib/paperlessAttachments";
import { TaskRowAttachmentPreview } from "./TaskRowAttachmentPreview";
import { MaterialCard } from "./MaterialCard";
import { WorkItemActionRail } from "./WorkItemActionRail";
import { InlineSuccessorComposer } from "./InlineSuccessorComposer";
import { todayTaskEmphasis, type AttentionTone } from "../lib/attentionTone";
import { taskRailActions, type RailAction } from "../lib/workItemRail";

const LONG_PRESS_MS = 480;

/** Arrow keys on the focused drag handle are the pointer-free equivalent of dragging. */
const KEY_DIRECTIONS: Record<string, OrganizeDirection> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowRight: "indent",
  ArrowLeft: "outdent",
};

export interface TaskRowProps {
  task: Task;
  /** The immediate parent task, or null when `task` sits at the project root. */
  parentTask: Task | null;
  /** Nesting level, used for the outline's flat drag/drop projection. */
  depth: number;
  /** Show this row's external-wait revisit date. */
  showRevisitDate?: boolean;
  /**
   * Compiled-view (Today) presentation: every row below the outline's own
   * root (`depth > 0`) renders compactly, and entirely-terminal descendant
   * subtrees collapse behind an inline reveal affordance. Propagated
   * unchanged to descendant `TaskRow`s so the setting applies at every
   * depth, not just direct children. Project Detail's full outline never
   * sets this.
   */
  compactDescendants?: boolean;
  /** Optional compiled-view emphasis; status styling remains the fallback. */
  attentionTone?: AttentionTone;
  /** Calendar date used by the loaded Today agenda projection. */
  attentionDate?: string;
  /** Viewer-authorized task data used by lifecycle decisions independently of the rendered tree projection. */
  commandTasks?: ReadonlyMap<number, Task>;
}

/** Short, status-like label for the primary-swipe reveal background. */
function primaryActionBgLabel(
  task: Task,
  strings: Strings,
): string {
  if (task.status === "done" || task.status === "cancelled") return strings.reopen;
  if (task.status === "captured") return strings.actionable;
  return strings.done;
}

/**
 * A task's whole subtree is done/cancelled history: itself and every
 * descendant. Used to decide what the compact Today presentation may
 * collapse behind an "N erledigt anzeigen" affordance.
 */
function isEntirelyTerminal(task: Task): boolean {
  if (task.status !== "done" && task.status !== "cancelled") return false;
  return task.children.every(isEntirelyTerminal);
}

export function TaskRow({
  task: taskProp,
  parentTask,
  depth,
  showRevisitDate = false,
  compactDescendants = false,
  attentionTone,
  attentionDate,
  commandTasks,
}: TaskRowProps) {
  const strings = useStrings();
  const { locale } = useLocale();
  const { timezone: householdTimezone, loaded: timezoneLoaded } = useHouseholdTimezone();
  // Fold state is scope-owned (see `interactionScope.tsx`), not private to
  // this row -- `h`/`l` keyboard shortcuts and future non-row callers need
  // to read/set it from outside whichever row happens to render this item.
  const scope = useInteractionScope();
  const collapsed = scope.isCollapsed(taskProp.id);
  const setCollapsed = useCallback(
    (value: boolean) => scope.setCollapsed(taskProp.id, value),
    [scope, taskProp.id],
  );
  const chipsOpen = scope.openRailId === taskProp.id;
  const kebabButtonRef = useRef<HTMLButtonElement>(null);
  const mainButtonRef = useRef<HTMLButtonElement>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A long press turns into a structural drag, but the browser still
  // synthesises a click on whatever the finger came down on when it is
  // lifted — which would open the detail sheet right after the move. Reset
  // this one-shot guard on the next pointerdown so ordinary taps are safe.
  const swallowLongPressClick = useRef(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const { members, currentMemberId } = useIdentity();
  // Structural editing (drag handle, keyboard moves, drop preview) is
  // provided by the surrounding `TaskOutline`; it stays absent — and every
  // handle with it — in views whose row order carries no hierarchy meaning.
  const organize = useOutlineOrganizeRow(taskProp.id);
  const dispatch = useWorkItemCommands();
  const taskActions = useTaskActions();
  const inlineCompletionAcknowledged = useInlineCompletionAcknowledgement(taskProp.id);
  const { isPending, errors, clearError } = taskActions;
  const outlineRefreshing = organize?.pendingId != null;
  const busy = isPending(taskProp.id) || outlineRefreshing || inlineCompletionAcknowledged;

  const task = taskProp;
  const commandTask = commandTasks?.get(taskProp.id) ?? taskProp;
  const isReference = task.kind === "reference";
  const displayedStatus = inlineCompletionAcknowledged ? "done" : task.status;
  const classifiedEmphasis = !isReference && attentionTone &&
    displayedStatus !== "done" && displayedStatus !== "cancelled"
    ? todayTaskEmphasis(task, attentionDate)
    : null;
  const todayEmphasis = classifiedEmphasis === "low" &&
    (task.status !== "actionable" || !task.executable || task.blocked ||
      task.effectivelyDeferred === true || task.effectivelyDeferred === null)
    ? "neutral"
    : classifiedEmphasis;
  const todayEmphasisLabel =
    todayEmphasis === "important-urgent"
      ? strings.todayImportantUrgent
      : todayEmphasis === "urgent"
        ? strings.todayUrgent
        : todayEmphasis === "important"
          ? strings.todayImportant
          : null;
  const isTerminalPresentation = task.status === "done" || task.status === "cancelled" ||
    inlineCompletionAcknowledged;
  const deferredLabel = isTerminalPresentation
    ? null
    : task.effectivelyDeferred === null
      ? strings.attentionUnavailable
      : task.effectivelyDeferred === true && task.status !== "someday"
        ? strings.deferredByHierarchy
        : null;
  const scheduled = formatDate(task.scheduledDate, locale);
  const isMissedPlanRoot = attentionTone === "missed-plan" && depth === 0;
  const accessibleTaskLabel = [
    task.title,
    task.delegatedDeadline ? strings.delegatedDeadline : null,
    task.delegatedDeadline || attentionTone === "missed-plan" ? task.projectTitle : null,
    isMissedPlanRoot && !isTerminalPresentation ? strings.missedPlans : null,
    isMissedPlanRoot && !isTerminalPresentation && scheduled ? `${strings.scheduled}: ${scheduled}` : null,
    todayEmphasisLabel,
    task.status === "someday" && !isTerminalPresentation ? strings.taskStatusLabels.someday : null,
    deferredLabel,
  ].filter(Boolean).join(" — ");
  const nextActionBadge = useNextActionBadge(task);
  const attachments = useMemo(
    () => extractPaperlessReferences(task.notes),
    [task.notes],
  );
  const notesWithoutAttachments = useMemo(
    () => markdownWithoutPaperlessReferences(task.notes),
    [task.notes],
  );
  const checklistProgress = useMemo(
    () => markdownChecklistProgress(task.notes),
    [task.notes],
  );
  const checklistProgressDescriptionId = useId();
  const rowError = errors[taskProp.id];
  // A missed plan outranks the Revisit section but still owes a reached revisit its decision.
  const showTodayRevisitActions =
    (attentionTone === "revisit" ||
      (attentionTone === "missed-plan" && !!attentionDate && timezoneLoaded &&
        isRevisitReached(task.revisitAt, attentionDate, householdTimezone, Date.now()))) &&
    depth === 0 &&
    task.kind === "action" &&
    task.status !== "done" &&
    task.status !== "cancelled";

  const organizeEnabled = organize?.enabled ?? false;
  const canInsertSuccessor = organizeEnabled && !isReference;
  const railActions = taskRailActions(task, showTodayRevisitActions);
  const isDragged = organize?.activeId === taskProp.id;
  const isMoving = organize?.pendingId === taskProp.id;
  // While dragging, the row itself previews the projected level so the drop
  // depth is obvious even before the insertion line is read.
  const dragDepthShift = isDragged ? (organize?.dragDepthDelta ?? 0) * INDENT_WIDTH : 0;

  // Keep the outline's row registry in sync: it is what turns the rendered
  // (and therefore currently *visible*, i.e. non-collapsed) tree into the
  // flat, ordered list a pointer drag projects against.
  const registerRow = organize?.registerRow;
  const parentTaskId = parentTask?.id ?? null;
  useEffect(() => {
    if (!registerRow) return undefined;
    const row = { taskId: taskProp.id, parentId: parentTaskId, depth };
    registerRow(taskProp.id, row, contentRef.current);
    return () => registerRow(taskProp.id, row, null);
  }, [registerRow, taskProp.id, parentTaskId, depth]);

  // A task dropped into this row while it was collapsed would be invisible
  // right after the move, so the outline asks the destination parent to
  // reveal its children (collapse state is scope-owned, see above).
  const expandRequest = organize?.expandRequest ?? null;
  useEffect(() => {
    if (expandRequest?.taskId === taskProp.id) setCollapsed(false);
  }, [expandRequest, taskProp.id, setCollapsed]);

  // Today has already compiled branch order across different original parents.
  // Full outlines still sort actual sibling groups by their stored positions.
  const children = task.children;
  // Compact presentation applies to every row below the outline's own
  // root; the root itself (depth 0) always stays full-featured.
  const isCompact = compactDescendants && depth > 0;
  const visibleChildren = compactDescendants
    ? children.filter((child) => !isEntirelyTerminal(child))
    : children;
  const hiddenTerminalChildren = compactDescendants
    ? children.filter(isEntirelyTerminal)
    : [];
  const [showHiddenTerminal, setShowHiddenTerminal] = useState(false);
  const isDone = task.status === "done" || inlineCompletionAcknowledged;
  const isCancelled = task.status === "cancelled";
  const overdue = isOverdue(task.dueDate, displayedStatus);
  const ownerMember =
    task.effectiveOwnerId === null
      ? null
      : members.find((m) => m.id === task.effectiveOwnerId) ?? null;
  const ownerLabel =
    task.effectiveOwnerId === null
      ? strings.sharedOwner
      : task.effectiveOwnerId === currentMemberId
        ? strings.me
        : ownerMember?.name ?? strings.unknownMember;
  const due = task.dueDate ? formatExactLocalDate(task.dueDate, locale) : null;
  const revisitAt =
    task.revisitAt && !showRevisitDate
      ? formatRevisitAt(task.revisitAt, locale, householdTimezone)
      : null;
  const projectDueRelative = task.projectDueDate
    ? formatRelativeDueDate(task.projectDueDate, new Date(), locale)
    : null;
  const projectDueExact = task.projectDueDate
    ? formatExactLocalDate(task.projectDueDate, locale)
    : null;
  const revisitRelative =
    showRevisitDate && task.revisitAt
      ? formatRelativeScheduleDate(
          calendarDateForInstant(task.revisitAt, householdTimezone) ?? task.revisitAt,
          (() => {
            const today = calendarDateForInstant(
              new Date().toISOString(),
              householdTimezone,
            );
            return today ? new Date(`${today}T12:00:00`) : new Date();
          })(),
          locale,
        )
      : null;
  const revisitExact =
    showRevisitDate && task.revisitAt
      ? formatRevisitAt(task.revisitAt, locale, householdTimezone)
      : null;

  const clearLongPress = useCallback(() => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  }, []);

  const {
    dragX,
    handlers: swipeHandlers,
    cancel: cancelSwipe,
  } = useHorizontalSwipe<HTMLDivElement>({
    disabled: busy || organize?.activeId != null || isReference,
    onPrimary: () => dispatch({
      type: "task.primaryAction",
      task: commandTask,
      // Primary swipe means "complete" for actionable tasks, but clarify for
      // captured tasks and reopen for terminal ones. Only completion uses the
      // inline acknowledgement.
      ...(task.status !== "captured" && task.status !== "done" && task.status !== "cancelled"
        ? { inlineCompletion: true }
        : {}),
    }),
    onDeepPrimary: () => scope.setOpenLifecycle(taskProp.id),
    onSecondary: () => scope.setOpenRail(taskProp.id),
    onRealDrag: clearLongPress,
  });
  // Only one swipe background may be visible at a time — mid-drag it
  // follows the live direction, and once a left-swipe has opened the chip
  // strip the red "more actions" background stays shown until the chips close.
  const showCompleteBg = !isReference && dragX > 0;
  const showCancelBg = !isReference && (dragX < 0 || chipsOpen);
  const lifecycleOpen = !isReference && scope.openLifecycleId === taskProp.id;
  // Live feedback that continuing the drag will open the status rail
  // instead of running the primary action, updated during the drag itself
  // (not just on release) so the switch is visible as it happens.
  const isDeepDrag = dragX >= DEEP_ACTION_THRESHOLD;
  const primarySwipeLabel = isDeepDrag
    ? strings.status
    : primaryActionBgLabel(task, strings);
  const swipeCoach = useSwipeCoach(
    `task:${task.id}`,
    !isReference && !busy && !chipsOpen,
  );

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (busy || organize?.activeId != null) return;
      swallowLongPressClick.current = false;
      // Long press is the touch shortcut into the same drag the visible
      // handle starts; the coordinates of the press become the drag origin.
      // Without structural editing there is nothing for it to start, and
      // arming it anyway would only cancel the swipe the user is making.
      if (!organizeEnabled) return;
      const { clientX, clientY } = e;
      longPressTimer.current = setTimeout(() => {
        cancelSwipe();
        swallowLongPressClick.current = true;
        organize?.beginLongPressDrag(task.id, clientX, clientY);
      }, LONG_PRESS_MS);
    },
    [busy, task.id, organize, organizeEnabled, cancelSwipe],
  );

  const runRailCommand = (action: RailAction) => {
    // Restore to a connected opener before the rail unmounts.
    kebabButtonRef.current?.focus();
    scope.setOpenRail(null);
    dispatch(action.command);
  };

  const [successorComposerOpen, setSuccessorComposerOpen] = useState(false);
  const openSuccessorComposer = () => {
    scope.setOpenRail(null);
    setSuccessorComposerOpen(true);
  };
  const closeSuccessorComposer = () => {
    setSuccessorComposerOpen(false);
    requestAnimationFrame(() => kebabButtonRef.current?.focus());
  };

  return (
    <>
    <li
      className={`task-row${isReference ? " task-row-reference" : ` task-row-surface-${displayedStatus}${todayEmphasis ? ` task-row-attention-${todayEmphasis}` : ""}`}`}
      style={{ listStyle: "none" }}
      data-workitem-id={taskProp.id}
      data-workitem-role="task"
    >
      <RowSwipeBackgrounds
        classPrefix="task-row"
        primaryLabel={primarySwipeLabel}
        primaryVisible={showCompleteBg}
        primaryVariantClass={isDeepDrag ? "complete deep" : "complete"}
        secondaryLabel={strings.moreActions}
        secondaryVisible={showCancelBg}
        secondaryVariantClass="cancel"
        coachAnimate={swipeCoach.animate}
      />
      <div
        ref={contentRef}
        className={`task-row-content${!isReference ? " has-owner" : ""}${isDragged ? " dragging" : ""}${isMoving ? " moving" : ""}${swipeCoach.animate ? " swipe-coach-preview" : ""}${isCompact ? " compact" : ""}`}
        style={
          dragX || dragDepthShift
            ? { transform: `translateX(${dragX + dragDepthShift}px)` }
            : undefined
        }
        onPointerDown={(event) => {
          if (swipeCoach.active && event.pointerType === "touch") {
            swipeCoach.dismiss();
          }
          swipeHandlers.onPointerDown(event);
          handlePointerDown(event);
        }}
        onPointerMove={swipeHandlers.onPointerMove}
        onPointerUp={(event) => {
          clearLongPress();
          swipeHandlers.onPointerUp(event);
        }}
        onPointerCancel={() => {
          clearLongPress();
          cancelSwipe();
        }}
        onClickCapture={(e) => {
          if ((e.target as Element).closest(".task-row-owner-avatar")) return;
          swipeHandlers.onClickCapture(e);
          if (!swallowLongPressClick.current) return;
          swallowLongPressClick.current = false;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {children.length > 0 ? (
          <button
            type="button"
            className="task-row-toggle"
            aria-expanded={!collapsed}
            aria-label={collapsed ? strings.expand : strings.collapse}
            onClick={() =>
              dispatch({ type: collapsed ? "outline.expand" : "outline.collapse", workItemId: taskProp.id })
            }
          >
            {collapsed ? "▸" : "▾"}
          </button>
        ) : null}
        <div className={`task-row-leading-controls${organizeEnabled ? " has-drag-handle" : ""}`}>
          {/*
            Hidden on coarse pointers (touch) via CSS only — see
            `.task-row-checkbox` in styles/index.css — since swiping/chips
            cover that role there. Kept for mouse/keyboard users, and the
            detail sheet's explicit Erledigen/Wieder-öffnen button (opened by
            tapping the row) remains a non-gesture path everywhere.
            References have no lifecycle affordance; their document icon is
            part of the material card instead.
          */}
          {!isReference ? (
            <button
              type="button"
              className={`task-row-checkbox${isDone ? " done" : ""}${isCancelled ? " cancelled" : ""}`}
              aria-label={isDone || isCancelled ? strings.reopen : strings.done}
              disabled={busy}
              onClick={() => dispatch({ type: "task.toggleDone", task: commandTask, inlineCompletion: true })}
            >
              {isDone ? "✓" : isCancelled ? "×" : ""}
            </button>
          ) : null}
          {organizeEnabled ? (
            // The one always-visible structural control per row: press and
            // drag it to move the task. Arrow keys move the task directly
            // while it has focus, without any pointer at all — a plain
            // click/tap does not open any separate mode.
            <button
              type="button"
              className="task-row-drag-handle"
              aria-label={`${strings.moveTask}: ${task.title}`}
              title={strings.moveTask}
              aria-busy={isMoving}
              disabled={outlineRefreshing}
              onPointerDown={(e) => {
                e.stopPropagation();
                organize?.beginDrag(taskProp.id, e.clientX, e.clientY);
              }}
              onClick={() => {
                // A real drag ends with a click on the handle; swallow it so
                // it has no further effect.
                organize?.consumeDragClick();
              }}
              onKeyDown={(e) => {
                const direction = KEY_DIRECTIONS[e.key];
                if (!direction) return;
                e.preventDefault();
                organize?.moveBy(taskProp.id, direction);
              }}
            >
              ⠿
            </button>
          ) : null}
        </div>
        <div className="task-row-main-wrap">
          {isReference ? (
            <MaterialCard
              task={task}
              keyboardNavigable
              inline
              registerWorkItem={false}
            />
          ) : (
            <button
              type="button"
              className="task-row-main"
              ref={mainButtonRef}
              aria-label={accessibleTaskLabel}
              aria-describedby={checklistProgress ? checklistProgressDescriptionId : undefined}
              disabled={outlineRefreshing}
              onClick={() => dispatch({ type: "task.open", taskId: task.id })}
            >
              <>
                <div className="task-row-header">
                  {isCompact ? null : (
                    <TaskCardTags
                      tags={task.effectiveTags}
                      contexts={task.effectiveContexts}
                    />
                  )}
                  <div className={`task-row-title${isDone ? " done" : ""}${isCancelled ? " cancelled" : ""}`}>
                    {task.title}
                    {todayEmphasisLabel ? (
                      <span className="task-row-emphasis-label">{todayEmphasisLabel}</span>
                    ) : null}
                    {task.discussionRequested ? <span className="workitem-discussion-indicator" aria-label={strings.discussionMarked} title={strings.discussionMarked}>◌</span> : null}
                    {task.blocked ? <span aria-label={strings.blockedBy}> 🔒</span> : null}
                    {task.reminders.length > 0 ? <span aria-label={strings.reminders}> 🔔</span> : null}
                  </div>
                </div>
                <div className="task-row-meta">
                  {task.delegatedDeadline ? (
                    <span className="task-row-meta-item">
                      {strings.delegatedDeadline}
                    </span>
                  ) : null}
                  {(task.delegatedDeadline || attentionTone === "missed-plan") && task.projectTitle ? (
                    <span className="task-row-meta-item">{task.projectTitle}</span>
                  ) : null}
                  {deferredLabel ? (
                    <span className="task-row-meta-item">
                      {deferredLabel}
                    </span>
                  ) : null}
                  {isCompact ? null : nextActionBadge ? (
                    <span
                      className={`task-row-meta-item task-row-next-action-badge task-row-next-action-${nextActionBadge}`}
                    >
                      {nextActionBadge === "canonical"
                        ? strings.nextActionBadgeCanonical
                        : nextActionBadge === "additional"
                          ? strings.nextActionBadgeAdditional
                          : strings.nextActionBadgeMarked}
                    </span>
                  ) : null}
                  {displayedStatus !== "actionable" ? (
                    <span className={`task-row-meta-item task-row-state task-row-state-${displayedStatus}`}>
                      {strings.taskStatusLabels[displayedStatus]}
                    </span>
                  ) : null}
                  {task.externalWait?.waitingFor?.trim() ? (
                    <span className="task-row-meta-item task-row-waiting">
                      {strings.waitingFor}: {task.externalWait.waitingFor.trim()}
                    </span>
                  ) : null}
                  {checklistProgress ? (
                    <span
                      className="task-row-meta-item task-row-checklist-progress"
                      title={strings.checklistProgress(checklistProgress.completed, checklistProgress.total)}
                    >
                      <span aria-hidden="true">✓{checklistProgress.completed}/{checklistProgress.total}</span>
                      <span id={checklistProgressDescriptionId} className="visually-hidden">
                        {strings.checklistProgress(checklistProgress.completed, checklistProgress.total)}
                      </span>
                    </span>
                  ) : null}
                  {task.dependencies
                    .filter((dependency) => !dependency.resolved)
                    .map((dependency) => (
                      <span className="task-row-meta-item" key={dependency.id}>
                        {strings.blockedBy}: {dependency.title ?? `#${dependency.dependsOnTaskId}`}
                      </span>
                    ))}
                  {due ? (
                    <span className={`task-row-meta-item${overdue ? " overdue" : ""}`}>
                      {strings.due}: {due}
                    </span>
                  ) : null}
                  {isCompact ? null : revisitAt ? (
                    <span className="task-row-meta-item">
                      {strings.revisitDate}: {revisitAt}
                    </span>
                  ) : null}
                  {isCompact ? null : scheduled ? (
                    <span className="task-row-meta-item">
                      {strings.scheduled}: {scheduled}
                    </span>
                  ) : null}
                  {isCompact ? null : revisitRelative && revisitExact ? (
                    <span
                      className="task-row-meta-item"
                      title={`${strings.revisitDate}: ${revisitExact}`}
                      aria-label={`${strings.revisitDate}: ${revisitRelative} (${revisitExact})`}
                    >
                      {strings.revisitDate}: {revisitRelative}
                    </span>
                  ) : null}
                  {isCompact ? null : projectDueRelative && projectDueExact ? (
                    <span
                      className="task-row-meta-item task-row-project-due"
                      title={`${strings.projectDue}: ${projectDueExact}`}
                      aria-label={`${strings.projectDue}: ${projectDueRelative} (${projectDueExact})`}
                    >
                      {strings.projectDue}: {projectDueRelative}
                    </span>
                  ) : null}
                  {children.length ? (
                    <span className="task-row-meta-item">
                      {children.filter((c) => c.status === "done" || c.status === "cancelled").length}/{children.length}
                    </span>
                  ) : null}
                </div>
                {isCompact ? null : attachments[0] ? (
                  <TaskRowAttachmentPreview
                    key={attachments[0].id}
                    attachment={attachments[0]}
                    count={attachments.length}
                  />
                ) : null}
              </>
            </button>
          )}
          {!isReference && (isCompact
            ? null
            : notesWithoutAttachments
              ? <NotesTail value={notesWithoutAttachments} onOpen={() => dispatch({ type: "task.open", taskId: task.id })} />
              : null)}
        </div>
        {!isReference ? (
          <button
            type="button"
            className="task-row-owner-avatar"
            aria-label={task.effectiveOwnerId === null ? strings.chooseSharedTaskOwner : `${strings.assign}: ${ownerLabel}`}
            title={ownerLabel}
            disabled={busy}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => { event.stopPropagation(); dispatch({ type: "task.assignOwner", taskId: task.id }); }}
          >
            <MemberAvatar member={ownerMember} placeholder={task.effectiveOwnerId === null ? "shared" : undefined} size={isCompact ? "xs" : "sm"} />
          </button>
        ) : null}
        <RowKebabButton
          classPrefix="task-row"
          open={chipsOpen}
          disabled={busy}
          buttonRef={kebabButtonRef}
          onToggle={() =>
            scope.setOpenRail(chipsOpen ? null : taskProp.id)
          }
        />
      </div>
      {taskActions.pendingMessages.get(task.id) ? (
        <p role="status" className="task-row-pending">{taskActions.pendingMessages.get(task.id)}</p>
      ) : null}
      {inlineCompletionAcknowledged ? (
        <span role="status" className="visually-hidden">
          {task.repeatAfterDays !== null
            ? strings.taskOccurrenceConfirmed(task.title)
            : strings.taskCompletionConfirmed(task.title)}
        </span>
      ) : null}
      {!isReference && swipeCoach.active ? (
        <SwipeCoachHint primaryAction={primarySwipeLabel} onDismiss={swipeCoach.dismiss} />
      ) : null}

      {chipsOpen && (railActions.length > 0 || !canInsertSuccessor) ? (
        <WorkItemActionRail
          kind="task"
          disabled={busy}
          groupLabel={strings.moreActions}
          emptyLabel={strings.railEmpty}
          actions={railActions.map((action) => ({
            id: action.intent,
            label: strings.railLabels[action.intent],
            accessibleLabel: strings.railAccessibleLabels[action.intent],
            prominent: action.prominent ?? false,
            onSelect: () => runRailCommand(action),
          }))}
        />
      ) : null}
      {chipsOpen && canInsertSuccessor ? (
        <div className="task-row-insert-successor-action">
          <button
            type="button"
            aria-label={strings.insertSuccessorLabel}
            disabled={busy}
            onClick={openSuccessorComposer}
          >
            <span aria-hidden="true">+</span>
            {strings.insertSuccessorLabel}
          </button>
        </div>
      ) : null}
      {lifecycleOpen ? (
        <div className="task-row-lifecycle" role="group" aria-label={strings.status}>
          {(["captured", "actionable", "someday", "done", "cancelled"] as const).map((status) => (
            <button
              key={status}
              type="button"
              className="btn btn-sm"
              disabled={busy || task.status === status}
              aria-current={task.status === status ? "true" : undefined}
              onClick={() => {
                scope.setOpenLifecycle(null);
                dispatch({ type: "task.setStatus", task: commandTask, status });
              }}
            >
              {strings.taskStatusLabels[status]}
            </button>
          ))}
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => {
              scope.setOpenLifecycle(null);
              dispatch({ type: "task.waitingLifecycle", taskId: task.id });
            }}
          >
            {task.externalWait ? strings.followUp : strings.waiting}
          </button>
        </div>
      ) : null}

      {rowError ? (
        <RowErrorBanner
          classPrefix="task-row"
          headline={strings.error}
          message={rowError}
          onClose={() => clearError(task.id)}
        />
      ) : null}

      {!collapsed && (visibleChildren.length > 0 || hiddenTerminalChildren.length > 0) ? (
        <ul className="task-row-children">
          {visibleChildren.map((child) => (
            <TaskRow
              key={child.id}
              task={child}
              parentTask={task}
              depth={depth + 1}
              compactDescendants={compactDescendants}
              {...(commandTasks ? { commandTasks } : {})}
              {...(attentionTone ? { attentionTone } : {})}
              {...(attentionDate ? { attentionDate } : {})}
            />
          ))}
          {hiddenTerminalChildren.length > 0 && showHiddenTerminal
            ? hiddenTerminalChildren.map((child) => (
                <TaskRow
                  key={child.id}
                  task={child}
                  parentTask={task}
                  depth={depth + 1}
                  compactDescendants={compactDescendants}
                  {...(commandTasks ? { commandTasks } : {})}
                  {...(attentionTone ? { attentionTone } : {})}
                  {...(attentionDate ? { attentionDate } : {})}
                />
              ))
            : null}
          {hiddenTerminalChildren.length > 0 ? (
            <li className="task-row-terminal-summary" style={{ listStyle: "none" }}>
              <button
                type="button"
                className="task-row-terminal-toggle"
                onClick={() => setShowHiddenTerminal((value) => !value)}
              >
                {showHiddenTerminal
                  ? strings.hideCompletedDescendants(hiddenTerminalChildren.length)
                  : strings.showCompletedDescendants(hiddenTerminalChildren.length)}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
    {canInsertSuccessor && successorComposerOpen ? (
      <li className="task-row-successor-slot" style={{ listStyle: "none" }}>
        <InlineSuccessorComposer
          predecessorId={task.id}
          onCancel={closeSuccessorComposer}
          onCreated={closeSuccessorComposer}
        />
      </li>
    ) : null}
    </>
  );
}
