import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useRefresh } from "../lib/refresh";
import { useIdentity } from "../lib/identity";
import {
  appendTextBlock,
  parseWebShareTarget,
  shareDraftBlock,
  shareTargetToCaptureDraft,
  shareTargetToSource,
  shareTargetToTextBlock,
  type WebShareTarget,
} from "../lib/shareTarget";
import { readRecentNoteTargets, rememberNoteTarget } from "../lib/recentShareTargets";
import { useStrings } from "../lib/strings";
import type { Strings } from "../lib/strings";
import { CaptureForm, type CaptureResult } from "../components/CaptureForm";
import { CaptureExitGuard } from "../components/CaptureExitGuard";
import { ErrorState, LoadingState } from "../components/AsyncStates";
import { useLocale } from "../lib/locale";
import {
  isStaleWriteConflict,
  localizedErrorMessage,
} from "../lib/errorMessage";
import { parseGoogleCalendarShare } from "../lib/googleCalendarShare";
import { IntakeSourceSuspended } from "../lib/intakeSource";
import { useStartIntake } from "../lib/useStartIntake";
import { formatExactLocalDate } from "../lib/relativeDate";
import {
  deletePendingShareTarget,
  readPendingShareTarget,
} from "../lib/pendingShareTarget";
import { useCaptureNotes } from "../lib/useCaptureNotes";
import { useMaterialFiling } from "../lib/useMaterialFiling";
import { useVisualViewport } from "../lib/useVisualViewport";
import { MaterialDestination, TargetRows } from "../components/MaterialDestination";
import { appendSharedNotes, searchDestinations, shareNoteAction, type ShareOption } from "../lib/shareDestination";

interface CompletedShare {
  kind: "task" | "project";
  id: number;
  title: string;
  material?: boolean;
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
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const navigate = useNavigate();
  const { bump } = useRefresh();
  const { start: startIntake, pending: intakePending, error: intakeError } = useStartIntake();
  const suspended = useContext(IntakeSourceSuspended);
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
  const calendarMetadata = useMemo(
    () => parseGoogleCalendarShare(incoming, { locale }),
    [incoming, locale],
  );
  const calendarDueDate = calendarMetadata?.dueDate ?? null;
  const formattedCalendarDueDate = calendarDueDate
    ? formatExactLocalDate(calendarDueDate, locale)
    : null;
  const [captureVisited, setCaptureVisited] = useState(false);
  const [intent, setIntent] = useState<"material" | "task" | "note" | "ai" | null>(null);
  const captureOpen = intent === "task";
  const [captureSaving, setCaptureSaving] = useState(false);
  const [taskDirty, setTaskDirty] = useState(false);
  const [primaryActionContainer, setPrimaryActionContainer] = useState<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<
    { kind: "note"; note: string } | { kind: "content"; title: string; source: string } | null
  >(null);
  const noteEditing = editor?.kind === "note";
  const contentEditing = editor?.kind === "content";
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
  const [selectedNoteKey, setSelectedNoteKey] = useState<string | null>(null);
  const prepareNotes = useCaptureNotes(incoming.files, note);
  useVisualViewport(pageRef, "share", !completed && !suspended);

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
  const targets = useMaterialFiling({
    source: "share",
    onPendingChange: pending => setBusyKey(pending ? "material" : null),
    onError: setError,
  });
  const { allOptions, destination, loading, loadError, reload } = targets;
  const { selectedTarget: selectedMaterialTarget, recentOptions: recentMaterialOptions } = destination;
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
  const noteSearchOptions = useMemo(
    () => searchDestinations(allOptions, noteQuery, locale),
    [allOptions, locale, noteQuery],
  );

  const completeShare = (option: ShareOption) => {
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

  const shareContentText = () =>
    shareDraftBlock(
      incoming.title || incoming.text || titleDraft.trim() !== captureDraft.title
        ? titleDraft
        : "",
      sourceDraft,
    );

  const saveAsMaterial = async () => {
    if (busyKey || intakePending) return;
    const task = await targets.saveMaterial({ title: titleDraft }, () => prepareNotes(sourceDraft));
    if (!task) return;
    setCompleted({ kind: "task", id: task.id, title: task.title, material: true });
    setPendingConflict(null);
    clearPendingShare();
  };

  const applyTo = async (
    option: ShareOption,
    deadlineAction: "append" | "calendar",
  ) => {
    if (busyKey || intakePending) return;
    setBusyKey(option.key);
    setError(null);
    try {
      const resolvedBlock = await prepareNotes(shareContentText());
      if (!active.current) return;
      await appendSharedNotes(option, resolvedBlock, deadlineAction === "calendar" ? calendarDueDate : null);
      void bump().catch(() => undefined);
      if (!active.current) return;
      rememberNoteTarget({ kind: option.kind, id: option.id });
      completeShare(option);
    } catch (cause) {
      if (!active.current) return;
      if (isStaleWriteConflict(cause)) {
        bump();
        setPendingConflict(null);
      }
      setError(localizedErrorMessage(cause, strings));
    } finally {
      if (active.current) setBusyKey(null);
    }
  };

  const appendTo = (option: ShareOption) => {
    const action = shareNoteAction(option, calendarDueDate);
    if (action !== "confirm") {
      void applyTo(option, action);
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
    void startIntake({ text, files: incoming.files }, clearPendingShare);
  };

  const completeCapture = (result: CaptureResult) => {
    setCompleted({ kind: "task", id: result.task.id, title: result.task.title });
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

  const interactionsBusy = busyKey !== null || intakePending || captureSaving;
  const captureControlsDisabled = interactionsBusy || captureOpen;
  const editing = editor !== null;
  const dirty = taskDirty || titleDraft !== captureDraft.title || sourceDraft !== shareTargetToSource(incoming) ||
    note !== "" || (contentEditing && (editor.title !== titleDraft || editor.source !== sourceDraft)) ||
    (noteEditing && editor.note !== note);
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
                    setTitleDraft(editor.title);
                    setSourceDraft(editor.source);
                  } else {
                    setNote(editor.note);
                  }
                  setEditor(null);
                }}>
                {strings.shareSaveEdits}
              </button>
              <button type="button" className="btn" disabled={captureControlsDisabled}
                onClick={() => setEditor(null)}>
                {strings.shareCancelEdits}
              </button>
            </div>
          ) : null}
          {!pendingConflict && !editing && intent === "material" ? (
            <button type="button" className="btn btn-primary" disabled={
              interactionsBusy || loading || editing || !titleDraft.trim() || !selectedMaterialTarget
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
              setEditor({ kind: "content", title: titleDraft, source: sourceDraft });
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
                value={editor.title}
                disabled={captureControlsDisabled}
                onChange={(event) => setEditor({ ...editor, title: event.target.value })}
              />
            </label>
            <label className="field">
              <span>{strings.shareSourceLabel}</span>
              <textarea
                rows={4}
                value={editor.source}
                placeholder={strings.shareSourcePlaceholder}
                disabled={captureControlsDisabled}
                onChange={(event) => setEditor({ ...editor, source: event.target.value })}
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
              setEditor({ kind: "note", note });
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
                value={editor.note}
                placeholder={strings.shareNotePlaceholder}
                disabled={captureControlsDisabled}
                onChange={(event) => setEditor({ ...editor, note: event.target.value })}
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
              focusOnMount={fromRecent} />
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
            prepareNotes={prepareNotes}
            onCancel={() => setIntent(null)}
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
          onRetry={reload}
        />
      ) : null}
      </div>
    </div>
  );
}
