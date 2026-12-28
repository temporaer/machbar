import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readRecentMaterialTargets } from "./recentShareTargets";
import type { ShareOption } from "./shareDestination";
import { useMaterialDestination } from "./useMaterialDestination";

vi.mock("./recentShareTargets", () => ({ readRecentMaterialTargets: vi.fn(() => []) }));

function option(overrides: Partial<ShareOption>): ShareOption {
  return {
    key: "project:4", kind: "project", id: 4, title: "Reise",
    subtitle: "", notes: "", path: "Reise", dueDate: null, revision: 1, projectId: 4,
    ...overrides,
  };
}

const project = option({});
const folder = option({
  key: "task:4", kind: "task", taskKind: "reference", id: 4,
  title: "Belege", path: "Reise › Belege",
});
const initial = {
  options: [project, folder],
  projectsById: new Map<number, unknown>([[4, {}], [5, {}]]),
  projectsRefreshing: false,
  projectsRefreshError: null as string | null,
  tasksRefreshing: false,
  tasksRefreshError: null as string | null,
  query: "",
  locale: "de",
};

describe("useMaterialDestination", () => {
  beforeEach(() => vi.mocked(readRecentMaterialTargets).mockReset().mockReturnValue([]));

  it("accepts only current project-bound destinations, not stale or ineligible options", () => {
    const action = option({ key: "task:6", kind: "task", taskKind: "action", id: 6 });
    const standalone = option({ key: "task:7", kind: "task", taskKind: "reference", id: 7, projectId: null });
    const missing = option({ key: "project:8", id: 8, projectId: 8 });
    const orphan = option({ key: "task:9", kind: "task", taskKind: "reference", id: 9, projectId: 8 });
    const { result } = renderHook(() => useMaterialDestination({
      ...initial, options: [project, folder, action, standalone, missing, orphan],
    }));
    for (const invalid of [action, standalone, missing, orphan, { ...folder, projectId: 5 }]) {
      act(() => expect(result.current.choose(invalid)).toBe(false));
      expect(result.current.selectedTarget).toBeNull();
    }
    act(() => expect(result.current.choose(project)).toBe(true));
    expect(result.current.selectedTarget).toEqual(project);
    expect(result.current.projectId).toBe(4);
    act(() => expect(result.current.choose(folder)).toBe(true));
    expect(result.current.selectedTarget).toEqual(folder);
    expect(result.current.projectId).toBe(4);
  });

  it.each(["projects", "tasks"] as const)(
    "suspends a nested selection during %s refresh and restores it after failure and retry",
    (resource) => {
      const { result, rerender } = renderHook((props) => useMaterialDestination(props), { initialProps: initial });
      act(() => result.current.choose(folder));
      rerender({ ...initial, [`${resource}Refreshing`]: true });
      expect(result.current.selectedTarget).toBeNull();
      rerender({ ...initial, [`${resource}RefreshError`]: "offline" });
      expect(result.current.selectedKey).toBe(folder.key);
      expect(result.current.selectedTarget).toBeNull();
      rerender({ ...initial, [`${resource}Refreshing`]: true, [`${resource}RefreshError`]: "offline" });
      rerender(initial);
      expect(result.current.selectedTarget).toEqual(folder);
    },
  );

  it("requires reselection after a confirmed move or removal, even if the old destination returns", () => {
    const { result, rerender } = renderHook((props) => useMaterialDestination(props), { initialProps: initial });
    act(() => result.current.choose(folder));
    const moved = { ...folder, projectId: 5 };
    rerender({ ...initial, options: [project, moved] });
    expect(result.current.selectedTarget).toBeNull();
    rerender(initial);
    expect(result.current.selectedTarget).toBeNull();
    act(() => result.current.choose(folder));
    expect(result.current.selectedTarget).toEqual(folder);
    rerender({ ...initial, options: [project] });
    rerender(initial);
    expect(result.current.selectedTarget).toBeNull();
  });

  it("filters recents before the cap, preserving typed identity and order, and searches localized paths", () => {
    const other = option({ key: "project:5", id: 5, projectId: 5, title: "Büro", path: "Arbeit › Büro" });
    vi.mocked(readRecentMaterialTargets).mockReturnValue([
      { kind: "task", id: 99 }, { kind: "task", id: 4 }, { kind: "project", id: 4 },
      { kind: "project", id: 5 }, { kind: "project", id: 6 },
    ]);
    const { result, rerender } = renderHook((props) => useMaterialDestination(props), {
      initialProps: { ...initial, options: [project, folder, other] },
    });
    expect(result.current.recentOptions).toEqual([folder, project, other]);
    rerender({ ...initial, options: [project, folder, other], query: "  ARBEIT › buro " });
    expect(result.current.searchOptions).toEqual([other]);
    rerender({ ...initial, options: [project, folder, other], query: "  " });
    expect(result.current.searchOptions).toEqual([]);
  });
});
