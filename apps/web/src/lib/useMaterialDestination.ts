import { useEffect, useMemo, useState } from "react";
import { readRecentMaterialTargets } from "./recentShareTargets";
import { foldShareSearch, type ShareOption } from "./shareDestination";

export function useMaterialDestination({
  options,
  projectsById,
  projectsRefreshing,
  projectsRefreshError,
  tasksRefreshing,
  tasksRefreshError,
  query,
  locale,
}: {
  options: ShareOption[];
  projectsById: ReadonlyMap<number, unknown>;
  projectsRefreshing: boolean;
  projectsRefreshError: string | null;
  tasksRefreshing: boolean;
  tasksRefreshError: string | null;
  query: string;
  locale: string;
}) {
  const [selection, setSelection] = useState<{ key: string; projectId: number; invalid: boolean } | null>(null);
  const selectedKey = selection?.key ?? null;
  const materialOptions = useMemo(
    () => options.filter((option) =>
      !projectsRefreshing && !projectsRefreshError &&
      ((option.kind === "project" && projectsById.has(option.id)) ||
        (!tasksRefreshing && !tasksRefreshError &&
          option.taskKind === "reference" && option.projectId !== null &&
          projectsById.has(option.projectId))),
    ),
    [options, projectsById, projectsRefreshing, projectsRefreshError, tasksRefreshing, tasksRefreshError],
  );
  const optionByKey = useMemo(
    () => new Map(materialOptions.map((option) => [option.key, option])),
    [materialOptions],
  );
  const currentTarget = selectedKey ? optionByKey.get(selectedKey) ?? null : null;
  const currentProjectId = currentTarget?.kind === "project"
    ? currentTarget.id
    : currentTarget?.projectId ?? null;
  const selectedTarget = selection && !selection.invalid &&
    currentProjectId === selection.projectId ? currentTarget : null;
  useEffect(() => {
    if (selection && !selection.invalid &&
        !projectsRefreshing && !projectsRefreshError && !tasksRefreshing && !tasksRefreshError &&
        currentProjectId !== selection.projectId) {
      setSelection({ ...selection, invalid: true });
    }
  }, [selection, currentProjectId, projectsRefreshing, projectsRefreshError, tasksRefreshing, tasksRefreshError]);
  const projectId = selectedTarget?.kind === "project"
    ? selectedTarget.id
    : selectedTarget?.projectId ?? null;
  const recentOptions = useMemo(
    () => readRecentMaterialTargets()
      .map((target) => optionByKey.get(`${target.kind}:${target.id}`))
      .filter((option): option is ShareOption => option !== undefined)
      .slice(0, 3),
    [optionByKey],
  );
  const searchOptions = useMemo(() => {
    const needle = foldShareSearch(query.trim(), locale);
    if (!needle) return [];
    return materialOptions.filter((option) =>
      foldShareSearch(`${option.title} ${option.path}`, locale).includes(needle),
    );
  }, [locale, materialOptions, query]);

  const choose = (option: ShareOption) => {
    const current = optionByKey.get(option.key);
    const targetProjectId = current?.kind === "project" ? current.id : current?.projectId ?? null;
    if (!current || targetProjectId === null || targetProjectId !==
        (option.kind === "project" ? option.id : option.projectId)) return false;
    setSelection({ key: current.key, projectId: targetProjectId, invalid: false });
    return true;
  };

  return { selectedKey, selectedTarget, projectId, recentOptions, searchOptions, choose, clear: () => setSelection(null) };
}
