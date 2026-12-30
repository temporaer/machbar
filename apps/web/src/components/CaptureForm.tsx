import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { taskSizes } from "@machbar/shared";
import { api, type CreationIntent } from "../lib/api";
import { useIdentity } from "../lib/identity";
import { useStrings } from "../lib/strings";
import { localizedErrorMessage } from "../lib/errorMessage";
import { createCapturedTask, suggestedCaptureReadiness, type CaptureReadiness } from "../lib/taskCapture";
import { MarkdownEditor } from "./MarkdownEditor";
import { HumanDateInput } from "./HumanDateInput";
import { PendingMaterialPreview } from "./PendingMaterialPreview";
import { useLocale } from "../lib/locale";
import { formatExactLocalDate } from "../lib/relativeDate";
import { useAsync } from "../lib/useAsync";
import { useRefresh } from "../lib/refresh";
import {
  autoResolvedCaptureTokens,
  captureSyntaxSuggestions,
  mergeResolvedCaptureTokens,
  resolvedCaptureMetadata,
  stripResolvedTokens,
  modifierCaptureToken,
  type ResolvedCaptureToken,
} from "../lib/captureSyntax";
import { MemberChoiceGroup } from "./MemberChoiceGroup";
import { PriorityChoiceGroup } from "./PriorityChoiceGroup";
import { ScheduleShortcuts } from "./ScheduleShortcuts";
import { DestinationPicker } from "./DestinationPicker";
import { rememberDestination } from "../lib/recentDestinations";
import {
  emptySepaTransferDraft,
  SepaTransferFields,
  sepaTransferFromDraft,
  sepaValidationMessage,
} from "./SepaTransferFields";

export type CaptureResult = Awaited<ReturnType<typeof createCapturedTask>>;

export type CaptureFormProps = {
  onSavingChange?: (saving: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  initialTitle?: string;
  initialNotes?: string;
  initialDueDate?: string | null;
  projectId?: number | null;
  parentTaskId?: number | null;
  showNotes?: boolean;
  showDueDate?: boolean;
  autoFocus?: boolean;
  prepareNotes?: (notes: string) => Promise<string>;
  pendingFiles?: readonly File[];
  onCaptured: (result: CaptureResult) => void;
  primaryActionContainer?: HTMLElement | null;
  secondaryAction?: { label: string; onClick: () => void };
  captureActions?: {
    photoLabel: string;
    fileLabel: string;
    onPhoto: () => void;
    onFile: () => void;
  };
  /** Set on capture only when the currently active view is the Work
   * scope; omitted (server default `"household"` applies) otherwise. */
  defaultScope?: "work";
} & (
  | {
      mode: "thought";
      onCancel?: never;
      thoughtDraft?: { key: number; title: string; onChange: (title: string) => void };
    }
  | { mode?: "standard"; onCancel: () => void; thoughtDraft?: never }
);

/** Shared Capture editor for Quick Add, incoming shares, and guided thoughts. */
export function CaptureForm({
  mode = "standard",
  onSavingChange,
  onDirtyChange,
  initialTitle = "",
  initialNotes = "",
  initialDueDate = null,
  projectId,
  parentTaskId,
  showNotes = false,
  showDueDate = false,
  autoFocus = true,
  prepareNotes,
  pendingFiles = [],
  onCancel,
  onCaptured,
  primaryActionContainer,
  secondaryAction,
  captureActions,
  defaultScope,
  thoughtDraft,
}: CaptureFormProps) {
  const strings = useStrings();
  const { bump } = useRefresh();
  const formId = useId();
  const isThought = mode === "thought";
  const { locale } = useLocale();
  const creationIntents = useRef(new Map<number | undefined, CreationIntent>());
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const [localTitle, setTitle] = useState(initialTitle);
  const title = thoughtDraft?.title ?? localTitle;
  const previousInitialTitle = useRef(initialTitle);
  const previousInitialNotes = useRef(initialNotes);
  const activeDraftKey = useRef(thoughtDraft?.key);
  activeDraftKey.current = thoughtDraft?.key;
  const [titleCursor, setTitleCursor] = useState(initialTitle.length);
  const [selectedTokens, setSelectedTokens] = useState<ResolvedCaptureToken[]>([]);
  const [notes, setNotes] = useState(initialNotes);
  const [sepaDraft, setSepaDraft] = useState(emptySepaTransferDraft);
  const [dueDate, setDueDate] = useState<string | null>(initialDueDate);
  const [deliberateDueDate, setDeliberateDueDate] = useState(false);
  const [readinessOverride, setReadinessOverride] = useState<CaptureReadiness | null>(null);
  const [dueDateValid, setDueDateValid] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [priority, setPriority] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const focusAfterSave = useRef<number | undefined | null>(null);
  const [error, setError] = useState<{ message: string; draftKey: number | undefined } | null>(null);
  const [projectDestinationOverride, setProjectDestinationOverride] = useState<
    number | null | undefined
  >(undefined);
  const [openModifier, setOpenModifier] = useState<
    "member" | "context" | "schedule" | "project" | null
  >(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const dirty = title !== initialTitle || notes !== initialNotes || dueDate !== initialDueDate ||
    !dueDateValid || selectedTokens.length > 0 || priority !== null || projectDestinationOverride !== undefined ||
    readinessOverride !== null || deliberateDueDate ||
    Object.values(sepaDraft).some((value) => value !== "");
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => {
    const previousTitle = previousInitialTitle.current;
    if (previousTitle === initialTitle) return;
    previousInitialTitle.current = initialTitle;
    if (localTitle === previousTitle && selectedTokens.length === 0) {
      setTitle(initialTitle);
      setTitleCursor(initialTitle.length);
    }
  }, [initialTitle, localTitle, selectedTokens.length]);
  useEffect(() => {
    const previousNotes = previousInitialNotes.current;
    if (previousNotes === initialNotes) return;
    previousInitialNotes.current = initialNotes;
    if (notes === previousNotes) setNotes(initialNotes);
  }, [initialNotes, notes]);
  useEffect(() => {
    if (saving || focusAfterSave.current === null) return;
    if (focusAfterSave.current === activeDraftKey.current) titleInputRef.current?.focus();
    focusAfterSave.current = null;
  }, [saving]);
  const { currentMemberId, members } = useIdentity();
  const { data: tags } = useAsync(() => isThought ? Promise.resolve([]) : api.getTags(), [isThought]);
  const projectsRead = useAsync(() => isThought ? Promise.resolve([]) : api.getProjects(), [isThought]);
  const projects = projectsRead.data;
  const availableProjects = useMemo(
    () => (projects ?? []).filter((project) => defaultScope === undefined || project.scope === defaultScope),
    [defaultScope, projects],
  );
  const { data: homeAssistant } = useAsync(() => isThought ? Promise.resolve(null) : api.getHomeAssistantStatus(), [isThought]);
  const automaticTokens = useMemo(
    () => isThought ? [] : autoResolvedCaptureTokens(title, locale),
    [isThought, locale, title],
  );
  const resolvedTokens = useMemo(
    () =>
      mergeResolvedCaptureTokens(
        selectedTokens.filter((token) => title.slice(token.start, token.end) === token.raw),
        automaticTokens,
      ),
    [automaticTokens, selectedTokens, title],
  );
  const deliberateTokens = selectedTokens.filter((token) => title.slice(token.start, token.end) === token.raw);
  const deliberateMetadata = resolvedCaptureMetadata(deliberateTokens);
  const syntaxMetadata = {
    ...resolvedCaptureMetadata(resolvedTokens),
    ...(deliberateMetadata.scheduledDate != null ? { scheduledDate: deliberateMetadata.scheduledDate } : {}),
    ...(deliberateMetadata.size != null ? { size: deliberateMetadata.size } : {}),
    ...(deliberateDueDate ? { dueDate } : {}),
  };
  const readiness = readinessOverride ?? suggestedCaptureReadiness({
    dueDate: deliberateDueDate && dueDateValid && dueDate !== null,
    scheduledDate: deliberateMetadata.scheduledDate != null,
    owner: deliberateMetadata.ownerMemberId != null,
    priority: priority !== null,
    context: deliberateMetadata.contextIds.length > 0,
    size: deliberateMetadata.size != null,
  });
  const capturedTitle = isThought ? title.trim() : stripResolvedTokens(title, resolvedTokens);
  const effectiveProjectId =
    syntaxMetadata.projectId ??
    (projectDestinationOverride !== undefined
      ? projectDestinationOverride
      : projectId ?? null);
  const effectiveProject = availableProjects.find(
    (project) => project.id === effectiveProjectId,
  );
  const selectedProjectUnavailable =
    effectiveProjectId !== null && projects !== null && effectiveProject === undefined;
  const suggestions = useMemo(
    () =>
      isThought ? [] : captureSyntaxSuggestions({
        input: title,
        cursor: titleCursor,
        locale,
        members,
        tags: tags ?? [],
        contexts: homeAssistant?.contexts ?? [],
        stories: projects ?? [],
      }),
    [isThought, homeAssistant?.contexts, locale, members, projects, tags, title, titleCursor],
  );
  const createTask = async () => {
    if (!capturedTitle || saving || !dueDateValid) return;
    let sepaTransfer;
    try {
      sepaTransfer = isThought ? null : sepaTransferFromDraft(sepaDraft);
    } catch (cause) {
      setError({ message: sepaValidationMessage(cause, strings), draftKey: thoughtDraft?.key });
      return;
    }
    const intentKey = thoughtDraft?.key;
    const intent = creationIntents.current.get(intentKey) ?? {};
    creationIntents.current.set(intentKey, intent);
    setSaving(true);
    onSavingChange?.(true);
    setError(null);
    try {
      const preparedNotes = !isThought && prepareNotes ? await prepareNotes(notes) : notes;
      if (!active.current) return;
      if (effectiveProjectId !== null) {
        const currentProjects = await projectsRead.reloadWithResult();
        if (!active.current) return;
        const currentProject = currentProjects?.find((project) =>
          project.id === effectiveProjectId &&
          (defaultScope === undefined || project.scope === defaultScope),
        );
        if (!currentProject) {
          setError({ message: strings.captureDestinationUnavailable, draftKey: thoughtDraft?.key });
          return;
        }
      }
      const result = await createCapturedTask(isThought
        ? { mode, title: capturedTitle, currentMemberId }
        : {
            mode, title: capturedTitle, currentMemberId,
            notes: preparedNotes,
            projectId: effectiveProjectId, parentTaskId: parentTaskId ?? null,
            scope: defaultScope, dueDate, priority, readiness, metadata: syntaxMetadata,
            ...(sepaTransfer ? { sepaTransfer } : {}),
          }, intent);
      void bump().catch(() => undefined);
      if (!active.current) return;
      rememberDestination("project", effectiveProjectId);
      creationIntents.current.delete(intentKey);
      onCaptured(result);
      if (isThought && activeDraftKey.current === thoughtDraft?.key) {
        focusAfterSave.current = thoughtDraft?.key;
      }
    } catch (cause) {
      if (active.current) setError({ message: localizedErrorMessage(cause, strings), draftKey: thoughtDraft?.key });
    } finally {
      if (active.current) {
        setSaving(false);
        onSavingChange?.(false);
      }
    }
  };

  const focusTitle = () => {
    requestAnimationFrame(() => titleInputRef.current?.focus());
  };

  const selectModifier = (token: ResolvedCaptureToken) => {
    setSelectedTokens((current) =>
      mergeResolvedCaptureTokens(
        current.filter((candidate) => candidate.kind !== token.kind),
        [token],
      ),
    );
    setOpenModifier(null);
    focusTitle();
  };

  const clearModifier = (kind: "scheduledDate" | "size") => {
    const textTokens = resolvedTokens
      .filter((token) => token.kind === kind && token.raw && title.slice(token.start, token.end) === token.raw)
      .sort((a, b) => a.start - b.start);
    const whitespace = new Set<number>();
    for (const token of textTokens) {
      if (/\s/.test(title[token.end] ?? "") && !whitespace.has(token.end)) {
        whitespace.add(token.end);
      } else if (/\s/.test(title[token.start - 1] ?? "") && !whitespace.has(token.start - 1)) {
        whitespace.add(token.start - 1);
      }
    }
    const ranges = textTokens
      .map((token) => ({ start: token.start, end: token.end }))
      .concat([...whitespace].map((position) => ({ start: position, end: position + 1 })))
      .sort((a, b) => a.start - b.start)
      .reduce<Array<{ start: number; end: number }>>((merged, range) => {
        const previous = merged.at(-1);
        if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
        else merged.push({ ...range });
        return merged;
      }, []);
    let nextTitle = title;
    for (const range of [...ranges].reverse()) {
      nextTitle = `${nextTitle.slice(0, range.start)}${nextTitle.slice(range.end)}`;
    }
    const adjustPosition = (position: number) => {
      let removed = 0;
      for (const range of ranges) {
        if (position >= range.end) removed += range.end - range.start;
        else if (position > range.start) return range.start - removed;
      }
      return position - removed;
    };
    setTitle(nextTitle);
    setTitleCursor(adjustPosition(titleCursor));
    setSelectedTokens((current) =>
      current.flatMap((token) => {
        if (token.kind === kind) return [];
        if (!token.raw) return [token];
        const shift = ranges.reduce(
          (total, range) => total + (range.end <= token.start ? range.end - range.start : 0),
          0,
        );
        return [{ ...token, start: token.start - shift, end: token.end - shift }];
      }),
    );
  };

  const toggleContextModifier = (contextId: number) => {
    const context = homeAssistant?.contexts.find((candidate) => candidate.id === contextId);
    if (!context) return;
    setSelectedTokens((current) => {
      const selected = current.filter((token) => token.kind === "context");
      const selectedIds = new Set(
        selected.map((token) => ("context" in token ? token.context.id : null)),
      );
      if (selectedIds.has(contextId)) selectedIds.delete(contextId);
      else selectedIds.add(contextId);
      return [
        ...current.filter((token) => token.kind !== "context"),
        ...[...selectedIds]
          .map((id) => homeAssistant?.contexts.find((candidate) => candidate.id === id))
          .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== undefined)
          .map((candidate) => modifierCaptureToken({ kind: "context", context: candidate })),
      ];
    });
  };

  const selectProjectDestination = (destination: number | null) => {
    const token = resolvedTokens.find((candidate) => candidate.kind === "story");
    if (token && title.slice(token.start, token.end) === token.raw) {
      setTitle((current) =>
        `${current.slice(0, token.start)}${current.slice(token.end)}`.replace(/\s+/g, " ").trim(),
      );
    }
    setSelectedTokens((current) => current.filter((candidate) => candidate.kind !== "story"));
    setProjectDestinationOverride(destination);
    setOpenModifier(null);
    focusTitle();
  };

  const primaryActionFirst = !isThought && captureActions !== undefined;
  const createAction = (
    <button
      type="submit"
      form={formId}
      className="btn btn-primary"
      aria-label={isThought ? strings.guidedCaptureSave : strings.create}
      disabled={saving || !capturedTitle || !dueDateValid}
    >
      {isThought ? strings.guidedCaptureSave : strings.create}
    </button>
  );

  return (
    <form
      id={formId}
      className={isThought ? "capture-thought-form" : "stack"}
      aria-busy={saving}
      onSubmit={(event) => {
        event.preventDefault();
        if (event.target !== event.currentTarget) return;
        void createTask();
      }}
    >
      <PendingMaterialPreview files={pendingFiles} disabled={saving} />
      <div className="field">
        <label htmlFor="capture-title" className={isThought ? "visually-hidden" : undefined}>{isThought ? strings.guidedCaptureInput : strings.titleEnough}</label>
        <input
          id="capture-title"
          ref={titleInputRef}
          autoFocus={autoFocus}
          disabled={saving}
          value={title}
          placeholder={isThought ? strings.guidedCapturePlaceholder : strings.quickAddPlaceholder}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          onChange={(event) => {
            if (thoughtDraft) thoughtDraft.onChange(event.target.value);
            else setTitle(event.target.value);
            setTitleCursor(event.target.selectionStart ?? event.target.value.length);
          }}
          onKeyUp={(event) =>
            setTitleCursor(event.currentTarget.selectionStart ?? title.length)
          }
          onClick={(event) =>
            setTitleCursor(event.currentTarget.selectionStart ?? title.length)
          }
        />
        {resolvedTokens.length > 0 ? (
          <div className="capture-token-list" aria-label={strings.captureResolvedTokens}>
            {resolvedTokens.map((token) => (
              <button
                key={`${token.kind}-${token.start}-${token.end}-${token.raw}`}
                type="button"
                disabled={saving}
                className="capture-token-chip"
                onClick={() => {
                  setTitle((currentTitle) =>
                    currentTitle.slice(token.start, token.end) === token.raw
                      ? `${currentTitle.slice(0, token.start)}${currentTitle.slice(token.end)}`.replace(/\s+/g, " ")
                      : currentTitle,
                  );
                  setSelectedTokens((current) =>
                    current.filter((candidate) => candidate !== token),
                  );
                }}
              >
                {token.kind === "scheduledDate" ? strings.scheduled : null}
                {token.kind === "dueDate" ? strings.due : null}
                {token.kind === "member" ? strings.owner : null}
                {token.kind === "tag" ? strings.tags : null}
                {token.kind === "context" ? strings.context : null}
                {token.kind === "story" ? strings.project : null}
                {token.kind === "size" ? strings.currentSize : null}
                {": "}
                {"date" in token
                  ? token.date
                  : "member" in token
                    ? token.member.name
                    : "tag" in token
                      ? token.tag.name
                      : "context" in token
                        ? token.context.name
                        : "story" in token
                          ? token.story.title
                          : token.size}
              </button>
            ))}
          </div>
        ) : null}
        {!isThought && suggestions.length > 0 ? (
          <div className="capture-suggestions" role="listbox" aria-label={strings.captureSuggestions}>
            {suggestions.map((suggestion) => (
              <button
                key={suggestion.key}
                type="button"
                disabled={saving}
                className="capture-suggestion"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() =>
                  setSelectedTokens((current) =>
                    mergeResolvedCaptureTokens(current, [suggestion.token]),
                  )
                }
              >
                <span>{suggestion.label}</span>
                {suggestion.description ? <small>{suggestion.description}</small> : null}
              </button>
            ))}
          </div>
        ) : null}
        {!isThought ? <div className="capture-modifiers">
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving}
            aria-expanded={openModifier === "project"}
            onClick={() => setOpenModifier(openModifier === "project" ? null : "project")}
          >
            + {strings.project}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving || !dueDateValid}
            aria-expanded={expanded}
            onClick={() => {
              setExpanded(!expanded);
              setOpenModifier(null);
            }}
          >
            {strings.captureModifiers}
          </button>
        </div> : null}
        {!isThought ? <p className="capture-destination" aria-live="polite">
          {strings.captureDestination}: {effectiveProject
            ? [
                ...(effectiveProject.ancestors ?? []).map((ancestor) => ancestor.title),
                effectiveProject.title,
              ].join(" › ")
            : effectiveProjectId !== null
              ? strings.captureDestinationUnavailable
              : strings.inbox}
          {priority !== null ? ` · ${strings.priority}: ${priority}` : null}
          {!showDueDate && dueDate ? ` · ${strings.due}: ${formatExactLocalDate(dueDate, locale)}` : null}
        </p> : null}
        {!isThought && effectiveProjectId === null && parentTaskId == null ? (
          <div className="choice-group" role="group" aria-label={strings.captureReadiness}>
            {(["captured", "actionable"] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                className="choice-chip"
                aria-pressed={readiness === choice}
                disabled={saving}
                onClick={() => setReadinessOverride(choice)}
              >
                {choice === "captured" ? strings.captureReadinessInbox : strings.captureReadinessActive}
              </button>
            ))}
          </div>
        ) : null}
        {expanded ? <div className="capture-modifiers" role="group" aria-label={strings.captureModifiers}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving}
            onClick={() => setOpenModifier(openModifier === "member" ? null : "member")}
          >
            + {strings.member}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving}
            onClick={() => setOpenModifier(openModifier === "context" ? null : "context")}
          >
            + {strings.context}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={saving}
            onClick={() => setOpenModifier(openModifier === "schedule" ? null : "schedule")}
          >
            + {strings.schedule}
          </button>
        </div> : null}
        {openModifier === "member" ? (
          <MemberChoiceGroup
            label={strings.member}
            idPrefix="capture-member"
            members={members}
            value={syntaxMetadata.ownerMemberId ?? null}
            disabled={saving}
            unassignedLabel={null}
            onChange={(memberId) => {
              const member = members.find((candidate) => candidate.id === memberId);
              if (member) selectModifier(modifierCaptureToken({ kind: "member", member }));
            }}
          />
        ) : null}
        {openModifier === "context" ? (
          <div className="choice-group" role="group" aria-label={strings.physicalContexts}>
            {(homeAssistant?.contexts ?? [])
              .filter((context) => context.active)
              .map((context) => {
                const selected = syntaxMetadata.contextIds.includes(context.id);
                return (
                  <button
                    key={context.id}
                    type="button"
                    className="choice-chip"
                    disabled={saving}
                    aria-pressed={selected}
                    onClick={() => toggleContextModifier(context.id)}
                  >
                    {context.name}
                  </button>
                );
              })}
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving}
              onClick={() => {
                setOpenModifier(null);
                focusTitle();
              }}
            >
              {strings.close}
            </button>
          </div>
        ) : null}
        {openModifier === "schedule" ? (
          <div className="stack">
            <ScheduleShortcuts
              value={syntaxMetadata.scheduledDate ?? null}
              disabled={saving}
              onChange={(date) => {
                if (date) selectModifier(modifierCaptureToken({ kind: "scheduledDate", date }));
                else clearModifier("scheduledDate");
              }}
            />
            <HumanDateInput
              id="capture-scheduled-date"
              disabled={saving}
              value={syntaxMetadata.scheduledDate ?? null}
              onChange={(date) => {
                if (date) selectModifier(modifierCaptureToken({ kind: "scheduledDate", date }));
                else clearModifier("scheduledDate");
              }}
            />
          </div>
        ) : null}
        {selectedProjectUnavailable ? (
          <p className="capture-error" role="alert">{strings.captureDestinationUnavailable}</p>
        ) : null}
        {openModifier === "project" ? (
          <DestinationPicker
            kind="project"
            label={strings.selectProject}
            options={availableProjects.map((project) => ({
              id: project.id,
              title: project.title,
              subtitle: (project.ancestors ?? []).map((ancestor) => ancestor.title).join(" › "),
            }))}
            value={effectiveProjectId}
            onChange={selectProjectDestination}
            noneLabel={strings.inbox}
            disabled={saving}
            searchToBrowse
            keepNoneVisible
            searchLabel={strings.searchProjects}
            searchPlaceholder={strings.searchProjectsPlaceholder}
          />
        ) : null}
      </div>
      {showNotes || notes ? (
        <div className="field">
          <label id="capture-notes-label">{strings.notes}</label>
          <MarkdownEditor
            disabled={saving}
            id="capture-notes"
            aria-label={strings.notes}
            rows={5}
            value={notes}
            onChange={setNotes}
            toolbarLabel={strings.markdownToolbar}
          />
        </div>
      ) : null}
      {!isThought ? (
        <details className="sepa-transfer-capture">
          <summary>{strings.sepaTransferTitle}</summary>
          <p className="text-muted">{strings.sepaCaptureHint}</p>
          <SepaTransferFields draft={sepaDraft} disabled={saving} onChange={setSepaDraft} />
        </details>
      ) : null}
      {expanded ? (
        <div className="field">
          <span>{strings.priority}</span>
          <PriorityChoiceGroup value={priority} disabled={saving} onChange={setPriority} />
        </div>
      ) : null}
      {expanded ? (
        <div className="field">
          <span>{strings.currentSize}</span>
          <div className="choice-group" role="group" aria-label={strings.currentSize}>
            {taskSizes.map((size) => (
              <button
                key={size}
                type="button"
                className="choice-chip"
                aria-pressed={deliberateMetadata.size === size}
                disabled={saving}
                onClick={() => selectModifier(modifierCaptureToken({ kind: "size", size }))}
              >
                {strings.taskSizeLabels[size]}
              </button>
            ))}
            {deliberateMetadata.size != null ? (
              <button
                type="button"
                className="btn btn-sm"
                disabled={saving}
                onClick={() => clearModifier("size")}
              >
                {strings.clearSize}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {showDueDate || expanded ? (
        <div className="field">
          <label htmlFor="capture-due">{strings.due}</label>
          <HumanDateInput
            id="capture-due"
            disabled={saving}
            value={dueDate}
            onChange={(date) => {
              setDueDate(date);
              setDeliberateDueDate(true);
            }}
            onValidityChange={setDueDateValid}
          />
        </div>
      ) : null}
      {error && error.draftKey === thoughtDraft?.key ? <p className="capture-error" role="alert">{error.message}</p> : null}
      <div className={`capture-actions${primaryActionFirst ? " capture-actions-quick-add" : ""}`}>
        {primaryActionContainer ? createPortal(createAction, primaryActionContainer) : primaryActionFirst ? createAction : null}
        {!isThought ? <button type="button" className="btn" onClick={onCancel} disabled={saving}>
          {strings.cancel}
        </button> : null}
        {secondaryAction ? (
          <button type="button" className="btn" onClick={secondaryAction.onClick} disabled={saving}>
            {secondaryAction.label}
          </button>
        ) : null}
        {captureActions ? (
          <>
            <button type="button" className="btn" onClick={captureActions.onPhoto} disabled={saving}>
              {captureActions.photoLabel}
            </button>
            <button type="button" className="btn" onClick={captureActions.onFile} disabled={saving}>
              {captureActions.fileLabel}
            </button>
          </>
        ) : null}
        {!primaryActionContainer && !primaryActionFirst ? createAction : null}
      </div>
    </form>
  );
}
