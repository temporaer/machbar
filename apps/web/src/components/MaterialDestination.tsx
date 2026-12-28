import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { useAsync } from "../lib/useAsync";
import { useLocale } from "../lib/locale";
import { useStrings } from "../lib/strings";
import { useMaterialDestination } from "../lib/useMaterialDestination";
import { optionForProject, optionForTask, uniqueOptions, type ShareOption } from "../lib/shareDestination";

export function useFilingTargets() {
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
  return { projectsState, tasksState, allOptions, destination, materialQuery, setMaterialQuery };
}

export function TargetRows({
  options,
  busyKey,
  selectedKey,
  compact = false,
  onChoose,
}: {
  options: ShareOption[];
  busyKey: string | null;
  selectedKey: string | null;
  compact?: boolean;
  onChoose: (option: ShareOption) => void;
}) {
  const strings = useStrings();
  return (
    <div className={`share-target-list${compact ? " share-target-list-compact" : ""}`}>
      {options.map((option) => (
        <button
          key={option.key}
          type="button"
          className="destination-row"
          aria-pressed={selectedKey === option.key}
          disabled={busyKey !== null}
          onClick={() => onChoose(option)}
        >
          <span className="destination-row-title">{option.title}</span>
          <span className="destination-row-subtitle">
            {busyKey === option.key ? strings.sharing : option.subtitle}
          </span>
        </button>
      ))}
    </div>
  );
}

export function MaterialDestination({
  targets: { destination, materialQuery, setMaterialQuery },
  disabled, loading, focusOnMount = false, onChoose,
}: {
  targets: ReturnType<typeof useFilingTargets>;
  disabled: boolean;
  loading: boolean;
  focusOnMount?: boolean;
  onChoose?: () => void;
}) {
  const strings = useStrings();
  const [materialSearchOpen, setMaterialSearchOpen] = useState(false);
  const materialSearchInput = useRef<HTMLInputElement>(null);
  const materialSearchToggle = useRef<HTMLButtonElement>(null);
  const {
    selectedKey: selectedMaterialKey,
    selectedTarget: selectedMaterialTarget,
    recentOptions: recentMaterialOptions,
    searchOptions: materialSearchOptions,
  } = destination;
  const materialTargetUnavailable = selectedMaterialKey !== null && !selectedMaterialTarget;
  useEffect(() => {
    if (focusOnMount) materialSearchToggle.current?.focus();
  }, [focusOnMount]);
  useEffect(() => {
    if (materialSearchOpen) materialSearchInput.current?.focus();
  }, [materialSearchOpen]);
  const chooseMaterialTarget = (option: ShareOption) => {
    if (!destination.choose(option)) return;
    onChoose?.();
    setMaterialQuery("");
    setMaterialSearchOpen(false);
    materialSearchToggle.current?.focus();
  };
  return (
    <section
      className="section stack share-material-destination"
      aria-labelledby="share-destinations-heading"
    >
      <h2 className="section-title" id="share-destinations-heading">
        {strings.shareMaterialDestinationHeading}
      </h2>
      <p className="share-current-destination">
        {strings.shareCurrentDestination}:{" "}
        <strong>
          {materialTargetUnavailable
            ? strings.shareDestinationUnavailable
            : selectedMaterialTarget?.path ?? strings.selectProject}
        </strong>
      </p>
      {materialTargetUnavailable ? (
        <p className="capture-error" role="alert">
          {strings.shareDestinationUnavailable}
        </p>
      ) : null}
      {recentMaterialOptions.length > 0 ? (
        <section className="share-recent-section" aria-labelledby="share-recent-heading">
          <h3 className="section-title" id="share-recent-heading">
            {strings.recentDestinations}
          </h3>
          <TargetRows
            options={recentMaterialOptions}
            compact
            busyKey={disabled || loading ? "busy" : null}
            selectedKey={selectedMaterialKey}
            onChoose={chooseMaterialTarget}
          />
        </section>
      ) : null}
      <button
        ref={materialSearchToggle}
        type="button"
        className="btn share-search-toggle"
        aria-expanded={materialSearchOpen}
        aria-controls="share-material-search"
        disabled={disabled || loading}
        onClick={() => setMaterialSearchOpen((open) => !open)}
      >
        {strings.shareSearchDestination}
      </button>
      {materialSearchOpen ? (
        <div id="share-material-search" className="stack share-search-panel">
          <label className="field">
            <span>{strings.searchShareTargets}</span>
            <input
              ref={materialSearchInput}
              type="search"
              value={materialQuery}
              placeholder={strings.searchDestinationPlaceholder}
              disabled={disabled}
              onKeyDown={event => {
                // Search must not submit Quick Add to the previously selected destination.
                if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
              }}
              onChange={(event) => setMaterialQuery(event.target.value)}
            />
          </label>
          {materialQuery.trim() && materialSearchOptions.length === 0 ? (
            <p className="text-muted">{strings.destinationSearchEmpty}</p>
          ) : null}
          {materialSearchOptions.length > 0 ? (
            <TargetRows
              options={materialSearchOptions}
              busyKey={disabled ? "busy" : null}
              selectedKey={selectedMaterialKey}
              onChoose={chooseMaterialTarget}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
