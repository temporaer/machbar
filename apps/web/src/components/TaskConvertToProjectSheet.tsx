import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Task } from "@machbar/shared";
import { api, type TaskDetail } from "../lib/api";
import { useStrings } from "../lib/strings";
import { useRefresh } from "../lib/refresh";
import { isStaleWriteConflict, localizedErrorMessage } from "../lib/errorMessage";
import { BottomSheet } from "./BottomSheet";
import { useNavigate } from "react-router-dom";
import { useTaskDetail } from "../lib/taskDetailContext";

function descendantRevisions(tasks: Task[]): Array<{ taskId: number; revision: number }> {
  return tasks.flatMap((child) => [
    { taskId: child.id, revision: child.revision },
    ...descendantRevisions(child.children),
  ]);
}

function openActionDescendants(tasks: Task[]): Task[] {
  return tasks.flatMap((task) => [
    ...(task.kind === "action" && task.status !== "done" && task.status !== "cancelled" ? [task] : []),
    ...openActionDescendants(task.children),
  ]);
}

type Qualification = {
  revision: number;
  status: "reading" | "reading-conflict" | "ready" | "conflict" | "failed";
};

/** Focused `task.convertToProject` workflow — the canonical destination regardless of rail/keyboard/detail invocation. */
export function TaskConvertToProjectSheet({ task, expectedRevision, onClose, onFailure, isCurrent = () => true }: {
  task: Task; expectedRevision?: number | undefined; onClose: () => void; onFailure?: (cause: unknown) => void; isCurrent?: () => boolean;
}) {
  const strings = useStrings();
  const navigate = useNavigate();
  const detail = useTaskDetail();
  const { bump } = useRefresh();
  const [currentTask, setCurrentTask] = useState<TaskDetail>(task);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preservedStepTitle, setPreservedStepTitle] = useState(task.title);
  const [preservedStepTitleEdited, setPreservedStepTitleEdited] = useState(false);
  const [dependencyTargets, setDependencyTargets] = useState<Record<number, number>>({});
  const [qualification, setQualification] = useState<Qualification | null>(
    expectedRevision === undefined ? null : { revision: expectedRevision, status: "reading" },
  );
  const readSequence = useRef(0);

  useEffect(() => {
    if (!qualification) setCurrentTask(task);
  }, [task]);
  useEffect(() => {
    if (!preservedStepTitleEdited) setPreservedStepTitle(currentTask.title);
  }, [currentTask.title, preservedStepTitleEdited]);
  useLayoutEffect(() => {
    const sequence = ++readSequence.current;
    setQualification(current => current && {
      ...current,
      status: current.status === "conflict" || current.status === "failed" ||
        current.status === "reading-conflict" || task.revision > current.revision ? "reading-conflict" : "reading",
    });
    api.getTask(task.id).then((latest) => {
      if (sequence !== readSequence.current) return;
      if (qualification) {
        if (latest.revision === qualification.revision) setCurrentTask(latest);
        setQualification(current => current && {
          ...current,
          status: current.status === "reading-conflict" || latest.revision !== current.revision ? "conflict" : "ready",
        });
      } else {
        setCurrentTask(latest);
      }
    }).catch((cause) => {
      if (sequence !== readSequence.current) return;
      onFailure?.(cause);
      setQualification(current => current && { ...current, status: "failed" });
      setError(localizedErrorMessage(cause, strings));
    });
    return () => { readSequence.current++; };
  }, [task.id, task.revision, strings]);
  const qualificationBlocked = qualification !== null &&
    (qualification.status !== "ready" || task.revision > qualification.revision || currentTask.revision !== qualification.revision);
  const retryQualification = async () => {
    if (!isCurrent()) return;
    const sequence = ++readSequence.current;
    setBusy(true);
    try {
      const latest = await api.getTask(task.id);
      if (sequence !== readSequence.current || !isCurrent()) return;
      setCurrentTask(latest);
      setDependencyTargets({});
      setQualification({ revision: latest.revision, status: "ready" });
      setError(null);
    } catch (cause) {
      if (sequence !== readSequence.current || !isCurrent()) return;
      onFailure?.(cause);
      setQualification(current => current && { ...current, status: "failed" });
      setError(localizedErrorMessage(cause, strings));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };
  const blockReason =
    currentTask.status === "done" || currentTask.status === "cancelled"
      ? strings.convertToProjectUnsupportedStatus
      : null;
  const openChildren = useMemo(
    () => openActionDescendants(currentTask.children),
    [currentTask.children],
  );
  const dependencies = useMemo(() => [
    ...currentTask.dependencies.map((dependency) => ({ ...dependency, endpoint: "task" as const })),
    ...currentTask.incomingDependencies.map((dependency) => ({ ...dependency, endpoint: "dependsOnTask" as const })),
  ], [currentTask.dependencies, currentTask.incomingDependencies]);
  const preserveStepRequired = currentTask.sepaTransfer != null || currentTask.externalWait !== null || currentTask.revisitAt !== null || dependencies.length > 0 ||
    currentTask.repeatAfterDays !== null || currentTask.allowedDeviationDays !== null ||
    currentTask.reminders.length > 0 || currentTask.scheduledDate !== null || currentTask.availabilityRule !== null ||
    currentTask.notBeforeAt != null || currentTask.notBeforeDate != null ||
    (currentTask.status === "actionable" && openChildren.length === 0);
  const hierarchyPending = (currentTask.parentTaskId !== null || currentTask.projectId !== null) && !currentTask.hierarchyRevisions;

  const convert = async (status: "active" | "backlog") => {
    if (!isCurrent() || busy || blockReason || hierarchyPending || qualificationBlocked) return;
    setBusy(true);
    setError(null);
    try {
      const input = {
        status,
        ...(preserveStepRequired ? { preservedStepTitle: preservedStepTitle.trim() } : {}),
        dependencyMappings: Object.entries(dependencyTargets).map(([dependencyId, targetTaskId]) => {
          const dependency = dependencies.find((candidate) => candidate.id === Number(dependencyId));
          return {
            dependencyId: Number(dependencyId),
            targetTaskId,
            sourceEndpoint: dependency?.endpoint ?? "task",
          };
        }),
        ...(currentTask.hierarchyRevisions ? { expectedHierarchyRevisions: currentTask.hierarchyRevisions } : {}),
        expectedDescendantRevisions: currentTask.hierarchyRevisions
          ? currentTask.hierarchyRevisions.filter((entry) => entry.id !== currentTask.id && !currentTask.ancestors?.some((parent) => parent.id === entry.id)).map(({ id, revision }) => ({ taskId: id, revision }))
          : descendantRevisions(currentTask.children),
        expectedRevision: qualification?.revision ?? currentTask.revision,
      };
      const converted = await api.convertTaskToStory(task.id, input);
      bump();
      if (!isCurrent()) return;
      onClose();
      detail.close();
      navigate(`/projects/${converted.id}`, { state: { createdProjectId: converted.id } });

    } catch (cause) {
      if (!isCurrent()) return;
      onFailure?.(cause);
      if (isStaleWriteConflict(cause)) {
        setDependencyTargets({});
        bump();
        if (qualification) {
          setQualification(current => current && { ...current, status: "conflict" });
          setError(localizedErrorMessage(cause, strings));
          return;
        }
        try {
          const latest = await api.getTask(task.id);
          if (!isCurrent()) return;
          setCurrentTask(latest);
        } catch (refreshCause) {
          onFailure?.(refreshCause);
        }
      }
      setError(localizedErrorMessage(cause, strings));
    } finally {
      setBusy(false);
    }
  };


  return (
    <BottomSheet
      title={`${strings.convertToProject}: ${currentTask.title}`}
      headerActions={!blockReason ? (
        <>
          <button type="button" className="btn btn-sm btn-primary" disabled={busy || hierarchyPending || qualificationBlocked || (preserveStepRequired && !preservedStepTitle.trim())} onClick={() => void convert("backlog")}>{strings.convertToProjectBacklog}</button>
          <button type="button" className="btn btn-sm" disabled={busy || hierarchyPending || qualificationBlocked || (preserveStepRequired && !preservedStepTitle.trim())} onClick={() => void convert("active")}>{strings.convertToProjectActive}</button>
        </>
      ) : null}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="stack">
        {qualification && (qualification.status === "conflict" || qualification.status === "failed" || task.revision > qualification.revision || error) ? (
          <div role="alert">
            <p>{error ?? strings.apiErrorMessages.stale_write_conflict}</p>
            <button type="button" className="btn" disabled={busy || qualification.status === "reading" || qualification.status === "reading-conflict"} onClick={() => void retryQualification()}>{strings.retry}</button>
          </div>
        ) : null}
        {blockReason ? (
          <p className="text-muted">{blockReason}</p>
        ) : (
          <>
            {preserveStepRequired ? (
              <label className="field">
                <span>{strings.convertToProjectPreservedStep}</span>
                <input value={preservedStepTitle} onChange={(event) => {
                  setPreservedStepTitleEdited(true);
                  setPreservedStepTitle(event.target.value);
                }} disabled={busy} />
              </label>
            ) : null}
            {dependencies.map((dependency) => (
              <label className="field" key={dependency.id}>
                <span>{dependency.endpoint === "task" ? strings.convertToProjectOutgoingDependency : strings.convertToProjectIncomingDependency}: {dependency.title ?? String(dependency.endpoint === "task" ? dependency.dependsOnTaskId : dependency.taskId)}</span>
                <select
                  value={dependencyTargets[dependency.id] ?? "preserved"}
                  onChange={(event) => setDependencyTargets((previous) => {
                    const next = { ...previous };
                    if (event.target.value === "preserved") delete next[dependency.id];
                    else next[dependency.id] = Number(event.target.value);
                    return next;
                  })}
                  disabled={busy}
                >
                  <option value="preserved">{strings.convertToProjectPreservedStep}</option>
                  {openChildren.map((child) => <option key={child.id} value={child.id}>{child.title}</option>)}
                </select>
              </label>
            ))}
          </>
        )}
        {error && qualification === null ? (
          <div className="task-row-error" role="alert">
            {error}
          </div>
        ) : null}
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          {strings.cancel}
        </button>
      </div>
    </BottomSheet>
  );
}
