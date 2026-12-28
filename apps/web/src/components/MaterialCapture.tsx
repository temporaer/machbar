import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CreationIntent } from "../lib/api";
import { isReadAccessError, isStaleWriteConflict, localizedErrorMessage } from "../lib/errorMessage";
import { useIdentity } from "../lib/identity";
import { useRefresh } from "../lib/refresh";
import { fileMaterial } from "../lib/shareDestination";
import { useStrings } from "../lib/strings";
import { ErrorState, LoadingState } from "./AsyncStates";
import { MarkdownEditor } from "./MarkdownEditor";
import { MaterialDestination, useFilingTargets } from "./MaterialDestination";

export function MaterialCapture({
  projectId, defaultScope, pending, onPendingChange, onDirtyChange, header, prepareNotes, onSaved,
}: {
  projectId: number | null;
  defaultScope: "work" | undefined;
  pending: boolean;
  onPendingChange: (value: boolean) => void;
  onDirtyChange: (value: boolean) => void;
  header: HTMLElement | null;
  prepareNotes: (notes: string) => Promise<string>;
  onSaved: (task: Awaited<ReturnType<typeof fileMaterial>>) => void;
}) {
  const strings = useStrings();
  const { currentMemberId } = useIdentity();
  const { bump } = useRefresh();
  const formId = useId();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const dirty = title !== "" || notes !== "";
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  const [error, setError] = useState<string | null>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (header && error) feedback.current?.scrollIntoView?.({ block: "nearest" });
  }, [header, error]);
  const intent = useRef<CreationIntent>({});
  const targets = useFilingTargets();
  const { projectsState, tasksState, destination, allOptions } = targets;
  const loading = projectsState.loading || tasksState.loading;
  const loadError = projectsState.error || tasksState.error || projectsState.refreshError || tasksState.refreshError;
  const initialProject = useRef(projectId);
  useEffect(() => {
    if (initialProject.current === null || projectsState.loading ||
        projectsState.refreshing || projectsState.error || projectsState.refreshError) return;
    const project = allOptions.find(option => option.kind === "project" && option.id === initialProject.current);
    initialProject.current = null;
    if (project) destination.choose(project);
    else setError(strings.shareDestinationUnavailable);
  }, [allOptions, destination, projectsState, strings]);

  const { selectedTarget, projectId: selectedProject } = destination;
  const current = useRef(selectedTarget);
  useLayoutEffect(() => {
    current.current = selectedTarget;
    return () => { current.current = null; };
  }, [selectedTarget]);
  const save = async () => {
    if (!header || !title.trim() || pending || loading) return;
    if (!selectedTarget || selectedProject === null) {
      setError(strings.captureMaterialProjectRequired);
      return;
    }
    onPendingChange(true);
    setError(null);
    try {
      const prepared = await prepareNotes(notes);
      if (current.current?.key !== selectedTarget.key || current.current.projectId !== selectedProject) {
        setError(strings.shareDestinationUnavailable);
        return;
      }
      const task = await fileMaterial(selectedTarget, selectedProject, {
        title: title.trim(),
        ...(prepared ? { notes: prepared } : {}),
        createdByMemberId: currentMemberId,
        ...(defaultScope ? { scope: defaultScope } : {}),
      }, intent.current);
      intent.current = {};
      setTitle("");
      setNotes("");
      onSaved(task);
    } catch (cause) {
      if (isStaleWriteConflict(cause) || isReadAccessError(cause)) {
        destination.clear();
        bump();
      }
      setError(localizedErrorMessage(cause, strings));
    } finally {
      onPendingChange(false);
    }
  };

  return (
    <form id={formId} className="stack" onSubmit={event => { event.preventDefault(); void save(); }}>
      {header && createPortal(
        <button type="submit" form={formId} className="btn btn-primary" disabled={!title.trim() || pending || loading}>
          {pending ? strings.shareSavingMaterial : strings.saveAsMaterial}
        </button>, header,
      )}
      <label className="field">
        {strings.title}
        <input disabled={pending} value={title} onChange={event => setTitle(event.target.value)} />
      </label>
      <div className="field">
        <label>{strings.notes}</label>
        <MarkdownEditor id="material-notes" aria-label={strings.notes} value={notes} onChange={setNotes}
          rows={5} disabled={pending} toolbarLabel={strings.markdownToolbar} />
      </div>
      {loading && <LoadingState />}
      {loadError && <ErrorState message={loadError} onRetry={() => {
        setError(null);
        projectsState.reload();
        tasksState.reload();
      }} />}
      {error && <p ref={feedback} className="capture-error" role="alert">{error}</p>}
      <MaterialDestination targets={targets} disabled={pending} loading={loading} onChoose={() => setError(null)} />
    </form>
  );
}
