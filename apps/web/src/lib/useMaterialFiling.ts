import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type CreationIntent } from "./api";
import { useAsync } from "./useAsync";
import { useLocale } from "./locale";
import { useStrings } from "./strings";
import { useMaterialDestination } from "./useMaterialDestination";
import { fileMaterial, optionForProject, optionForTask, uniqueOptions, type MaterialDraft } from "./shareDestination";
import { useRefresh } from "./refresh";
import { isReadAccessError, isStaleWriteConflict, localizedErrorMessage } from "./errorMessage";
import { rememberMaterialTarget } from "./recentShareTargets";

export function useMaterialFiling({
  source, projectId = null, onPendingChange, onError,
}: {
  source: "capture" | "share";
  projectId?: number | null;
  onPendingChange: (pending: boolean) => void;
  onError: (error: string | null) => void;
}) {
  const { bump } = useRefresh();
  const intent = useRef<CreationIntent>({});
  const inFlight = useRef(false);
  const strings = useStrings();
  const { locale } = useLocale();
  const [materialQuery, setMaterialQuery] = useState("");
  const projectsState = useAsync(() => api.getProjects(), []);
  const tasksState = useAsync(
    () => api.searchTasks({ kinds: ["action", "reference"] }),
    [],
  );
  const tasksById = useMemo(
    () => new Map((tasksState.data ?? []).map((task) => [task.id, task])),
    [tasksState.data],
  );
  const projectsById = useMemo(
    () => new Map((projectsState.data ?? []).map((project) => [project.id, project])),
    [projectsState.data],
  );

  const allOptions = useMemo(
    () =>
      uniqueOptions([
        ...(projectsState.data ?? []).map((project) =>
          optionForProject(project, strings, projectsById, tasksById),
        ),
        ...(tasksState.data ?? []).map((task) =>
          optionForTask(task, strings, tasksById, projectsById),
        ),
      ]),
    [projectsState.data, projectsById, strings, tasksById, tasksState.data],
  );
  const destination = useMaterialDestination({
    options: allOptions,
    projectsById,
    projectsRefreshing: projectsState.refreshing,
    projectsRefreshError: projectsState.refreshError,
    tasksRefreshing: tasksState.refreshing,
    tasksRefreshError: tasksState.refreshError,
    query: materialQuery,
    locale,
  });
  const loading = projectsState.loading || tasksState.loading;
  const loadError = projectsState.error || tasksState.error || projectsState.refreshError || tasksState.refreshError;
  const initialProject = useRef(projectId);
  useEffect(() => {
    if (initialProject.current === null || projectsState.loading ||
        projectsState.refreshing || projectsState.error || projectsState.refreshError) return;
    const project = allOptions.find(option => option.kind === "project" && option.id === initialProject.current);
    initialProject.current = null;
    if (project) destination.choose(project);
    else onError(strings.shareDestinationUnavailable);
  }, [allOptions, destination, projectsState, strings, onError]);

  const { selectedTarget, projectId: selectedProject } = destination;
  const current = useRef<{ target: typeof selectedTarget } | null>(null);
  useLayoutEffect(() => {
    current.current = { target: selectedTarget };
    return () => { current.current = null; };
  }, [selectedTarget]);

  const saveMaterial = async (
    draft: Omit<MaterialDraft, "notes">,
    prepareNotes: () => Promise<string>,
  ) => {
    if (inFlight.current || loading || !draft.title.trim()) return null;
    if (!selectedTarget || selectedProject === null) {
      onError(destination.selectedKey ? strings.shareDestinationUnavailable : strings.captureMaterialProjectRequired);
      return null;
    }
    inFlight.current = true;
    onPendingChange(true);
    onError(null);
    try {
      const notes = await prepareNotes();
      if (!current.current) return null;
      // Quick Add requires a live selection. A staged Share commits its original
      // snapshot; the server checks expectedParentProjectId in either case.
      const latest = current.current.target;
      if (source === "capture" && (latest?.key !== selectedTarget.key || latest.projectId !== selectedProject)) {
        onError(strings.shareDestinationUnavailable);
        return null;
      }
      const task = await fileMaterial(selectedTarget, selectedProject, {
        ...draft, title: draft.title.trim(), ...(notes || source === "share" ? { notes } : {}),
      }, intent.current);
      void bump().catch(() => undefined);
      if (!current.current) return null;
      rememberMaterialTarget({ kind: selectedTarget.kind, id: selectedTarget.id });
      intent.current = {};
      return task;
    } catch (cause) {
      if (!current.current) return null;
      if (isStaleWriteConflict(cause) || isReadAccessError(cause)) {
        destination.clear();
        bump();
      }
      onError(localizedErrorMessage(cause, strings));
      return null;
    } finally {
      inFlight.current = false;
      if (current.current) onPendingChange(false);
    }
  };
  const reload = () => {
    projectsState.reload();
    tasksState.reload();
  };
  return { allOptions, destination, materialQuery, setMaterialQuery, loading, loadError, reload, saveMaterial };
}
