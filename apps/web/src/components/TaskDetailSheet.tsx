import { NotesAppend } from "./NotesAppend";
import {
  useEffect,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useBeforeUnload, useBlocker } from "react-router-dom";
import type { Task } from "@machbar/shared";
import { taskStatuses } from "@machbar/shared";
import { api } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { useIdentity } from "../lib/identity";
import { useRefresh } from "../lib/refresh";
import { ChildPolicyOwnerProvider, useChildPolicyOwner, useTaskActions, useTaskCommandEligibility } from "../lib/useTaskActions";
import { useWorkItemCommands } from "../lib/useWorkItemCommands";
import { useTaskWorkflow } from "../lib/taskWorkflowContext";
import { useTaskDetail } from "../lib/taskDetailContext";
import { WorkItemBreadcrumbs } from "./WorkItemBreadcrumbs";
import { useStrings } from "../lib/strings";
import { ExternalRefBadge } from "./ExternalRefBadge";
import { formatDateTime } from "../lib/format";
import { formatExactLocalDate } from "../lib/relativeDate";
import { isCapturedInboxItem } from "../lib/taskHelpers";
import { BottomSheet } from "./BottomSheet";
import { LoadingState, ErrorState } from "./AsyncStates";
import { StatusBadge } from "./StatusBadge";
import { DetailPropertyPill } from "./DetailPropertyPill";
import { ChildPolicyPrompt } from "./ChildPolicyPrompt";
import { ConfirmDeleteSheet } from "./ConfirmDeleteSheet";
import { WorkItemInlineError } from "./WorkItemInlineError";
import { MemberLabel } from "./MemberAvatar";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";
import { DetailNotesPreview } from "./DetailNotesPreview";
import { NativeShareButton } from "./NativeShareButton";
import { CalendarExportButton } from "./CalendarExportButton";
import { IconActionButton, IconActionGlyph } from "./IconActionButton";
import { serializeTaskForShare } from "../lib/shareText";
import { buildTaskShareUrl } from "../lib/shareUrls";
import { RecentActivity } from "./RecentActivity";
import { useLocale } from "../lib/locale";
import {
  isReadAccessError,
  isStaleWriteConflict,
  localizedErrorMessage,
} from "../lib/errorMessage";
import {
  sortDependencies,
} from "../lib/sortOrder";
import { recordRecentlyViewed } from "../lib/recentlyViewed";
import {
  containsPaperlessReference,
  extractPaperlessReferences,
} from "../lib/paperlessAttachments";
import { appendTextBlock } from "../lib/shareTarget";
import { MarkdownAttachmentSheet } from "./MarkdownAttachmentSheet";
import { PaperlessAttachmentStrip } from "./PaperlessAttachmentStrip";
import { SepaTransferMaterial, type SepaTransferEditorHandle } from "./SepaTransferMaterial";
import { WorkItemDetailDisclosure } from "./WorkItemDetailSection";
import { AcceptanceCriteriaEditor } from "./AcceptanceCriteriaEditor";
import { DetailActionMenu } from "./DetailActionMenu";
import { formatReminderSummary } from "../lib/reminderLabels";
import { parseReferenceContent } from "../lib/referenceContent";
import {
  useTaskDetailEditingSession,
  type TaskDetailEditReceipt,
} from "../lib/taskDetailEditingSession";

/** The subset of task fields edited as free-text drafts in this sheet. */
interface TextFieldsSnapshot {
  title: string;
  notes: string;
}

type PaymentExit = {
  kind: "action";
  run: (receipt?: TaskDetailEditReceipt) => void;
  requiresReceipt?: boolean;
  preserveText?: boolean;
  cancel?: () => void;
} | { kind: "navigation" };

type ClassificationIntent = Readonly<{
  id: symbol;
  task: Task;
  status: "actionable" | "someday";
  revision: number;
  sessionId: symbol;
  openingId: number;
}>;

function DetailExitGuard({
  editor,
  textDirty,
  textRetired,
  textSaving,
  saveText,
  discardText,
  pending,
  setPending,
  finish,
}: {
  editor: SepaTransferEditorHandle | null;
  textDirty: boolean;
  textRetired: boolean;
  textSaving: boolean;
  saveText: () => Promise<{ saved: boolean; receipt?: TaskDetailEditReceipt }>;
  discardText: () => void;
  pending: PaymentExit | null;
  setPending: (pending: PaymentExit | null) => void;
  finish: (pending: PaymentExit) => void;
}) {
  const strings = useStrings();
  const blocker = useBlocker(!!editor?.dirty || !!editor?.saving || textDirty || textSaving);
  const [savingExit, setSavingExit] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useBeforeUnload((event) => {
    if (editor?.dirty || editor?.saving || textDirty || textSaving) event.preventDefault();
  });
  useEffect(() => {
    if (blocker.state === "blocked" && !pending && !textRetired) setPending({ kind: "navigation" });
  }, [blocker.state, textRetired, pending, setPending, textDirty, textSaving]);
  const cancelExit = () => {
    setSaveFailed(false);
    if (pending?.kind === "action") pending.cancel?.();
    setPending(null);
    if (blocker.state === "blocked") blocker.reset();
  };
  const stay = () => {
    if (savingExit || editor?.saving || textSaving) return;
    cancelExit();
  };
  // A denied write retires the decision even though the task stays readable.
  useLayoutEffect(() => {
    if (textRetired && pending) cancelExit();
  }, [textRetired, pending]);
  const proceed = (receipt?: TaskDetailEditReceipt) => {
    if (!pending) return;
    if (pending.kind === "navigation" && blocker.state === "blocked") {
      blocker.proceed();
      finish(pending);
    } else {
      if (blocker.state === "blocked") blocker.reset();
      if (pending.kind === "action") finish({ ...pending, run: () => pending.run(receipt) });
    }
  };
  if (!pending) return null;
  const preserveText = pending.kind === "action" && pending.preserveText;
  const paymentOnly = (preserveText || (!textDirty && !textSaving)) && (editor?.dirty || editor?.saving);
  return (
    <BottomSheet title={strings.discard} initialFocus="first-control" stackPriority={3} onClose={stay}>
      <p>{paymentOnly ? strings.sepaExitWarning : strings.detailExitWarning}</p>
      {saveFailed ? <p role="alert">{paymentOnly ? strings.sepaExitSaveFailed : strings.detailExitSaveFailed}</p> : null}
      <div className="row">
        <button type="button" className="btn" disabled={savingExit || !!editor?.saving || textSaving} onClick={stay}>{strings.cancel}</button>
        <button type="button" className="btn" disabled={savingExit || !!editor?.saving || textSaving} onClick={() => {
          if (!preserveText) discardText();
          editor?.discard();
          proceed();
        }}>{strings.discard}</button>
        <button type="button" className="btn btn-primary" disabled={savingExit || !!editor?.saving || textSaving} onClick={() => {
          setSavingExit(true);
          setSaveFailed(false);
          const saveTextAndPayment = async (): Promise<{ saved: boolean; receipt?: TaskDetailEditReceipt }> => {
            let latest: TaskDetailEditReceipt | undefined;
            if (textDirty && !preserveText) {
              const textResult = await saveText();
              if (!textResult.saved) return { saved: false };
              latest = textResult.receipt;
            }
            if (editor?.dirty) {
              const paymentResult = await editor.save();
              if (!paymentResult.saved) return { saved: false };
              latest = paymentResult.receipt ?? latest;
            } else if (editor && !editor.retired && editor.lastSavedReceipt !== undefined) {
              latest = editor.lastSavedReceipt;
            }
            return latest ? { saved: true, receipt: latest } : { saved: true };
          };
          void saveTextAndPayment().catch((): { saved: boolean; receipt?: TaskDetailEditReceipt } => ({ saved: false })).then((result) => {
            if (!mounted.current) return;
            if (result.saved && pending?.kind === "action" &&
              pending.requiresReceipt && result.receipt === undefined) {
              setSaveFailed(true);
              return;
            }
            if (result.saved) proceed(result.receipt);
            else setSaveFailed(true);
          }).finally(() => { if (mounted.current) setSavingExit(false); });
        }}>{strings.save}</button>
      </div>
    </BottomSheet>
  );
}

function textFieldsSnapshot(task: Task): TextFieldsSnapshot {
  return {
    title: task.title,
    notes: task.notes ?? "",
  };
}

/**
 * The document-like view of one work item: what it is (title), the small set
 * of scalar properties it currently has, and its actual content (notes,
 * subtasks, dependencies, history).
 *
 * This sheet owns no scalar-property editor. Every scalar property renders as
 * a compact value that dispatches its canonical semantic command
 * (`task.plan`, `task.assignOwner`, `task.waitingLifecycle`, …), which
 * `useWorkItemCommands()` routes into the one focused workflow that also
 * serves the fixed row rail (`Später`/`Struktur`), the keyboard, and
 * Review's repairs. Set values have direct editors; unset optional properties
 * live in the summary's More options menu. Tags, places and waiting stay one tap away.
 * The header action menu owns uncommon commands, sharing and attachments.
 *
 * What remains here is genuinely document-shaped and has no other home:
 * authored text (title/notes, with explicit Edit/Save/Cancel), the subtask
 * and dependency collections, activity/recurrence history, and permanent
 * deletion.
 */
export function TaskDetailSheet() {
  const { detailOpeningId, detail } = useTaskWorkflow();
  const { retireOwnedDecision } = useTaskActions();
  const owner = useMemo(() => Symbol("detail-child-policy"), [detailOpeningId, detail?.taskId]);
  useLayoutEffect(() => () => retireOwnedDecision(owner), [owner, retireOwnedDecision]);
  return (
    <ChildPolicyOwnerProvider owner={owner}>
      <TaskDetailSheetContent />
    </ChildPolicyOwnerProvider>
  );
}

function TaskDetailSheetContent() {
  const strings = useStrings();
  const { locale } = useLocale();
  const { openTaskId, queueActive, focusField, clearFocusField, advanceQueue, close, openRelated } = useTaskDetail();
  const { bump } = useRefresh();
  const { members, currentMemberId } = useIdentity();
  const dispatch = useWorkItemCommands();
  const taskWorkflow = useTaskWorkflow();
  const [paymentEditor, setPaymentEditor] = useState<SepaTransferEditorHandle | null>(null);
  const paymentEditorRef = useRef<SepaTransferEditorHandle | null>(null);
  const classificationIntentRef = useRef<ClassificationIntent | null>(null);
  const detailEditSessionRef = useRef<ReturnType<typeof useTaskDetailEditingSession> | null>(null);
  const textDirtyRef = useRef(false);
  const textSavingRef = useRef(false);
  const classificationBusyRef = useRef(false);
  const titleDraftCapturedValueRef = useRef<string | null>(null);
  const notesDraftCapturedValueRef = useRef<string | null>(null);
  const [paymentExit, setPaymentExit] = useState<PaymentExit | null>(null);
  const paymentExitRef = useRef<PaymentExit | null>(null);
  const setPendingPaymentExit = useCallback((pending: PaymentExit | null) => {
    paymentExitRef.current = pending;
    setPaymentExit(pending);
  }, []);
  const onPaymentEditorChange = useCallback((editor: SepaTransferEditorHandle | null) => {
    paymentEditorRef.current = editor;
    setPaymentEditor(editor);
  }, []);
  useLayoutEffect(() => taskWorkflow.registerDetailExitGuard((continuation, preserveText) => {
    if (paymentExitRef.current) return;
    if (paymentEditorRef.current?.dirty || paymentEditorRef.current?.saving ||
      (textDirtyRef.current && !preserveText) || textSavingRef.current) {
      const intent = classificationIntentRef.current;
      setPendingPaymentExit({
        kind: "action",
        preserveText: !!preserveText,
        requiresReceipt: intent !== null,
        run: (receipt) => {
          if (intent && receipt) {
            if (classificationIntentRef.current?.id !== intent.id ||
              receipt.sessionId !== intent.sessionId || receipt.taskId !== intent.task.id ||
              receipt.openingId !== intent.openingId ||
              (receipt.expectedRevision !== intent.revision && receipt.revision !== intent.revision)) return;
            classificationIntentRef.current = { ...intent, revision: receipt.revision };
          }
          continuation();
        },
        cancel: () => {
          if (intent && classificationIntentRef.current?.id === intent.id) classificationIntentRef.current = null;
        },
      });
    } else {
      continuation();
    }
  }), [taskWorkflow.registerDetailExitGuard, setPendingPaymentExit]);
  const finishPaymentExit = (pending: PaymentExit) => {
    paymentEditorRef.current = null;
    setPendingPaymentExit(null);
    if (pending.kind === "action") pending.run();
  };
  useLayoutEffect(() => {
    classificationIntentRef.current = null;
    setPendingPaymentExit(null);
  }, [openTaskId, taskWorkflow.detailOpeningId, setPendingPaymentExit]);
  const workflowKind = taskWorkflow.current?.kind ?? null;
  const readOnlyInspection = taskWorkflow.detailMode === "prerequisite";
  const dispatchCommand = (...args: Parameters<typeof dispatch>) => {
    if (readOnlyInspection) return;
    return dispatch(...args);
  };
  const [titleDraft, setTitleDraft] = useState("");
  const [notesDraft, setNotesDraft] = useState("");
  const [textFieldsBaseline, setTextFieldsBaseline] = useState<TextFieldsSnapshot | null>(null);
  const [savingTextFields, setSavingTextFields] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const textConflictsRef = useRef<{ title: symbol | null; notes: symbol | null }>({ title: null, notes: null });
  const [criteriaError, setCriteriaError] = useState<string | null>(null);
  const [titleEditing, setTitleEditing] = useState(false);
  const [notesEditing, setNotesEditing] = useState(false);
  const [appendHeader, setAppendHeader] = useState<HTMLElement | null>(null);
  const [attachmentOpening, setAttachmentOpening] = useState<{
    taskId: number;
    openingId: number | null;
    memberId: number | null;
  } | null>(null);
  const [lifecycleOpen, setLifecycleOpen] = useState(false);
  const statusActionsId = useId();
  const [deleting, setDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [makeActionBusy, setMakeActionBusy] = useState(false);
  const [makeActionError, setMakeActionError] = useState<string | null>(null);
  const [classificationBusy, setClassificationBusy] = useState(false);
  const titleFieldRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const splitShortcutRef = useRef<HTMLButtonElement>(null);
  const splitShortcutTaskIdRef = useRef<number | null>(null);
  const workflowOpenerRef = useRef<HTMLElement | null>(null);
  const previousWorkflowOpeningIdRef = useRef(taskWorkflow.currentOpeningId);
  const notesRef = useRef<MarkdownEditorHandle>(null);
  const dependenciesFieldRef = useRef<HTMLDivElement>(null);
  const lastLoadedTaskIdRef = useRef<number | null>(null);
  const previousWorkflowKindRef = useRef(workflowKind);
  const currentDetailOpeningRef = useRef(taskWorkflow.detailOpeningId);
  currentDetailOpeningRef.current = taskWorkflow.detailOpeningId;
  const currentMemberIdRef = useRef(currentMemberId);
  currentMemberIdRef.current = currentMemberId;
  const currentTaskIdRef = useRef(openTaskId);
  currentTaskIdRef.current = openTaskId;
  const taskActions = useTaskActions();
  const commandEligibility = useTaskCommandEligibility();
  const decisionOwner = useChildPolicyOwner();

  const {
    data: taskRead,
    loading,
    refreshing,
    error,
    refreshError,
    reload,
  } = useAsync(
    async (signal) => {
      if (!openTaskId) return null;
      const retiredSession = detailEditSessionRef.current;
      const recoveredSessionId = retiredSession?.retired ? retiredSession.sessionId : null;
      const textConflicts = { ...textConflictsRef.current };
      try {
        const task = await api.getTask(openTaskId);
        return { task, recoveredSessionId, textConflicts };
      } catch (cause) {
        const session = detailEditSessionRef.current;
        const sessionId = session?.sessionId;
        if (!signal.aborted && isReadAccessError(cause) &&
          currentTaskIdRef.current === openTaskId &&
          currentDetailOpeningRef.current === taskWorkflow.detailOpeningId &&
          currentMemberIdRef.current === currentMemberId) {
          if (sessionId) session?.retire(sessionId);
          if (decisionOwner) taskActions.retireOwnedDecision(decisionOwner);
        }
        throw cause;
      }
    },
    [openTaskId, taskWorkflow.detailOpeningId, currentMemberId],
    openTaskId !== null ? { type: "task", taskId: openTaskId } : undefined,
  );
  const task = taskRead?.task ?? null;
  const loadedTask = task;
  const detailEditSession = useTaskDetailEditingSession({
    taskId: openTaskId,
    openingId: taskWorkflow.detailOpeningId ?? 0,
    memberId: currentMemberId,
    readRevision: task?.id === openTaskId ? task.revision : null,
    recoveredSessionId: taskRead?.recoveredSessionId ?? null,
  });
  detailEditSessionRef.current = detailEditSession;
  const currentTaskRef = useRef(task);
  currentTaskRef.current = task;
  // A denied read clears the canonical task. Retiring the pending exit also
  // unmounts its guard, which drops a blocked navigation and ignores late saves.
  useLayoutEffect(() => {
    if (task) return;
    classificationIntentRef.current = null;
    setPendingPaymentExit(null);
  }, [task, setPendingPaymentExit]);
  const contentOpeningRef = useRef(0);
  useEffect(() => {
    contentOpeningRef.current += 1;
    textConflictsRef.current = { title: null, notes: null };
    setSavingTextFields(false);
    setClassificationBusy(false);
    setCriteriaError(null);
    return () => { contentOpeningRef.current += 1; };
  }, [openTaskId, taskWorkflow.detailOpeningId]);

  // Recency is a soft ranking boost for search/pickers, not domain state —
  // record it once per genuine open, not on every re-render/reload.
  useEffect(() => {
    if (openTaskId) recordRecentlyViewed("task", openTaskId);
  }, [openTaskId]);
  const {
    data: recurrenceHistory,
    loading: recurrenceHistoryLoading,
    error: recurrenceHistoryError,
    reload: reloadRecurrenceHistory,
  } = useAsync(
    () =>
      openTaskId
        ? typeof api.getTaskRecurrenceHistory === "function"
          ? api.getTaskRecurrenceHistory(openTaskId)
          : Promise.resolve({
              summary: {
                hitCount: 0,
                missCount: 0,
                totalCount: 0,
                hitRate: null,
              },
              occurrences: [],
            })
        : Promise.resolve(null),
    [openTaskId, task?.revision],
    openTaskId !== null ? { type: "task", taskId: openTaskId } : undefined,
  );

  // Resets the drafts (and the dirty-check baseline) whenever a *different*
  // task is opened, or whenever this task's data arrives from the server and
  // the user has no unsaved edits. A background reload triggered while the
  // user is mid-edit (e.g. another patch on this task, or an unrelated
  // refresh elsewhere in the app) must never clobber in-progress typing, so
  // it is skipped whenever the current drafts still differ from the last
  // known-saved baseline.
  useEffect(() => {
    if (!loadedTask) {
      lastLoadedTaskIdRef.current = null;
      setTextFieldsBaseline(null);
      setTitleDraft("");
      setNotesDraft("");
      setTitleEditing(false);
      setNotesEditing(false);
      setAttachmentOpening(null);
      setLifecycleOpen(false);
      setConfirmingDelete(false);
      return;
    }
    const nextBaseline = textFieldsSnapshot(loadedTask);
    const isNewTask = lastLoadedTaskIdRef.current !== loadedTask.id;
    if (isNewTask) {
      splitShortcutTaskIdRef.current = null;
      setSaveError(null);
      setTitleEditing(false);
      setNotesEditing(false);
      setAttachmentOpening(null);
      setLifecycleOpen(false);
      setDeleting(false);
    }
    const hasUnsavedEdits =
      !isNewTask &&
      textFieldsBaseline !== null &&
      (titleDraft !== textFieldsBaseline.title ||
        notesDraft !== textFieldsBaseline.notes);

    if (!isNewTask && textFieldsBaseline !== null) {
      if (titleEditing && titleDraft === textFieldsBaseline.title &&
        titleDraftCapturedValueRef.current === textFieldsBaseline.title &&
        !detailEditSession.isDraftConflicted("title") &&
        detailEditSession.rebaseDraftToRead("title", { title: nextBaseline.title })) {
        titleDraftCapturedValueRef.current = nextBaseline.title;
      }
      if (notesEditing && notesDraft === textFieldsBaseline.notes &&
        notesDraftCapturedValueRef.current === textFieldsBaseline.notes &&
        !detailEditSession.isDraftConflicted("notes") &&
        detailEditSession.rebaseDraftToRead("notes", { notes: nextBaseline.notes })) {
        notesDraftCapturedValueRef.current = nextBaseline.notes;
      }
    }

    if (hasUnsavedEdits && textFieldsBaseline !== null) {
      const previousBaseline = textFieldsBaseline;
      setTitleDraft((current) =>
        current === previousBaseline.title ? nextBaseline.title : current,
      );
      setNotesDraft((current) =>
        current === previousBaseline.notes ? nextBaseline.notes : current,
      );
      setTextFieldsBaseline(nextBaseline);
    } else {
      setTitleDraft(nextBaseline.title);
      setNotesDraft(nextBaseline.notes);
      setTextFieldsBaseline(nextBaseline);
    }
    lastLoadedTaskIdRef.current = loadedTask.id;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedTask]);

  useEffect(() => {
    if (!detailEditSession.retired) return;
    setSavingTextFields(false);
    setTitleDraft(currentTaskRef.current?.title ?? "");
    setNotesDraft(currentTaskRef.current?.notes ?? "");
    titleDraftCapturedValueRef.current = null;
    notesDraftCapturedValueRef.current = null;
    setTitleEditing(false);
    setNotesEditing(false);
    setTextFieldsBaseline(currentTaskRef.current ? textFieldsSnapshot(currentTaskRef.current) : null);
  }, [detailEditSession.retired]);

  // A focused workflow launched from here commits against the same task, so
  // its scalar values are stale once it closes.
  useEffect(() => {
    if (workflowKind === null && lastLoadedTaskIdRef.current !== null) reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflowKind]);

  useEffect(() => {
    if (workflowKind === null && splitShortcutTaskIdRef.current !== null && splitShortcutTaskIdRef.current === openTaskId) {
      // The first batch classifies the capture, removing its shortcut.
      if (!splitShortcutRef.current) {
        splitShortcutTaskIdRef.current = null;
        titleFieldRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
      }
    }
  }, [workflowKind, loadedTask, openTaskId]);

  // Focus hints only address this sheet's own document content; scalar
  // properties are reached through their semantic command instead.
  useEffect(() => {
    if (!task || !focusField) return;
    if (focusField === "title" && !titleEditing) {
      if (!detailEditSession.begin("title", { title: task.title })) {
        clearFocusField();
        return;
      }
      titleDraftCapturedValueRef.current = task.title;
      setTitleEditing(true);
      return;
    }
    if (focusField === "notes" && !notesEditing) {
      if (!detailEditSession.begin("notes", { notes: task.notes ?? "" })) {
        clearFocusField();
        return;
      }
      notesDraftCapturedValueRef.current = task.notes ?? "";
      setNotesEditing(true);
      return;
    }
    if (focusField === "attachment") {
      setAttachmentOpening({ taskId: task.id, openingId: taskWorkflow.detailOpeningId, memberId: currentMemberId });
      clearFocusField();
      return;
    }
    if (focusField === "dependencies") {
      dispatchCommand({ type: "task.plan", taskId: task.id, target: "dependencies" });
      clearFocusField();
      return;
    }
    const scrollTarget =
      focusField === "title"
        ? titleFieldRef.current
        : focusField === "notes"
          ? notesRef.current
          : dependenciesFieldRef.current;
    const focusTarget =
      focusField === "title"
        ? titleInputRef.current
        : focusField === "notes"
          ? notesRef.current
          : null;
    if (scrollTarget) {
      if (typeof scrollTarget.scrollIntoView === "function") {
        scrollTarget.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      focusTarget?.focus();
    }
    clearFocusField();
  }, [
    task,
    focusField,
    clearFocusField,
    notesEditing,
    titleEditing,
    dispatch,
    detailEditSession.begin,
  ]);

  useEffect(() => {
    if (
      previousWorkflowOpeningIdRef.current !== null &&
      taskWorkflow.currentOpeningId === null &&
      workflowOpenerRef.current?.isConnected
    ) {
      workflowOpenerRef.current.focus();
    }
    previousWorkflowOpeningIdRef.current = taskWorkflow.currentOpeningId;
  }, [taskWorkflow.currentOpeningId]);

  useEffect(() => {
    if (
      previousWorkflowKindRef.current !== null &&
      workflowKind === null &&
      workflowOpenerRef.current?.isConnected
    ) {
      workflowOpenerRef.current.focus();
    }
    previousWorkflowKindRef.current = workflowKind;
  }, [workflowKind]);

  if (openTaskId === null) {
    textDirtyRef.current = false;
    textSavingRef.current = false;
    return null;
  }

  const titleIsValid = titleDraft.trim().length > 0;
  const titleDirty =
    textFieldsBaseline !== null && titleDraft !== textFieldsBaseline.title;
  const notesDirty =
    textFieldsBaseline !== null && notesDraft !== textFieldsBaseline.notes;
  const contentDirty = titleDirty || notesDirty;
  textDirtyRef.current = (titleEditing || notesEditing) && contentDirty && !savingTextFields;
  textSavingRef.current = savingTextFields;
  classificationBusyRef.current = classificationBusy;
  const textConflictState = (field: "title" | "notes") => {
    if (!detailEditSession.isDraftConflicted(field)) return null;
    const token = textConflictsRef.current[field];
    const captured = field === "title" ? titleDraftCapturedValueRef.current : notesDraftCapturedValueRef.current;
    if (!token || taskRead?.textConflicts[field] !== token || !task ||
      task.revision <= (detailEditSession.revisionForDraft(field) ?? task.revision)) return "unavailable";
    return task[field] === captured ? "compatible" : "changed";
  };

  // All authored-text callbacks use the same live query comparison. A confirmed
  // write can still populate its draft if refresh failed, but can never replace
  // a newer detail snapshot that arrived while another read was pending.
  const newerQueryText = (updated: Task): TextFieldsSnapshot | null => {
    const latest = currentTaskRef.current;
    return latest?.id === updated.id && latest.revision > updated.revision
      ? textFieldsSnapshot(latest) : null;
  };

  const saveContentField = async (
    field: "title" | "notes",
    checklistValue?: string,
  ): Promise<TaskDetailEditReceipt | null> => {
    if (!task || savingTextFields) return null;
    if (detailEditSession.retired) return null;
    if (checklistValue !== undefined && (readOnlyInspection || notesDraft !== task.notes)) return null;
    const owner = checklistValue !== undefined ? "checklist" : field;
    if (detailEditSession.isDraftConflicted(owner)) {
      if (checklistValue !== undefined || textConflictState(field) !== "compatible" ||
        !detailEditSession.rebaseDraftToRead(owner)) return null;
    }
    const value = field === "title" ? titleDraft.trim() : checklistValue ?? notesDraft;
    if (field === "title" && !value) return null;
    const dirty = checklistValue !== undefined || (field === "title" ? titleDirty : notesDirty);
    if (!dirty) return detailEditSession.lastReceipt(field) ?? null;
    if (checklistValue !== undefined && !detailEditSession.begin(owner, { notes: task.notes })) return null;
    const sessionId = detailEditSession.sessionId;
    if (!sessionId) return null;
    const capturedValue = checklistValue !== undefined ? task.notes : field === "title"
      ? titleDraftCapturedValueRef.current
      : notesDraftCapturedValueRef.current;
    const remoteFieldUnchanged = capturedValue !== null &&
      task[field] === capturedValue;
    const explicitRevision = remoteFieldUnchanged ? task.revision : undefined;
    setSavingTextFields(true);
    setSaveError(null);
    try {
      const result = await detailEditSession.commit(owner, (expectedRevision) =>
        taskActions.update({ ...task, revision: expectedRevision }, { [field]: value }, true),
        (updated) => updated[field] === value,
        explicitRevision,
        (owner, baseline, updated) => {
          if (!baseline || typeof baseline !== "object") return false;
          const snapshot = baseline as { title?: string; notes?: string; sepaTransfer?: Task["sepaTransfer"] };
          if (owner === "title" && typeof snapshot.title === "string") return updated.title === snapshot.title;
          if (owner === "notes" && typeof snapshot.notes === "string") return updated.notes === snapshot.notes;
          if (owner === "sepa") return JSON.stringify(updated.sepaTransfer) === JSON.stringify(snapshot.sepaTransfer);
          return false;
        },
      );
      if ((result.kind !== "committed" && result.kind !== "unchanged") || result.receipt.sessionId !== sessionId ||
        detailEditSessionRef.current?.sessionId !== sessionId) return null;
      const updated = result.value;
      // A newer detail may have arrived while another invalidated read was
      // pending. Finish this editor against that query text, not the older
      // write response, so the next edit cannot silently overwrite it.
      const savedValue = newerQueryText(updated)?.[field] ?? value;
      if (field === "title") setTitleDraft(savedValue);
      else setNotesDraft(savedValue);
      detailEditSession.endDraft(owner);
      if (checklistValue === undefined) textConflictsRef.current[field] = null;
      setTextFieldsBaseline((current) =>
        current ? { ...current, [field]: savedValue } : current,
      );
      if (checklistValue === undefined) {
        if (field === "title") titleDraftCapturedValueRef.current = null;
        else notesDraftCapturedValueRef.current = null;
      }
      return result.receipt;
    } catch (err) {
      if (detailEditSessionRef.current?.sessionId !== sessionId) return null;
      if (isReadAccessError(err)) {
        setTitleDraft(currentTaskRef.current?.title ?? "");
        setNotesDraft(currentTaskRef.current?.notes ?? "");
        setTitleEditing(false);
        setNotesEditing(false);
      }
      if (isStaleWriteConflict(err)) {
        if (checklistValue === undefined) textConflictsRef.current[field] = Symbol("text-conflict");
        reload();
      }
      setSaveError(isStaleWriteConflict(err) && checklistValue === undefined
        ? strings.textConflictOccurred : localizedErrorMessage(err, strings));
      return null;
    } finally {
      if (detailEditSessionRef.current?.sessionId === sessionId) {
        if (checklistValue !== undefined) detailEditSession.endDraft(owner);
        setSavingTextFields(false);
      }
    }
  };

  const cancelTitleEdit = () => {
    textConflictsRef.current.title = null;
    setTitleDraft(textFieldsBaseline?.title ?? task?.title ?? "");
    detailEditSession.endDraft("title");
    titleDraftCapturedValueRef.current = null;
    setTitleEditing(false);
  };

  const cancelNotesEdit = () => {
    textConflictsRef.current.notes = null;
    setNotesDraft(textFieldsBaseline?.notes ?? task?.notes ?? "");
    detailEditSession.endDraft("notes");
    notesDraftCapturedValueRef.current = null;
    setNotesEditing(false);
  };
  const saveTextFieldsForExit = async (): Promise<{ saved: boolean; receipt?: TaskDetailEditReceipt }> => {
    let receipt: TaskDetailEditReceipt | undefined;
    if (titleDirty) {
      const titleReceipt = await saveContentField("title");
      if (!titleReceipt) return { saved: false };
      setTitleEditing(false);
      receipt = titleReceipt;
    }
    if (notesDirty) {
      const notesReceipt = await saveContentField("notes");
      if (!notesReceipt) return { saved: false };
      setNotesEditing(false);
      receipt = notesReceipt;
    }
    return receipt ? { saved: true, receipt } : { saved: true };
  };
  const discardTextFieldsForExit = () => {
    cancelTitleEdit();
    cancelNotesEdit();
  };

  const finishClassification = () => {
    if (queueActive) {
      advanceQueue();
    } else {
      close();
    }
  };

  const classifyCapture = async (intent: ClassificationIntent) => {
    const opening = contentOpeningRef.current;
    const detailOpening = taskWorkflow.detailOpeningId;
    const isCurrent = () => opening === contentOpeningRef.current &&
      detailOpening === currentDetailOpeningRef.current &&
      detailEditSessionRef.current?.sessionId === intent.sessionId &&
      !detailEditSessionRef.current.retired &&
      classificationIntentRef.current?.id === intent.id;
    if (readOnlyInspection || classificationBusy || contentDirty || !isCurrent()) return;
    setClassificationBusy(true);
    setSaveError(null);
    try {
      const classificationTask = intent.revision === intent.task.revision
        ? intent.task
        : { ...intent.task, revision: intent.revision };
      const updated =
        intent.status === "actionable"
          ? await taskActions.clarify(classificationTask)
          : await taskActions.setStatus(classificationTask, "someday");
      if (!updated || !isCurrent()) return;
      classificationIntentRef.current = null;
      finishClassification();
    } catch (err) {
      if (!isCurrent()) return;
      if (isStaleWriteConflict(err)) {
        bump();
        reload();
      }
      setSaveError(localizedErrorMessage(err, strings));
    } finally {
      if (isCurrent()) setClassificationBusy(false);
    }
  };

  const requestClassification = (status: "actionable" | "someday") => {
    if (!task) return;
    const session = detailEditSessionRef.current?.begin();
    if (!session) return;
    const intent: ClassificationIntent = {
      id: Symbol("task-detail-classification"),
      task,
      status,
      revision: session.revision,
      sessionId: session.sessionId,
      openingId: taskWorkflow.detailOpeningId ?? 0,
    };
    classificationIntentRef.current = intent;
    taskWorkflow.requestDetailExit(() => {
      const current = classificationIntentRef.current;
      if (current?.id === intent.id) void classifyCapture(current);
    });
  };

  const convertTaskToProject = async () => {
    if (readOnlyInspection || !task || classificationBusy || contentDirty) return;
    dispatchCommand({ type: "task.convertToProject", taskId: task.id });
  };

  const isReference = task?.kind === "reference";
  const taskIsCapturedInboxItem = task && !isReference ? isCapturedInboxItem(task) : false;
  const taskMutationPending = task ? taskActions.isPending(task.id) : false;
  const unresolvedDependencyCount =
    task?.dependencies.filter((dependency) => !dependency.resolved).length ?? 0;
  const attachments = extractPaperlessReferences(notesDraft);
  const referenceContent = task && isReference ? parseReferenceContent(task.notes) : null;
  const effectiveOwner = task
    ? members.find((member) => member.id === task.effectiveOwnerId)
    : undefined;
  const localDate = (value: string) =>
    formatExactLocalDate(value, locale) ?? value;
  const revisitAtValue = task?.revisitAt
    ? formatDateTime(task.revisitAt, locale)
    : null;
  const reminderSummary = task
    ? formatReminderSummary(task.reminders, task.dueDate, strings, locale)
    : null;
  const waitValue = task?.externalWait
    ? [
        task.externalWait.waitingFor?.trim() ?? null,
        task.externalWait.revisitDate
          ? localDate(task.externalWait.revisitDate)
          : null,
      ]
        .filter((value): value is string => Boolean(value))
        .join(" · ")
    : "";

  const runCommand = (
    command:
      | "task.lifecycle"
      | "task.assignOwner"
      | "task.availability"
      | "task.deferClarification"
      | "task.reminders"
      | "task.waitingLifecycle"
      | "task.recurrence"
      | "task.priority"
      | "task.tags"
      | "task.contexts"
      | "task.split"
      | "task.structure",
    opener?: HTMLElement,
  ) => {
    if (!task) return;
    if (readOnlyInspection) return;
    if (command === "task.lifecycle") {
      setLifecycleOpen((current) => !current);
      return;
    }
    if (opener) {
      workflowOpenerRef.current = opener;
    } else if (document.activeElement instanceof HTMLElement) {
      workflowOpenerRef.current = document.activeElement;
    }
    dispatchCommand({ type: command, taskId: task.id });
  };

  return (
    <>
    <BottomSheet
      title={strings.taskDetails}
      stackPriority={readOnlyInspection ? 2 : 0}
      onClose={() => {
        if (
          !savingTextFields &&
          !classificationBusy &&
          !deleting &&
          !taskMutationPending
        ) {
          close();
        }
      }}
      labelledBy="task-detail-title"
      headerActions={
        readOnlyInspection ? null :
        task ? (
          <>
            <IconActionButton
              kind="sparkles"
              label={strings.workRefinement}
              disabled={taskMutationPending || savingTextFields || classificationBusy || deleting}
              onClick={() => dispatchCommand({ type: "task.refine", taskId: task.id })}
            />
            <DetailActionMenu label={strings.detailActions} resetKey={task.id}
              disabled={taskMutationPending || savingTextFields || classificationBusy || deleting}
              items={[
                { key: "discussion", icon: "followUp", label: task.discussionRequested ? strings.removeDiscussion : strings.addDiscussion,
                  onClick: () => { void dispatchCommand({ type: "task.setDiscussion", task, requested: !task.discussionRequested })?.catch(() => {}); } },
                ...(!isReference && !taskIsCapturedInboxItem ? [{ key: "clarify", icon: "edit" as const,
                  label: task.needsClarification ? strings.clarifyNow : strings.clarifyAgain,
                  onClick: () => { void dispatchCommand({ type: "task.setClarification", task, requested: !task.needsClarification })?.catch(() => {}); } }] : []),
                ...(!isReference && task.needsClarification ? [{ key: "clarifyLater", icon: "schedule" as const,
                  label: strings.clarifyLater, onClick: () => runCommand("task.deferClarification") }] : []),
                ...(!isReference && !taskIsCapturedInboxItem && task.projectId !== null ? [{
                  key: "additional", icon: "actionable" as const,
                  label: task.additionalNextAction ? strings.unmarkAdditionalNextAction : strings.markAdditionalNextAction,
                  onClick: () => { void dispatchCommand({ type: "task.toggleAdditionalNextAction", task }); },
                }] : []),
                { key: "attachment", icon: "attachment", label: strings.attach, onClick: () => setAttachmentOpening({
                  taskId: task.id, openingId: taskWorkflow.detailOpeningId, memberId: currentMemberId,
                }) },
                { key: "delete", icon: "discard", label: strings.delete, danger: true,
                  onClick: () => taskWorkflow.requestDetailExit(() => setConfirmingDelete(true)) },
              ]}>
            <NativeShareButton showLabel
              title={task.title}
              text={serializeTaskForShare(task, locale)}
              url={buildTaskShareUrl(task.id)}
              showStatus
            />
            <CalendarExportButton showLabel
              item={{
                kind: "task",
                id: task.id,
                title: task.title,
                notes: task.notes,
                dueDate: task.dueDate,
              }}
              showStatus
            />

            </DetailActionMenu>
            {titleEditing ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!titleIsValid || !titleDirty || savingTextFields || taskMutationPending || detailEditSession.retired ||
                  (textConflictState("title") !== null && textConflictState("title") !== "compatible")}
                onClick={() =>
                  void saveContentField("title").then((saved) => {
                    if (saved) setTitleEditing(false);
                  })
                }
              >
                {strings.save}
              </button>
            ) : null}
            {notesEditing ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!notesDirty || savingTextFields || taskMutationPending || detailEditSession.retired ||
                  (textConflictState("notes") !== null && textConflictState("notes") !== "compatible")}
                onClick={() =>
                  void saveContentField("notes").then((saved) => {
                    if (saved) setNotesEditing(false);
                  })
                }
              >
                {strings.saveNotes}
              </button>
            ) : <span ref={setAppendHeader} />}
          </>
        ) : null
      }

    >
      {loading ? <LoadingState /> : null}
      {error ? <ErrorState message={error} onRetry={reload} /> : null}
      {task ? (
        <fieldset
          className="stack task-detail-content"
          disabled={taskMutationPending || readOnlyInspection}
          aria-busy={taskMutationPending}
          style={{ border: 0, margin: 0, minWidth: 0, padding: 0 }}
        >
          {loadedTask?.ancestors?.length ? (
            <WorkItemBreadcrumbs ancestors={loadedTask.ancestors} />
          ) : null}
          <div className="field task-detail-title-field" ref={titleFieldRef}>
            {titleEditing ? (
              <>
                <label className="field-label" htmlFor="task-title">
                  {strings.title}
                </label>
                <input
                  ref={titleInputRef}
                  id="task-title"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                />
                {textConflictState("title") === "changed" ? <WorkItemInlineError message={strings.textConflictChanged} /> : null}
                {textConflictState("title") === "unavailable" ? <WorkItemInlineError message={strings.textConflictReadNeeded} /> : null}
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={savingTextFields}
                    onClick={cancelTitleEdit}
                  >
                    {strings.cancel}
                  </button>
                </div>
              </>
            ) : (
              <div className="task-detail-title-row">
                <h1>
                  {task.title}
                </h1>
                  <IconActionButton
                    kind="edit"
                    label={strings.edit}
                    disabled={readOnlyInspection || detailEditSession.retired}
                    onClick={() => {
                      if (!detailEditSession.begin("title", { title: titleDraft })) return;
                      titleDraftCapturedValueRef.current = titleDraft;
                      setTitleEditing(true);
                    }}
                  />
              </div>
            )}
          </div>
          <ExternalRefBadge refs={loadedTask?.externalRefs ?? []} />


          {isReference ? (
            <div className="task-detail-reference-header">
              {referenceContent?.primaryWebLink ? (
                <a
                  href={referenceContent.primaryWebLink.url}
                  target="_blank"
                  rel="noreferrer"
                  className="task-row-reference-link"
                >
                  {referenceContent.primaryWebLink.label} ↗
                </a>
              ) : null}
              <button
                type="button"
                className="btn btn-sm"
                disabled={makeActionBusy || taskMutationPending}
                onClick={() => {
                  setMakeActionError(null);
                  setMakeActionBusy(true);
                  void taskActions
                    .makeAction(task)
                    .catch((cause) => {
                      setMakeActionError(localizedErrorMessage(cause, strings));
                    })
                    .finally(() => setMakeActionBusy(false));
                }}
              >
                {strings.makeAction}
              </button>
              {makeActionError ? (
                <WorkItemInlineError message={makeActionError} />
              ) : null}
            </div>
          ) : null}

          <div className="detail-summary">
            {!isReference ? <div className="detail-status-section">
              <div className="detail-status-row">
                <StatusBadge status={task.status} busy={taskMutationPending} expanded={lifecycleOpen}
                  controls={statusActionsId} {...(taskIsCapturedInboxItem ? {} : { onClick: () => runCommand("task.lifecycle") })} />
              </div>
          {lifecycleOpen ? (
            <div id={statusActionsId} className="task-row-lifecycle" role="group" aria-label={strings.status}>
              {taskStatuses
                .filter((status) => status !== "captured" || task.status === "captured")
                .map((status) => (
                  <button
                    key={status}
                    type="button"
                    className="btn btn-sm"
                    disabled={task.status === status}
                    aria-current={task.status === status ? "true" : undefined}
                    onClick={() => {
                      setLifecycleOpen(false);
                      dispatchCommand({ type: "task.setStatus", task, status });
                    }}
                  >
                    {status === task.status ? strings.taskStatusLabels[status] : status === "done" ? strings.completeTaskAction : status === "cancelled" ? strings.cancelTask : strings.taskStatusLabels[status]}
                  </button>
                ))}
            </div>
          ) : null}
              {taskMutationPending ? <p role="status" className="detail-status-feedback">{taskActions.pendingMessages.get(task.id) ?? strings.saving}</p> : null}
              {!saveError && taskActions.errors[task.id] ? <WorkItemInlineError message={taskActions.errors[task.id]!} /> : null}
              {refreshError ? <ErrorState message={`${strings.detailRefreshError} ${refreshError}`} onRetry={reload} /> : null}
            </div> : null}
            {!isReference ? <div className="detail-summary-group detail-meta-row" aria-label={strings.detailResponsibility}>
            <h2 className="detail-property-heading">{strings.detailResponsibility}</h2>
            {effectiveOwner ? (
              <DetailPropertyPill
                label={strings.taskOwner}
                onClick={() => runCommand("task.assignOwner")}
              >
                <span className="detail-owner-value">
                  <MemberLabel member={effectiveOwner} size="xs" />
                  {task.effectiveOwnerSource === "project" ? <small>{strings.ownerInheritedFromProject}</small>
                    : task.effectiveOwnerSource === "parent" ? <small>{strings.ownerInheritedFromParent}</small> : null}
                </span>
              </DetailPropertyPill>
            ) : (
              <DetailPropertyPill
                label={strings.taskOwner}
                variant="unset"
                onClick={() => runCommand("task.assignOwner")}
              >
                {strings.addOwner}
              </DetailPropertyPill>
            )}
            {task.parentTaskId === null && task.projectId === null ? (
              <DetailPropertyPill
                label={strings.detailScope}
                disabled={readOnlyInspection}
                onClick={async () => {
                  if (readOnlyInspection) return;
                  setSaveError(null);
                  try {
                    await taskActions.update(
                      task,
                      {
                        scope: task.scope === "work" ? "household" : "work",
                        expectedRevision: task.revision,
                      },
                      true,
                    );
                  } catch (cause) {
                    if (isStaleWriteConflict(cause)) reload();
                    setSaveError(localizedErrorMessage(cause, strings));
                  }
                }}
              >
                <span>
                  {task.scope === "work" ? strings.scopeWork : strings.scopeHousehold}
                </span>
              </DetailPropertyPill>
            ) : null}

            </div> : null}
            {!isReference ? <>
              <div className="detail-summary-group" aria-label={strings.planning}>
                <div className="detail-property-header">
                  <h2 className="detail-property-heading">{strings.planning}</h2>
                  <DetailActionMenu label={strings.detailMoreOptions} resetKey={task.id}
                    disabled={savingTextFields || classificationBusy || deleting}
                    items={[
                      ...(!revisitAtValue ? [{ key: "revisit", icon: "schedule" as const, label: strings.detailAddRevisit, onClick: () => runCommand("task.availability") }] : []),
                      ...(!task.reminders.length ? [{ key: "reminder", icon: "today" as const, label: strings.detailAddReminder, onClick: () => runCommand("task.reminders") }] : []),
                      ...(task.repeatAfterDays === null ? [{ key: "recurrence", icon: "recurrence" as const, label: strings.detailAddRecurrence, onClick: () => runCommand("task.recurrence") }] : []),
                      ...(task.priority === null ? [{ key: "priority", icon: "priority" as const, label: strings.detailAddPriority, onClick: () => runCommand("task.priority") }] : []),
                      ...(!task.dependencies.length ? [{ key: "dependencies", icon: "criteria" as const, label: strings.detailAddPrerequisites, onClick: () => dispatchCommand({ type: "task.plan", taskId: task.id, target: "dependencies" }) }] : []),
                    ]} />
                </div>
                <div className="detail-meta-row">
                <DetailPropertyPill label={task.scheduledDate ? strings.detailPlanned : undefined}
                  variant={task.scheduledDate ? "set" : "unset"}
                  disabled={readOnlyInspection}
                  onClick={() => dispatchCommand({ type: "task.plan", taskId: task.id, target: "scheduled" })}>
                  {task.scheduledDate ? localDate(task.scheduledDate) : strings.addPlan}
                </DetailPropertyPill>
                <DetailPropertyPill label={task.dueDate ? strings.due : undefined}
                  variant={task.dueDate ? "set" : "unset"}
                  disabled={readOnlyInspection}
                  onClick={() => dispatchCommand({ type: "task.plan", taskId: task.id, target: "deadline" })}>
                  {task.dueDate ? localDate(task.dueDate) : strings.addDeadline}
                </DetailPropertyPill>
                {revisitAtValue ? <DetailPropertyPill label={strings.detailShowAgain} onClick={() => runCommand("task.availability")}>{revisitAtValue}</DetailPropertyPill> : null}
                {task.availabilityRule ? <DetailPropertyPill label={strings.availabilityWindow} onClick={() => runCommand("task.availability")}>
                  {task.availabilityRule.match === "inside" ? strings.availabilityBusinessHours : strings.availabilityOutsideBusinessHours}
                </DetailPropertyPill> : null}
                {task.reminders.length > 0 && reminderSummary ? <DetailPropertyPill label={strings.detailReminder} onClick={() => runCommand("task.reminders")}>
                  {reminderSummary.label}{reminderSummary.overflowCount > 0 ? ` +${reminderSummary.overflowCount}` : ""}
                </DetailPropertyPill> : null}
                {task.externalWait ? <DetailPropertyPill label={strings.waitingFor} onClick={() => runCommand("task.waitingLifecycle")}>{waitValue || strings.waiting}</DetailPropertyPill> : (
                  <DetailPropertyPill variant="unset" onClick={(event) => runCommand("task.waitingLifecycle", event?.currentTarget)}>
                    {strings.detailAddWait}
                  </DetailPropertyPill>
                )}
                {task.repeatAfterDays !== null ? <DetailPropertyPill onClick={() => runCommand("task.recurrence")}>
                  {strings.detailRecurrence(task.repeatAfterDays)}
                </DetailPropertyPill> : null}
                {task.priority !== null ? <DetailPropertyPill label={strings.priority} onClick={() => runCommand("task.priority")}>
                  {strings.detailPriorityNames[String(task.priority) as keyof typeof strings.detailPriorityNames] ?? task.priority}
                </DetailPropertyPill> : null}
                {task.dependencies.length > 0 ? <DetailPropertyPill label={strings.detailPrerequisites}
                  onClick={() => dispatchCommand({ type: "task.plan", taskId: task.id, target: "dependencies" })}>
                  {task.dependencies.map((dep) => dep.title ?? `#${dep.dependsOnTaskId}`).join(" · ")}
                </DetailPropertyPill> : null}
                </div>
              </div>
            </> : null}
            <div className="detail-summary-group detail-shortcuts detail-meta-row">
              <h2 className="detail-property-heading">{strings.detailOrganization}</h2>
              <DetailPropertyPill ariaLabel={task.effectiveTags.length ? `${strings.tags}: ${task.effectiveTags.map((tag) => tag.name).join(", ")}` : undefined} variant={task.effectiveTags.length ? "set" : "unset"} onClick={() => runCommand("task.tags")}>
                {task.effectiveTags.length ? <>{strings.tags}: {task.effectiveTags.map((tag) => <span key={tag.id}>{tag.name}</span>)}</> : strings.addTags}
              </DetailPropertyPill>
              <DetailPropertyPill ariaLabel={task.effectiveContexts.length ? `${strings.physicalContexts}: ${task.effectiveContexts.map((context) => context.name).join(", ")}` : undefined} variant={task.effectiveContexts.length ? "set" : "unset"} onClick={() => runCommand("task.contexts")}>
                {task.effectiveContexts.length ? <>{strings.physicalContexts}: {task.effectiveContexts.map((context) => <span key={context.id}>{context.name}</span>)}</> : strings.addContexts}
              </DetailPropertyPill>
            </div>
          </div>

          {!isReference ? (
            <SepaTransferMaterial
              key={`${taskWorkflow.detailOpeningId}:${task.id}:${currentMemberId}:${readOnlyInspection}`}
              transfer={task.sepaTransfer}
              revision={task.revision}
              session={detailEditSession}
              readUncertain={refreshing || !!refreshError || taskMutationPending}
              disabled={readOnlyInspection || taskMutationPending || savingTextFields || detailEditSession.retired}
              onEditorChange={onPaymentEditorChange}
              onSave={(sepaTransfer, expectedRevision) =>
                taskActions.update({ id: task.id, revision: expectedRevision }, { sepaTransfer }, true)}
            />
          ) : null}

          {saveError ?? (isReference ? taskActions.errors[task.id] : null) ? (
            <WorkItemInlineError message={saveError ?? taskActions.errors[task.id]!} />
          ) : null}

          <PaperlessAttachmentStrip attachments={attachments} />

          {taskIsCapturedInboxItem ? (
            <>
            <div className="capture-shape-actions">
              <button
                type="button"
                className="btn btn-primary capture-shape-action"
                disabled={readOnlyInspection || classificationBusy || contentDirty || detailEditSession.retired}
                onClick={() => requestClassification("actionable")}
              >
                {strings.classifyAsAction}
              </button>
              <button
                type="button"
                className="btn btn-primary capture-shape-action"
                disabled={readOnlyInspection || classificationBusy || contentDirty || detailEditSession.retired}
                onClick={() => void convertTaskToProject()}
              >
                {strings.classifyAsBacklog}
              </button>
              <button
                type="button"
                className="btn capture-shape-action"
                disabled={readOnlyInspection || classificationBusy || contentDirty || detailEditSession.retired}
                onClick={() => requestClassification("someday")}
              >
                {strings.classifyAsSomeday}
              </button>
            </div>
            {task.repeatAfterDays === null ? (
              <div className="row">
                <button
                  ref={splitShortcutRef}
                  type="button"
                  className="btn btn-sm"
                  disabled={classificationBusy || contentDirty || savingTextFields || deleting || taskMutationPending}
                  onBlur={() => {
                    if (workflowKind === null) splitShortcutTaskIdRef.current = null;
                  }}
                  onClick={() => {
                    splitShortcutTaskIdRef.current = task.id;
                    runCommand("task.split");
                  }}
                >
                  {strings.splitTaskAddHeading}
                </button>
              </div>
            ) : null}
            </>
          ) : null}

          <section className={`section task-notes-section${!task.notes && !notesEditing ? " detail-empty-content" : ""}`}>
            <div className="row-between">
              <h2 className="section-title" id="task-notes-label">{strings.notes}</h2>
              {!notesEditing ? (
                <IconActionButton
                  kind="edit"
                  label={strings.edit}
                  disabled={readOnlyInspection || taskActions.isPending(task.id) || detailEditSession.retired}
                  onClick={() => {
                    if (!readOnlyInspection) {
                      if (!detailEditSession.begin("notes", { notes: notesDraft })) return;
                      notesDraftCapturedValueRef.current = notesDraft;
                      setNotesEditing(true);
                    }
                  }}
                />
              ) : null}
            </div>
            <NotesAppend key={task.id} primaryActionContainer={appendHeader} disabled={readOnlyInspection || notesEditing || savingTextFields || taskMutationPending} onAppend={async content => {
              const opening = contentOpeningRef.current;
              const updated = await taskActions.appendNotes(task, content);
              if (opening !== contentOpeningRef.current) return false;
              if (updated) {
                const notes = newerQueryText(updated)?.notes ?? updated.notes;
                setTextFieldsBaseline(current => current ? { ...current, notes } : current);
                setNotesDraft(notes);
              }
              return updated;
            }} />
            {notesEditing ? (
              <>
                <label className="sr-only" id="task-notes-label">{strings.notes}</label>
                <MarkdownEditor
                  disabled={savingTextFields || taskMutationPending}
                  id="task-notes"
                  aria-label={strings.notes}
                  ref={notesRef}
                  value={notesDraft}
                  onChange={setNotesDraft}
                  toolbarLabel={strings.markdownToolbar}
                  rows={6}
                />
                {textConflictState("notes") === "changed" ? <WorkItemInlineError message={strings.textConflictChanged} /> : null}
                {textConflictState("notes") === "unavailable" ? <WorkItemInlineError message={strings.textConflictReadNeeded} /> : null}
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={savingTextFields}
                    onClick={cancelNotesEdit}
                  >
                    {strings.cancel}
                  </button>
                </div>
              </>
            ) : notesDraft.trim() ? (
              <DetailNotesPreview key={task.id} value={notesDraft}
                checklistDisabled={readOnlyInspection || savingTextFields || taskMutationPending || detailEditSession.retired || !!refreshError || notesDraft !== task.notes}
                onChecklistToggle={value => { void saveContentField("notes", value); }} />
            ) : (
              <p className="text-muted">{strings.noNotes}</p>
            )}

</section>

          {!isReference && task.acceptanceCriteria.length > 0 ? (
            <WorkItemDetailDisclosure
              title={strings.taskCriteria}
              summary={strings.taskCriteriaSummary(
                task.acceptanceCriteria.filter((criterion) => criterion.checked).length,
                task.acceptanceCriteria.length,
              )}
              defaultOpen
              resetKey={task.id}
            >
              {criteriaError ? <p role="alert" className="capture-error">{criteriaError}</p> : null}
              <AcceptanceCriteriaEditor
                key={task.id}
                ownerType="task"
                workItemId={task.id}
                criteria={task.acceptanceCriteria}
                onError={setCriteriaError}
                onFailure={(cause) => { if (isReadAccessError(cause)) reload(); }}
              />
            </WorkItemDetailDisclosure>
          ) : null}

          <WorkItemDetailDisclosure
            title={loadedTask?.childStories?.length ? strings.structure : strings.subtasks}
            summary={
              loadedTask?.childStories?.length
                ? strings.projects
                : task.children.length > 0
                  ? strings.subtaskSummary(task.children.length)
                  : undefined
            }
            defaultOpen={task.children.length > 0 || (loadedTask?.childStories?.length ?? 0) > 0}
            resetKey={task.id}
            actions={<IconActionButton kind="edit" label={strings.detailEditStructure}
              disabled={taskMutationPending || savingTextFields || classificationBusy || deleting}
              onClick={() => runCommand("task.structure")} />}
            className={!task.children.length && !loadedTask?.childStories?.length ? "detail-empty-content" : ""}
          >
            <div className="field">
            <ul className="list" style={{ padding: 0, margin: 0 }}>
              {[
                ...task.children.map((item) => ({ role: "task" as const, item })),
                ...(loadedTask?.childStories ?? []).map((item) => ({ role: "story" as const, item })),
              ].sort((a, b) => a.item.position - b.item.position).map((entry) => {
                if (entry.role === "story") return (
                  <li key={entry.item.id} className="row-between">
                    <button type="button" className="btn" onClick={() => dispatchCommand({ type: "workItem.open", workItem: { id: entry.item.id, role: "story" } })}>📁 {entry.item.title}</button>
                  </li>
                );
                const child = entry.item;
                return (
                  <li key={child.id} className="row-between">
                    <span className="row">
                      {child.kind === "reference" ? (
                        <span className="task-row-checkbox task-row-reference-glyph" aria-hidden="true">
                          <IconActionGlyph kind="notes" />
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`task-row-checkbox${child.status === "done" ? " done" : ""}${child.status === "cancelled" ? " cancelled" : ""}`}
                          aria-label={child.status === "done" || child.status === "cancelled" ? strings.reopen : strings.done}
                          disabled={readOnlyInspection}
                          onClick={() => {
                            dispatchCommand({ type: "task.toggleDone", task: child });
                            reload();
                          }}
                        >
                          {child.status === "done" ? "✓" : child.status === "cancelled" ? "×" : ""}
                        </button>
                      )}
                      <button type="button" className="link-plain" onClick={() => openRelated(child.id)}>
                        {child.title}
                      </button>
                    </span>
                    {child.kind === "reference" ? null : <StatusBadge status={child.status} />}
                  </li>
                );
              })}
            </ul>
            {!isReference && task.repeatAfterDays === null && !taskIsCapturedInboxItem ? (
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => runCommand("task.split")}
                >
                  {strings.splitTask}
                </button>
              </div>
            ) : task.repeatAfterDays !== null ? (
              <p className="text-muted">{strings.recurringTaskLeafHint}</p>
            ) : null}
            </div>
          </WorkItemDetailDisclosure>

          {!isReference ? (
          <WorkItemDetailDisclosure
            title={strings.dependencies}
            summary={
              unresolvedDependencyCount > 0
                ? strings.dependencySummary(unresolvedDependencyCount)
                : undefined
            }
            defaultOpen={task.dependencies.length > 0}
            className={!task.dependencies.length ? "detail-empty-content" : ""}
            forceOpen={focusField === "dependencies"}
            resetKey={task.id}
          >
            <div className="stack blocker-control" ref={dependenciesFieldRef}>
              <ul className="list" style={{ padding: 0, margin: 0 }}>
                {sortDependencies(task.dependencies, locale).map((dep) => (
                  <li key={dep.id} className="row-between">
                    <span>{dep.title ?? `#${dep.dependsOnTaskId}`}</span>
                    <span className="text-muted">
                      {dep.resolved ? strings.resolved : strings.unresolved}
                    </span>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => dispatchCommand({ type: "task.plan", taskId: task.id, target: "dependencies" })}
              >
                {strings.editPrerequisites}
              </button>
            </div>
          </WorkItemDetailDisclosure>
          ) : null}



          {task.repeatAfterDays !== null ||
          (recurrenceHistory?.summary.totalCount ?? 0) > 0 ? (
            <WorkItemDetailDisclosure
              title={strings.recurrenceHistory}
              summary={
                recurrenceHistory && recurrenceHistory.summary.totalCount > 0
                  ? strings.recurrenceHitRate(
                      new Intl.NumberFormat(locale, {
                        style: "percent",
                        maximumFractionDigits: 0,
                      }).format(recurrenceHistory.summary.hitRate ?? 0),
                    )
                  : undefined
              }
              resetKey={task.id}
              className="recurrence-history detail-history"
            >
              {recurrenceHistoryLoading && !recurrenceHistory ? (
                <p className="text-muted">{strings.loading}</p>
              ) : null}
              {recurrenceHistoryError && !recurrenceHistory ? (
                <p role="alert">
                  {strings.recurrenceHistoryLoadError}{" "}
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={reloadRecurrenceHistory}
                  >
                    {strings.retry}
                  </button>
                </p>
              ) : null}
              {recurrenceHistory?.summary.totalCount === 0 ? (
                <p className="text-muted">{strings.recurrenceHistoryEmpty}</p>
              ) : null}
              {recurrenceHistory &&
              recurrenceHistory.summary.totalCount > 0 ? (
                <>
                  <p className="recurrence-history-summary">
                    <span className="recurrence-hit">
                      +{recurrenceHistory.summary.hitCount}{" "}
                      {strings.recurrenceHits}
                    </span>
                    <span className="recurrence-miss">
                      −{recurrenceHistory.summary.missCount}{" "}
                      {strings.recurrenceMisses}
                    </span>
                  </p>
                  <ul className="recurrence-history-list">
                    {recurrenceHistory.occurrences.slice(0, 10).map((row) => (
                      <li key={row.id}>
                        <div className="row-between">
                          <span>
                            {strings.recurrenceCompletedOn(
                              formatExactLocalDate(row.completedOn, locale) ??
                                row.completedOn,
                            )}
                          </span>
                          <span
                            className={`badge recurrence-result-${row.result}`}
                          >
                            {row.result === "hit"
                              ? strings.recurrenceHit
                              : strings.recurrenceMiss}
                          </span>
                        </div>
                        <small className="text-muted">
                          {strings.recurrenceOccurrenceDates(
                            formatExactLocalDate(row.scheduledDate, locale) ??
                              row.scheduledDate,
                            formatExactLocalDate(row.deadlineDate, locale) ??
                              row.deadlineDate,
                          )}
                        </small>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </WorkItemDetailDisclosure>
          ) : null}

          <RecentActivity
            key={`task-activity-${task.id}`}
            filters={{ taskId: task.id }}
            idPrefix={`task-${task.id}-activity`}
          >
          <p className="text-muted task-detail-metadata">
            {strings.created}: {formatDateTime(task.createdAt, locale)} ·{" "}
            {strings.updated}: {formatDateTime(task.updatedAt, locale)}
          </p>
          </RecentActivity>


        </fieldset>
      ) : null}

      {confirmingDelete && task ? (
        <ConfirmDeleteSheet
          title={strings.deleteTaskConfirmTitle}
          itemTitle={task.title}
          prompt={strings.deleteTaskConfirm}
          busy={deleting}
          onConfirm={() => {
            setDeleting(true);
            setSaveError(null);
            void api
              .deleteTask(task.id)
              .then(() => {
                bump();
                close();
              })
              .catch((cause) => {
                setSaveError(localizedErrorMessage(cause, strings));
                setDeleting(false);
              });
          }}
          onClose={() => setConfirmingDelete(false)}
        />
      ) : null}

      {taskActions.pendingTask &&
      taskActions.pendingDecisionOwner === decisionOwner &&
      taskActions.pendingCommandEligibilityId === (commandEligibility?.id ?? null) ? (
        <ChildPolicyPrompt
          taskTitle={taskActions.pendingTask.title}
          action={taskActions.pendingAction ?? "complete"}
          busy={taskActions.pendingIds.has(taskActions.pendingTask.id)}
          {...(taskActions.errors[taskActions.pendingTask.id] ? { error: taskActions.errors[taskActions.pendingTask.id] } : {})}
          onChoose={async policy => {
            const result = await taskActions.resolvePolicy(policy);
            if (result !== undefined) reload();
          }}
          onClose={() => taskActions.cancelPrompt()}
        />
      ) : null}
    </BottomSheet>
    {attachmentOpening && task && attachmentOpening.taskId === task.id &&
      attachmentOpening.openingId === taskWorkflow.detailOpeningId &&
      attachmentOpening.memberId === currentMemberId ? (
      <MarkdownAttachmentSheet
        key={`${attachmentOpening.openingId}:${task.id}:${currentMemberId}`}
        onClose={() => {
          detailEditSession.endDraft("attachment");
          setAttachmentOpening(current => current === attachmentOpening ? null : current);
        }}
        onInsert={async (markdown) => {
          const opening = contentOpeningRef.current;
          const isCurrentOpening = () => currentDetailOpeningRef.current === attachmentOpening.openingId &&
            currentMemberIdRef.current === attachmentOpening.memberId &&
            currentTaskRef.current?.id === attachmentOpening.taskId;
          if (!isCurrentOpening()) return false;
          if (notesEditing) {
            notesRef.current?.insertMarkdown(markdown);
            return true;
          }
          const session = detailEditSessionRef.current;
          const source = currentTaskRef.current;
          if (!session || session.retired || !source || source.id !== task.id ||
            session.revision === null || source.revision < session.revision) return false;
          if (containsPaperlessReference(source.notes, markdown)) return true;
          const previousRevision = session.revisionForDraft("attachment");
          if (session.isDraftConflicted("attachment") &&
            (previousRevision === null || source.revision <= previousRevision)) return false;
          if (previousRevision !== null && source.revision > previousRevision) {
            session.endDraft("attachment");
          }
          const draft = session.begin("attachment", { notes: source.notes });
          if (!draft || draft.revision !== source.revision) return false;
          const nextNotes = appendTextBlock(source.notes, markdown);
          setSaveError(null);
          try {
            const result = await session.commit("attachment", (expectedRevision) =>
              taskActions.update({ ...source, revision: expectedRevision }, { notes: nextNotes }, true),
              (updated) => updated.notes === nextNotes,
              undefined,
              (owner, baseline, updated) => {
                if (!baseline || typeof baseline !== "object") return false;
                const snapshot = baseline as { title?: string; sepaTransfer?: Task["sepaTransfer"] };
                if (owner === "title" && typeof snapshot.title === "string") return updated.title === snapshot.title;
                if (owner === "sepa") return JSON.stringify(updated.sepaTransfer) === JSON.stringify(snapshot.sepaTransfer);
                return false;
              },
            );
            if ((result.kind === "committed" || result.kind === "unchanged") &&
              opening === contentOpeningRef.current && isCurrentOpening()) {
              session.endDraft("attachment");
              const updated = result.value;
              const text = newerQueryText(updated) ?? textFieldsSnapshot(updated);
              setNotesDraft(text.notes);
              setTextFieldsBaseline((current) => current ? { ...current, notes: text.notes } : text);
              return true;
            }
            return false;
          } catch (cause) {
            if (opening !== contentOpeningRef.current || !isCurrentOpening()) throw cause;
            if (isReadAccessError(cause)) setAttachmentOpening(null);
            if (isStaleWriteConflict(cause)) reload();
            setSaveError(localizedErrorMessage(cause, strings));
            throw cause;
          }
        }}
      />
    ) : null}
    {(paymentEditor?.dirty || paymentEditor?.saving || contentDirty || savingTextFields ||
      paymentExit) ? (
      <DetailExitGuard editor={paymentEditor} textDirty={contentDirty}
        textRetired={detailEditSession.retired}
        textSaving={savingTextFields} saveText={saveTextFieldsForExit}
        discardText={discardTextFieldsForExit} pending={paymentExit}
        setPending={setPendingPaymentExit} finish={finishPaymentExit} />
    ) : null}

    </>
  );
}
