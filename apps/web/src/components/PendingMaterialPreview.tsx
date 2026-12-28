import { useStrings } from "../lib/strings";

function fileBadge(file: File): string {
  if (file.type.startsWith("image/")) return "IMG";
  if (file.type === "application/pdf") return "PDF";
  return "FILE";
}

export function PendingMaterialPreview({
  files,
  onCrop,
  onRemove,
  disabled = false,
}: {
  files: readonly File[];
  onCrop?: ((file: File, index: number) => void) | undefined;
  onRemove?: (file: File, index: number) => void;
  disabled?: boolean;
}) {
  const strings = useStrings();
  if (files.length === 0) return null;

  return (
    <section
      className="pending-material-preview"
      aria-label={strings.pendingAttachments(files.length)}
    >
      {files.map((file, index) => (
        <figure className="pending-material-item" key={`${file.name}-${file.size}-${index}`}>
          <span className="pending-material-file" aria-hidden="true">
            {fileBadge(file)}
          </span>
          <figcaption>
            <strong>{file.name}</strong>
            <small>{strings.pendingUpload}</small>
            {onCrop && file.type.startsWith("image/") ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost pending-material-crop"
                disabled={disabled}
                onClick={() => onCrop(file, index)}
              >
                {strings.cropImage}
              </button>
            ) : null}
            {onRemove ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={disabled}
                aria-label={`${strings.remove}: ${file.name}`}
                onClick={() => onRemove(file, index)}
              >
                {strings.remove}
              </button>
            ) : null}
          </figcaption>
        </figure>
      ))}
    </section>
  );
}
