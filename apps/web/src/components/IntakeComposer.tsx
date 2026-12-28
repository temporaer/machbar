import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStrings } from "../lib/strings";
import { useStartIntake } from "../lib/useStartIntake";
import { PendingMaterialPreview } from "./PendingMaterialPreview";

export function IntakeComposer({
  initialFile = null,
  defaultScope,
  onCropPendingFile,
  onRemovePendingFile,
  onCancel,
  active = true,
  primaryActionContainer,
  onPendingChange,
  onDirtyChange,
  mediaSource = false,
}: {
  initialFile?: File | null;
  defaultScope?: "work";
  onCropPendingFile?: (file: File, onApply: (croppedFile: File) => void, seeded: boolean) => void;
  onRemovePendingFile?: () => void;
  onCancel: () => void;
  active?: boolean;
  primaryActionContainer?: HTMLElement | null;
  onPendingChange?: (pending: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  mediaSource?: boolean;
}) {
  const strings = useStrings();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<readonly File[]>(
    initialFile ? [initialFile] : [],
  );
  const seededFile = useRef(initialFile);
  const dirty = text !== "" || files.length > 0;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => {
    const previous = seededFile.current;
    if (previous === initialFile) return;
    seededFile.current = initialFile;
    setFiles((current) => {
      const index = previous ? current.indexOf(previous) : -1;
      if (index < 0) return initialFile ? [initialFile, ...current] : current;
      if (!initialFile) return current.filter((_, fileIndex) => fileIndex !== index);
      return current.map((file, fileIndex) => fileIndex === index ? initialFile : file);
    });
  }, [initialFile]);
  const { start, pending, error } = useStartIntake(onPendingChange);
  const disabled = pending || (mediaSource
    ? !initialFile || !files.includes(initialFile)
    : !text.trim() && files.length === 0);
  if (!active) return null;
  const processAction = (
    <button
      type="button"
      className="btn btn-primary"
      disabled={disabled}
      onClick={() => void start({ text, files, ...(defaultScope ? { scope: defaultScope } : {}) }).catch(() => undefined)}
    >
      {pending ? strings.intakeStarting : strings.intakeProcess}
    </button>
  );
  return (
    <div className="stack intake-composer">
      <label className="field">
        <span>{mediaSource ? strings.captureMediaInstruction : strings.intakeTextLabel}</span>
        <textarea
          value={text}
          disabled={pending}
          placeholder={strings.intakeTextPlaceholder}
          onChange={(event) => setText(event.target.value)}
          rows={6}
        />
      </label>
      {!mediaSource ? <label className="field">
        <span>{strings.chooseFile}</span>
        <input
          type="file"
          multiple
          disabled={pending}
          onChange={(event) => {
            const selected = Array.from(event.target.files ?? []);
            if (selected.length) setFiles((current) => [...current, ...selected]);
            event.target.value = "";
          }}
        />
      </label> : null}
      {!mediaSource ? <PendingMaterialPreview
        files={files}
        disabled={pending}
        onRemove={(file, index) => {
          if (file === seededFile.current && index === files.indexOf(file)) onRemovePendingFile?.();
          setFiles(current => current.filter((_, position) => position !== index));
        }}
        onCrop={onCropPendingFile ? (file, index) => {
          const seeded = file === seededFile.current && index === files.indexOf(seededFile.current);
          onCropPendingFile(file, (croppedFile) => {
            if (seeded && seededFile.current === file) seededFile.current = croppedFile;
            setFiles((current) => current.map((entry, position) =>
              position === index && entry === file ? croppedFile : entry
            ));
          }, seeded);
        } : undefined}
      /> : null}
      {error ? <p className="capture-error" role="alert">{error}</p> : null}
      <div className="row">
        {primaryActionContainer ? createPortal(processAction, primaryActionContainer) : processAction}
        <button type="button" className="btn" disabled={pending} onClick={onCancel}>
          {strings.cancel}
        </button>
      </div>
    </div>
  );
}
