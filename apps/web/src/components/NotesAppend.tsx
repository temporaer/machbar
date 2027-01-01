import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MarkdownEditor } from "./MarkdownEditor";
import { useIdentity } from "../lib/identity";
import { useStrings } from "../lib/strings";
import { stampNote } from "../lib/noteEntries";
import { isReadAccessError, localizedErrorMessage } from "../lib/errorMessage";

/** A draft-only composer; task/project actions own persistence and invalidation. */
export function NotesAppend({
  onAppend,
  onAttachmentPendingChange,
  primaryActionContainer,
  disabled = false,
}: {
  onAppend: (content: string) => Promise<unknown>;
  onAttachmentPendingChange?: (pending: boolean) => void;
  primaryActionContainer?: HTMLElement | null;
  disabled?: boolean;
}) {
  const strings = useStrings();
  const { currentMember } = useIdentity();
  const [open, setOpen] = useState(false),
    [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const submit = async () => {
    if (!mounted.current || pending || disabled || !draft.trim()) return;
    setPending(true);
    setError(null);
    try {
      const result = await onAppend(
        stampNote(draft, currentMember?.name ?? "Unknown actor"),
      );
      if (!mounted.current) return;
      if (result === false || result === null || result === undefined)
        throw new Error(strings.error);
      setDraft("");
      setOpen(false);
    } catch (cause) {
      if (!mounted.current) return;
      if (isReadAccessError(cause)) {
        setDraft("");
        setOpen(false);
      }
      setError(localizedErrorMessage(cause, strings));
    } finally {
      if (mounted.current) setPending(false);
    }
  };
  const action = (
    <button
      type="button"
      className="btn btn-sm btn-primary"
      disabled={disabled || pending || !draft.trim()}
      onClick={() => void submit()}
    >
      {strings.appendNote}
    </button>
  );
  return (
    <div className="notes-append">
      {!open ? (
        <button
          type="button"
          className="btn btn-sm"
          disabled={disabled}
          onClick={() => { setError(null); setOpen(true); }}
        >
          {strings.appendNote}
        </button>
      ) : (
        <>
          <MarkdownEditor
            onAttachmentPendingChange={onAttachmentPendingChange}
            aria-label={strings.appendNote}
            value={draft}
            onChange={setDraft}
            rows={3}
            disabled={disabled || pending}
          />
          <div className="row">
            <button
              type="button"
              className="btn btn-sm"
              disabled={pending}
              onClick={() => {
                setOpen(false);
                setError(null);
              }}
            >
              {strings.cancel}
            </button>
            {primaryActionContainer ? createPortal(action, primaryActionContainer) : action}
          </div>
        </>
      )}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
