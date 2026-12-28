import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMaterialFiling } from "../lib/useMaterialFiling";
import { useIdentity } from "../lib/identity";
import type { Task } from "@machbar/shared";
import { useStrings } from "../lib/strings";
import { ErrorState, LoadingState } from "./AsyncStates";
import { MarkdownEditor } from "./MarkdownEditor";
import { MaterialDestination } from "./MaterialDestination";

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
  onSaved: (task: Task) => void;
}) {
  const strings = useStrings();
  const { currentMemberId } = useIdentity();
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
  const targets = useMaterialFiling({ source: "capture", projectId, onPendingChange, onError: setError });
  const { loading, loadError, reload } = targets;
  const save = async () => {
    if (!header || pending) return;
    const task = await targets.saveMaterial({
      title, createdByMemberId: currentMemberId, ...(defaultScope ? { scope: defaultScope } : {}),
    }, () => prepareNotes(notes));
    if (!task) return;
    setTitle("");
    setNotes("");
    onSaved(task);
  };

  return (
    <form id={formId} className="stack" onSubmit={event => {
      event.preventDefault();
      if (event.target !== event.currentTarget) return;
      void save();
    }}>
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
        reload();
      }} />}
      {error && <p ref={feedback} className="capture-error" role="alert">{error}</p>}
      <MaterialDestination targets={targets} disabled={pending} onChoose={() => setError(null)} />
    </form>
  );
}
