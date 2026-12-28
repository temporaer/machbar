import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, type CreationIntent } from "../lib/api";
import { useRefresh } from "../lib/refresh";
import { useIdentity } from "../lib/identity";
import {
  appendTextBlock,
  parseWebShareTarget,
  shareTargetToCaptureDraft,
  shareTargetToSource,
  shareTargetToTextBlock,
  type WebShareTarget,
} from "../lib/shareTarget";
import {
  readRecentNoteTargets,
  rememberNoteTarget,
  type RecentShareTarget,
} from "../lib/recentShareTargets";
import { useStrings } from "../lib/strings";
import type { Strings } from "../lib/strings";
import { CaptureForm, type CaptureResult } from "../components/CaptureForm";
import { CaptureExitGuard } from "../components/CaptureExitGuard";
import { ErrorState, LoadingState } from "../components/AsyncStates";
import { useLocale } from "../lib/locale";
import {
  isReadAccessError,
  isStaleWriteConflict,
  localizedErrorMessage,
} from "../lib/errorMessage";
import { parseGoogleCalendarShare } from "../lib/googleCalendarShare";
import { useIntakeSourceSuspended, useStartIntake } from "../lib/useStartIntake";
import { formatExactLocalDate } from "../lib/relativeDate";
import {
  deletePendingShareTarget,
  readPendingShareTarget,
} from "../lib/pendingShareTarget";
import {
  paperlessAttachmentBlock,
  uploadPaperlessFile,
  type UploadedPaperlessAttachment,
} from "../lib/paperlessAttachments";
import { MaterialDestination, TargetRows, useFilingTargets } from "../components/MaterialDestination";
import { fileMaterial, foldShareSearch, type ShareOption } from "../lib/shareDestination";

interface CompletedShare {
  kind: "task" | "project";
  id: number;
  title: string;
  material?: boolean;
}

function shareDraftBlock(title: string, source: string): string {
  return appendTextBlock(title, shareSourceWithoutTitle(title, source));
}

function shareSourceWithoutTitle(title: string, source: string): string {
  const cleanTitle = title.trim();
  const cleanSource = source.trim();
  if (!cleanTitle) return cleanSource;
  if (cleanSource === cleanTitle) return "";
  const lineBreak = cleanSource.indexOf("\n");
  if (lineBreak >= 0 && cleanSource.slice(0, lineBreak).trim() === cleanTitle) {
    return cleanSource.slice(lineBreak + 1).trim();
  }
  return cleanSource;
}

function shareSourcePreview(source: string, strings: Strings): string {
  const url = source.match(/https?:\/\/[^\s<>"`]+/i)?.[0];
  if (url) {
    try {
      return new URL(url.replace(/[.,!?;:]+$/, "")).hostname;
    } catch {
      // Fall back to the shared text when the URL is incomplete.
    }
  }
  const compact = source.replace(/\s+/g, " ").trim();
  return compact.length > 120 ? `${compact.slice(0, 119).trimEnd()}…` : compact ||
    strings.sharedContent;
}

export function SharePage() {
  const strings = useStrings();
  const { membersLoading } = useIdentity();
  const navigate = useNavigate();
  const [pendingId] = useState(
    () => new URLSearchParams(window.location.search).get("shareId"),
  );
  const [shareError] = useState(
    () => new URLSearchParams(window.location.search).get("shareError"),
  );
  const [incoming, setIncoming] = useState<WebShareTarget | null>(() =>
    pendingId ? null : parseWebShareTarget(window.location.search),
  );
  const [pendingError, setPendingError] = useState<string | null>(() =>
    shareError ? strings.sharedContentUnavailable : null,
  );

  useEffect(() => {
    // The identity provider remounts the route when the saved member resolves.
    if (membersLoading) return;
    if (pendingId) {
      readPendingShareTarget(pendingId)
        .then((target) => {
          if (target) setIncoming(target);
          else setPendingError(strings.noSharedContent);
        })
        .catch((cause: unknown) =>
          setPendingError(localizedErrorMessage(cause, strings)),
        );
      return;
    }
    if (!window.location.search) return;
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.hash}`,
    );
  }, [membersLoading, pendingId, shareError, strings]);

  if (membersLoading) return <LoadingState />;
  if (pendingError) {
    return (
      <div className="share-page stack">
        <h1>{strings.shareWithMachbar}</h1>
        <div className="card stack" role="alert">
          <p>{pendingError}</p>
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => navigate("/today")}
          >
            {strings.toMachbar}
          </button>
        </div>
      </div>
    );
  }
  if (!incoming) return <LoadingState />;

  const appendBlock = shareTargetToTextBlock(incoming);

  if (!appendBlock && incoming.files.length === 0) {
    return (
      <div className="share-page stack">
        <h1>{strings.shareWithMachbar}</h1>
        <div className="card stack" role="alert">
          <p>{strings.noSharedContent}</p>
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => navigate("/today")}
          >
            {strings.toMachbar}
          </button>
        </div>
      </div>
    );
  }

  return <SharePageContent incoming={incoming} pendingId={pendingId} />;
}

function SharePageContent({
  incoming,
  pendingId,
}: {
  incoming: WebShareTarget;
  pendingId: string | null;
}) {
  const strings = useStrings();
  const { locale } = useLocale();
  const navigate = useNavigate();
  const { bump } = useRefresh();
  const { start: startIntake, pending: intakePending, error: intakeError } = useStartIntake();
  const suspended = useIntakeSourceSuspended();
  const processButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!suspended) processButton.current?.focus();
  }, [suspended]);
  const captureDraft = useMemo(
    () => shareTargetToCaptureDraft(incoming, locale),
    [incoming, locale],
  );
  const [titleDraft, setTitleDraft] = useState(captureDraft.title);
  const [sourceDraft, setSourceDraft] = useState(() => shareTargetToSource(incoming));
  const [titleEditDraft, setTitleEditDraft] = useState(captureDraft.title);
  const [sourceEditDraft, setSourceEditDraft] = useState(() => shareTargetToSource(incoming));
  const calendarMetadata = useMemo(
    () => parseGoogleCalendarShare(incoming, { locale }),
    [incoming, locale],
  );
  const calendarDueDate = calendarMetadata?.dueDate ?? null;
  const formattedCalendarDueDate = calendarDueDate
    ? formatExactLocalDate(calendarDueDate, locale)
    : null;
  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureVisited, setCaptureVisited] = useState(false);
  const [intent, setIntent] = useState<"material" | "task" | "note" | "ai" | null>(null);
  const [captureSaving, setCaptureSaving] = useState(false);
  const [taskDirty, setTaskDirty] = useState(false);
  const [primaryActionContainer, setPrimaryActionContainer] = useState<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const [noteEditing, setNoteEditing] = useState(false);
  const [contentEditing, setContentEditing] = useState(false);
  const [noteSearchOpen, setNoteSearchOpen] = useState(false);
  const noteSearchInput = useRef<HTMLInputElement>(null);
  const noteSearchToggle = useRef<HTMLButtonElement>(null);
  const contentEditButton = useRef<HTMLButtonElement>(null);
  const titleEditInput = useRef<HTMLInputElement>(null);
  const annotationEditButton = useRef<HTMLButtonElement>(null);
  const annotationEditInput = useRef<HTMLTextAreaElement>(null);
  const wasContentEditing = useRef(false);
  const wasNoteEditing = useRef(false);
  const [noteQuery, setNoteQuery] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState<CompletedShare | null>(null);
  const [pendingConflict, setPendingConflict] = useState<ShareOption | null>(null);
  const [note, setNote] = useState("");
  const [noteEditDraft, setNoteEditDraft] = useState("");
  const [selectedNoteKey, setSelectedNoteKey] = useState<string | null>(null);
  const attachmentUploads = useRef(
    new Map<number, Promise<UploadedPaperlessAttachment>>(),
  );

  useLayoutEffect(() => {
    const page = pageRef.current;
    const viewport = window.visualViewport;
    if (!page || !viewport) return;
    const updateViewport = () => {
      page.style.setProperty("--share-viewport-top", `${viewport.offsetTop}px`);
      page.style.setProperty("--share-viewport-left", `${viewport.offsetLeft}px`);
      page.style.setProperty("--share-viewport-width", `${viewport.width}px`);
      page.style.setProperty("--share-viewport-height", `${viewport.height}px`);
    };
    updateViewport();
    viewport.addEventListener("resize", updateViewport);
    viewport.addEventListener("scroll", updateViewport);
    return () => {
      viewport.removeEventListener("resize", updateViewport);
      viewport.removeEventListener("scroll", updateViewport);
    };
  }, [completed]);

  useEffect(() => {
    if (noteSearchOpen) noteSearchInput.current?.focus();
  }, [noteSearchOpen]);
  useEffect(() => {
    if (contentEditing) titleEditInput.current?.focus();
    else if (wasContentEditing.current) contentEditButton.current?.focus();
    wasContentEditing.current = contentEditing;
  }, [contentEditing]);
  useEffect(() => {
    if (noteEditing) annotationEditInput.current?.focus();
    else if (wasNoteEditing.current) annotationEditButton.current?.focus();
    wasNoteEditing.current = noteEditing;
  }, [noteEditing]);
  const targets = useFilingTargets();
  const { projectsState, tasksState, allOptions, destination } = targets;
  const {
    selectedKey: selectedMaterialKey, selectedTarget: selectedMaterialTarget,
    projectId: materialProjectId, recentOptions: recentMaterialOptions,
    clear: clearMaterialSelection,
  } = destination;
  const [fromRecent, setFromRecent] = useState(false);
  const optionByKey = useMemo(
    () => new Map(allOptions.map((option) => [option.key, option])),
    [allOptions],
  );
  const recentNoteOptions = useMemo(
    () =>
      readRecentNoteTargets()
        .map((target) => optionByKey.get(`${target.kind}:${target.id}`))
        .filter((option): option is ShareOption => option !== undefined),
    [optionByKey],
  );
  const selectedNoteTarget = selectedNoteKey
    ? optionByKey.get(selectedNoteKey) ?? null
    : null;
  const noteSearchOptions = useMemo(() => {
    const needle = foldShareSearch(noteQuery.trim(), locale);
    if (!needle) return [];
    return allOptions.filter((option) =>
      foldShareSearch(`${option.title} ${option.path}`, locale).includes(needle),
    );
  }, [allOptions, locale, noteQuery]);

  const completeShare = (option: ShareOption) => {
    rememberNoteTarget({
      kind: option.kind,
      id: option.id,
    } satisfies RecentShareTarget);
    bump();
    setCompleted({
      kind: option.kind,
      id: option.id,
      title: option.kind === "task" && option.taskKind === "reference"
        ? option.path
        : option.title,
    });
    setPendingConflict(null);
    clearPendingShare();
  };

  const clearPendingShare = () => {
    if (!pendingId) return;
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.hash}`,
    );
    void deletePendingShareTarget(pendingId).catch((cause: unknown) => {
      console.error("Could not remove the completed pending share.", cause);
    });
  };

  const resolveAttachmentBlock = async () => {
    const uploads = await Promise.all(
      incoming.files.map((file, index) => {
        let upload = attachmentUploads.current.get(index);
        if (!upload) {
          upload = uploadPaperlessFile(file).catch((cause: unknown) => {
            attachmentUploads.current.delete(index);
            throw cause;
          });
          attachmentUploads.current.set(index, upload);
        }
        return upload;
      }),
    );
    return paperlessAttachmentBlock(uploads);
  };

  const shareContentText = () =>
    shareDraftBlock(
      incoming.title || incoming.text || titleDraft.trim() !== captureDraft.title
        ? titleDraft
        : "",
      sourceDraft,
    );

  const resolveContentBlock = async (includeTitle: boolean) => {
    const text = includeTitle ? shareContentText() : sourceDraft;
    const withAttachments = appendTextBlock(
      text,
      await resolveAttachmentBlock(),
    );
    return appendTextBlock(withAttachments, note.trim());
  };

  const creationIntent = useRef<CreationIntent>({});
  const saveAsMaterial = async () => {
    if (busyKey || intakePending) return;
    if (!selectedMaterialTarget || materialProjectId === null) {
      setError(selectedMaterialKey === null ? strings.selectProject : strings.shareDestinationUnavailable);
      return;
    }
    setBusyKey("material");
    setError(null);
    try {
      const task = await fileMaterial(selectedMaterialTarget, materialProjectId, {
        title: titleDraft.trim(), notes: await resolveContentBlock(false),
      }, creationIntent.current);
      bump();
      setCompleted({
        kind: "task",
        id: task.id,
        title: task.title,
        material: true,
      });
      setPendingConflict(null);
      clearPendingShare();
    } catch (cause) {
      if (isStaleWriteConflict(cause) || isReadAccessError(cause)) {
        clearMaterialSelection();
        bump();
      }
      setError(localizedErrorMessage(cause, strings));
    } finally {
      setBusyKey(null);
    }
  };

  const applyTo = async (
    option: ShareOption,
    deadlineAction: "append" | "calendar",
  ) => {
    if (busyKey || intakePending) return;
    setBusyKey(option.key);
    setError(null);
    try {
      const resolvedBlock = await resolveContentBlock(true);
      if (
        deadlineAction === "calendar" &&
        calendarDueDate &&
        option.kind === "task" &&
        option.taskKind !== "reference"
      ) {
        await api.updateTask(option.id, {
          notes: appendTextBlock(option.notes, resolvedBlock),
          dueDate: calendarDueDate,
          expectedRevision: option.revision,
        });
      } else if (option.kind === "project") {
        await api.appendProjectNotes(option.id, resolvedBlock);
      } else {
        await api.appendTaskNotes(option.id, resolvedBlock);
      }
      completeShare(option);
    } catch (cause) {
      if (isStaleWriteConflict(cause)) {
        bump();
        setPendingConflict(null);
      }
      setError(localizedErrorMessage(cause, strings));
    } finally {
      setBusyKey(null);
    }
  };

  const appendTo = (option: ShareOption) => {
    if (
      option.kind === "project" ||
      option.taskKind === "reference" ||
      !calendarDueDate ||
      option.dueDate === calendarDueDate
    ) {
      void applyTo(option, "append");
      return;
    }
    if (option.dueDate === null) {
      void applyTo(option, "calendar");
      return;
    }
    setError(null);
    setPendingConflict(option);
  };

  const processShared = () => {
    if (busyKey || intakePending) return;
    const text = appendTextBlock(
      shareContentText(),
      note.trim(),
    );
    void startIntake({ text, files: incoming.files }, clearPendingShare)
      .catch(() => undefined);
  };

  const completeCapture = (result: CaptureResult) => {
    bump();
    setCompleted({ kind: "task", id: result.task.id, title: result.task.title });
    setCaptureOpen(false);
    clearPendingShare();
  };

  const chooseNoteTarget = (option: ShareOption) => {
    setSelectedNoteKey(option.key);
    setNoteQuery("");
    setNoteSearchOpen(false);
    noteSearchToggle.current?.focus();
  };

  if (completed) {
    return (
      <div className="share-page stack">
        <h1>{strings.shareWithMachbar}</h1>
        <div className="card stack" role="status">
          <strong>
            {completed.material
              ? strings.materialSaved(completed.title)
              : strings.sharedWith(completed.title)}
          </strong>
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() =>
              navigate(
                completed.kind === "task"
                  ? `/tasks/${completed.id}`
                  : `/projects/${completed.id}`,
              )
            }
          >
            {completed.material ? strings.viewMaterial : strings.openSharedTarget}
          </button>
          <button type="button" className="btn btn-block" onClick={() => navigate("/today")}>
            {strings.done}
          </button>
        </div>
      </div>
    );
  }

  const loading = projectsState.loading || tasksState.loading;
  const loadError = projectsState.error || tasksState.error || projectsState.refreshError || tasksState.refreshError;
  const interactionsBusy = busyKey !== null || intakePending || captureSaving;
  const captureControlsDisabled = interactionsBusy || captureOpen;
  const editing = contentEditing || noteEditing;
  const dirty = taskDirty || titleDraft !== captureDraft.title || sourceDraft !== shareTargetToSource(incoming) ||
    note !== "" || (contentEditing && (titleEditDraft !== titleDraft || sourceEditDraft !== sourceDraft)) ||
    (noteEditing && noteEditDraft !== note);
  const materialTargetUnavailable =
    selectedMaterialKey !== null && selectedMaterialTarget === null;
  const noteTargetUnavailable = selectedNoteKey !== null && selectedNoteTarget === null;
  const sourcePreview = shareSourcePreview(sourceDraft, strings);

  return (
    <div ref={pageRef} className="share-page share-workspace">
      {dirty || interactionsBusy ? <CaptureExitGuard pending={interactionsBusy} /> : null}
      <header className={`share-action-header${pendingConflict ? " is-conflict" : ""}`}>
        <h1>{strings.shareWithMachbar}</h1>
        <div ref={setPrimaryActionContainer} className="share-primary-action">
          {pendingConflict && formattedCalendarDueDate ? (
            <div className="share-editor-actions">
              <button type="button" className="btn" disabled={busyKey !== null} aria-describedby="share-conflict-description"
                onClick={() => void applyTo(pendingConflict, "append")}>
                {strings.keepExistingDeadline}
              </button>
              <button type="button" className="btn btn-primary" disabled={busyKey !== null} aria-describedby="share-conflict-description"
                onClick={() => void applyTo(pendingConflict, "calendar")}>
                {strings.useCalendarDeadline(formattedCalendarDueDate)}
              </button>
            </div>
          ) : editing ? (
            <div className="share-editor-actions">
              <button type="button" className="btn btn-primary" disabled={captureControlsDisabled}
                onClick={() => {
                  if (contentEditing) {
                    setTitleDraft(titleEditDraft);
                    setSourceDraft(sourceEditDraft);
                    setContentEditing(false);
                  } else {
                    setNote(noteEditDraft);
                    setNoteEditing(false);
                  }
                }}>
                {strings.shareSaveEdits}
              </button>
              <button type="button" className="btn" disabled={captureControlsDisabled}
                onClick={() => {
                  if (contentEditing) setContentEditing(false);
                  else setNoteEditing(false);
                }}>
                {strings.shareCancelEdits}
              </button>
            </div>
          ) : null}
          {!pendingConflict && !editing && intent === "material" ? (
            <button type="button" className="btn btn-primary" disabled={
              interactionsBusy || loading || editing || !titleDraft.trim() || !selectedMaterialTarget || materialTargetUnavailable
            } onClick={() => void saveAsMaterial()}>
              {busyKey === "material" ? strings.shareSavingMaterial : strings.shareSaveAsMaterial}
            </button>
          ) : null}
          {!pendingConflict && !editing && intent === "note" ? (
            <button type="button" className="btn btn-primary" disabled={
              interactionsBusy || loading || editing || !selectedNoteTarget || noteTargetUnavailable
            } onClick={() => { if (selectedNoteTarget) appendTo(selectedNoteTarget); }}>
              {busyKey === selectedNoteTarget?.key ? strings.sharing : strings.shareAppendNotes}
            </button>
          ) : null}
          {!pendingConflict && !editing && intent === "ai" ? (
            <button ref={processButton} type="button" className="btn btn-primary" disabled={interactionsBusy || editing} onClick={processShared}>
              {intakePending ? strings.intakeStarting : strings.intakeProcess}
            </button>
          ) : null}
        </div>
      </header>
      <div className="share-body stack">
      <section className="card stack share-preview">
        <div className="share-preview-content">
          <h2 className="share-preview-title">{titleDraft || strings.sharedContent}</h2>
          <p className="share-source-preview">{sourcePreview}</p>
        </div>
        {incoming.files.length > 0 ? (
          <p className="share-preview-attachments">
            {strings.sharedAttachments(incoming.files.length)}
          </p>
        ) : null}
        {formattedCalendarDueDate ? (
          <p className="share-preview-deadline">
            {strings.calendarDeadlinePreview(formattedCalendarDueDate)}
          </p>
        ) : null}
        <button
          ref={contentEditButton}
          type="button"
          className="btn share-preview-toggle"
          aria-expanded={contentEditing}
          aria-controls="share-content-editor"
          disabled={captureControlsDisabled || noteEditing || pendingConflict !== null}
          onClick={() => {
            if (contentEditing) {
              titleEditInput.current?.focus();
            } else {
              setTitleEditDraft(titleDraft);
              setSourceEditDraft(sourceDraft);
              setContentEditing(true);
            }
          }}
        >
          {strings.shareEditContent}
        </button>
        {contentEditing ? (
          <div id="share-content-editor" className="stack share-editor">
            <label className="field">
              <span>{strings.title}</span>
              <input
                ref={titleEditInput}
                type="text"
                value={titleEditDraft}
                disabled={captureControlsDisabled}
                onChange={(event) => setTitleEditDraft(event.target.value)}
              />
            </label>
            <label className="field">
              <span>{strings.shareSourceLabel}</span>
              <textarea
                rows={4}
                value={sourceEditDraft}
                placeholder={strings.shareSourcePlaceholder}
                disabled={captureControlsDisabled}
                onChange={(event) => setSourceEditDraft(event.target.value)}
              />
            </label>
          </div>
        ) : null}
        <button
          ref={annotationEditButton}
          type="button"
          className="btn share-preview-toggle"
          aria-expanded={noteEditing}
          aria-controls="share-annotation-editor"
          disabled={captureControlsDisabled || contentEditing || pendingConflict !== null}
          onClick={() => {
            if (noteEditing) {
              annotationEditInput.current?.focus();
            } else {
              setNoteEditDraft(note);
              setNoteEditing(true);
            }
          }}
        >
          {note.trim() ? strings.shareEditAnnotation : strings.shareAddAnnotation}
        </button>
        {noteEditing ? (
          <div id="share-annotation-editor" className="stack share-editor">
            <label className="field">
              <span>{strings.shareNoteLabel}</span>
              <textarea
                ref={annotationEditInput}
                rows={2}
                value={noteEditDraft}
                placeholder={strings.shareNotePlaceholder}
                disabled={captureControlsDisabled}
                onChange={(event) => setNoteEditDraft(event.target.value)}
              />
            </label>
          </div>
        ) : (
          note.trim() ? (
            <p className="share-annotation-preview">{note.replace(/\s+/g, " ").trim()}</p>
          ) : null
        )}
      </section>
      {!pendingConflict ? (
        <>
          <div className="share-intents" role="group" aria-label={strings.shareIntentHeading}>
            {([
              ["material", strings.shareIntentMaterial],
              ["task", strings.shareIntentTask],
              ["note", strings.shareIntentNote],
              ["ai", strings.shareProcessWithAi],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="btn"
                aria-pressed={intent === value}
                disabled={interactionsBusy || editing}
                onClick={() => {
                  setFromRecent(false);
                  setIntent(value);
                  setCaptureOpen(value === "task");
                  if (value === "task") setCaptureVisited(true);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {intent === null && recentMaterialOptions.length > 0 ? (
            <section className="share-recent-section" aria-labelledby="share-recent-shortcuts-heading">
              <h2 className="section-title" id="share-recent-shortcuts-heading">
                {strings.recentDestinations} · {strings.shareIntentMaterial}
              </h2>
              <TargetRows
                options={recentMaterialOptions}
                compact
                busyKey={captureControlsDisabled || editing || loading ? "busy" : null}
                selectedKey={null}
                onChoose={(option) => {
                  if (!destination.choose(option)) return;
                  setFromRecent(true);
                  setIntent("material");
                }}
              />
            </section>
          ) : null}
          {intent === "material" ? (
            <MaterialDestination targets={targets} disabled={captureControlsDisabled || editing}
              loading={loading} focusOnMount={fromRecent} />
          ) : null}
          {intent === "note" ? (
              <section className="stack share-note-destination" aria-labelledby="share-note-heading">
                <h2 className="section-title" id="share-note-heading">
                  {strings.shareNoteTargetsHeading}
                </h2>
                <p>
                  {selectedNoteTarget
                    ? strings.shareAppendActionHint
                    : strings.shareAppendTargetHint}
                </p>
                {selectedNoteTarget ? (
                  <p className="share-current-destination">
                    {strings.shareCurrentDestination}: <strong>{selectedNoteTarget.path}</strong>
                  </p>
                ) : null}
                {noteTargetUnavailable ? (
                  <p className="capture-error" role="alert">
                    {strings.shareDestinationUnavailable}
                  </p>
                ) : null}
                {recentNoteOptions.length > 0 ? (
                  <TargetRows
                    options={recentNoteOptions}
                    compact
                    busyKey={captureControlsDisabled || editing || loading ? "busy" : null}
                    selectedKey={selectedNoteKey}
                    onChoose={(option) => setSelectedNoteKey(option.key)}
                  />
                ) : null}
                <button
                  ref={noteSearchToggle}
                  type="button"
                  className="btn share-search-toggle"
                  aria-expanded={noteSearchOpen}
                  aria-controls="share-note-search"
                  disabled={captureControlsDisabled || editing || loading}
                  onClick={() => setNoteSearchOpen((open) => !open)}
                >
                  {strings.shareSearchNoteDestination}
                </button>
                {noteSearchOpen ? (
                  <div id="share-note-search" className="stack share-search-panel">
                    <label className="field">
                      <span>{strings.shareSearchNoteTargets}</span>
                      <input
                        ref={noteSearchInput}
                        type="search"
                        aria-label={strings.shareSearchNoteTargets}
                        value={noteQuery}
                        placeholder={strings.searchDestinationPlaceholder}
                        disabled={captureControlsDisabled || editing}
                        onChange={(event) => setNoteQuery(event.target.value)}
                      />
                    </label>
                    {noteQuery.trim() && noteSearchOptions.length === 0 ? (
                      <p className="text-muted">{strings.destinationSearchEmpty}</p>
                    ) : null}
                    {noteSearchOptions.length > 0 ? (
                      <TargetRows
                        options={noteSearchOptions}
                        busyKey={captureControlsDisabled || editing ? "busy" : null}
                        selectedKey={selectedNoteKey}
                        onChoose={chooseNoteTarget}
                      />
                    ) : null}
                  </div>
                ) : null}
              </section>
          ) : null}
        </>
      ) : null}
      {captureVisited ? (
        <section
          hidden={!captureOpen || pendingConflict !== null}
          className="section share-capture"
          aria-labelledby="share-new-heading"
        >
          <h2 className="section-title" id="share-new-heading">{strings.shareCaptureTask}</h2>
          <CaptureForm
            autoFocus={false}
            primaryActionContainer={captureOpen && !pendingConflict ? primaryActionContainer : null}
            onSavingChange={setCaptureSaving}
            onDirtyChange={setTaskDirty}
            initialTitle={titleDraft}
            initialNotes={sourceDraft}
            initialDueDate={calendarDueDate}
            showNotes
            showDueDate={calendarDueDate !== null}
            pendingFiles={incoming.files}
            prepareNotes={async (base) =>
              appendTextBlock(
                appendTextBlock(base, await resolveAttachmentBlock()),
                note.trim(),
              )
            }
            onCancel={() => { setCaptureOpen(false); setIntent(null); }}
            onCaptured={completeCapture}
          />
        </section>
      ) : null}
      {intakeError ? <p className="capture-error" role="alert">{intakeError}</p> : null}

      {pendingConflict && formattedCalendarDueDate ? (
        <section className="card stack share-deadline-conflict" role="alert">
          <p id="share-conflict-description">
            {strings.calendarDeadlineConflict(
              pendingConflict.title,
              formatExactLocalDate(pendingConflict.dueDate ?? "", locale) ??
                pendingConflict.dueDate ??
                "",
              formattedCalendarDueDate,
            )}
          </p>
        </section>
      ) : null}
      {error ? <p className="capture-error" role="alert">{error}</p> : null}
      {!pendingConflict && loading ? <LoadingState /> : null}
      {!pendingConflict && loadError ? (
        <ErrorState
          message={loadError}
          onRetry={() => {
            projectsState.reload();
            tasksState.reload();
          }}
        />
      ) : null}
      </div>
    </div>
  );
}
