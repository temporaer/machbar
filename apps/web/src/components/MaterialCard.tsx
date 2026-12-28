import type { Task } from "@machbar/shared";
import { useWorkItemCommands } from "../lib/useWorkItemCommands";
import { parseReferenceContent } from "../lib/referenceContent";
import { useStrings } from "../lib/strings";
import { MarkdownNotes } from "./MarkdownNotes";
import { PaperlessAttachmentStrip } from "./PaperlessAttachmentStrip";
import { IconActionGlyph } from "./IconActionButton";

function sourceDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function MaterialCard({
  task,
  context,
  paperlessUiBaseUrl,
  keyboardNavigable = false,
  inline = false,
  registerWorkItem,
}: {
  task: Task;
  context?: string | undefined;
  paperlessUiBaseUrl?: string | null;
  keyboardNavigable?: boolean;
  inline?: boolean;
  registerWorkItem?: boolean;
}) {
  const strings = useStrings();
  const dispatch = useWorkItemCommands();
  const content = parseReferenceContent(task.notes);
  const primaryWebLinkDomain = content.primaryWebLink
    ? sourceDomain(content.primaryWebLink.url)
    : "";
  const primaryWebLinkLabelMatchesDomain =
    content.primaryWebLink?.label.toLowerCase().replace(/^www\./, "") ===
    primaryWebLinkDomain.toLowerCase();
  const icon = content.primaryWebLink
    ? "openProject"
    : content.paperlessAttachments.length > 0
      ? "attachment"
      : "notes";

  return (
    <article
      className={`material-card${inline ? " material-card-inline" : ""}`}
      data-workitem-id={keyboardNavigable && registerWorkItem !== false ? task.id : undefined}
      data-workitem-role={keyboardNavigable && registerWorkItem !== false ? "task" : undefined}
    >
      <div className="material-card-heading">
        <span className="material-card-icon" aria-hidden="true">
          <IconActionGlyph kind={icon} />
        </span>
        <span className="material-card-kind">{strings.materialLabel}</span>
        <button
          type="button"
          className={`material-card-open${keyboardNavigable ? " task-row-main" : ""}`}
          aria-label={`${strings.openMaterial}: ${task.title}`}
          onClick={() => dispatch({ type: "task.open", taskId: task.id })}
        >
          {task.title}
        </button>
      </div>
      {context ? <p className="material-card-context">{context}</p> : null}
      {content.primaryWebLink ? (
        <a
          className="material-card-source"
          href={content.primaryWebLink.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${strings.openLink}: ${content.primaryWebLink.label}${
            !primaryWebLinkLabelMatchesDomain ? `, ${primaryWebLinkDomain}` : ""
          }`}
        >
          <span>{content.primaryWebLink.label}</span>
          {!primaryWebLinkLabelMatchesDomain ? (
            <span className="material-card-source-domain">
              {primaryWebLinkDomain}
            </span>
          ) : null}
          <span aria-hidden="true">↗</span>
        </a>
      ) : null}
      {content.remainingText ? (
        <MarkdownNotes
          value={content.remainingText}
          className="material-card-notes"
          allowExternalImages={false}
        />
      ) : null}
      {content.paperlessAttachments.length > 0 ? (
        <PaperlessAttachmentStrip
          attachments={content.paperlessAttachments}
          paperlessUiBaseUrl={paperlessUiBaseUrl}
        />
      ) : null}
    </article>
  );
}
