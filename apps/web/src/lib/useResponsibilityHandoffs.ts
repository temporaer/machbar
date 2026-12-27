import { useCallback, useMemo } from "react";
import { api } from "./api";
import { useAsync } from "./useAsync";
import { useVisibleRefreshInterval } from "./refresh";

export function useResponsibilityHandoffs(enabled: boolean, memberId: number | null) {
  const active = enabled && memberId !== null;
  const selectionKey = active ? `member:${memberId}` : "disabled";
  const accessResource = useMemo(
    () => ({ type: "view" as const, key: `responsibility-handoffs:${selectionKey}` }),
    [selectionKey],
  );
  const fetchHandoffs = useCallback(
    () => active ? api.getResponsibilityHandoffs() : Promise.resolve([]),
    [active],
  );
  const { data, reload } = useAsync(fetchHandoffs, [selectionKey], accessResource);
  const refreshIfActive = useCallback(() => {
    if (active) reload();
  }, [active, reload]);
  useVisibleRefreshInterval(refreshIfActive);
  return active ? data ?? [] : [];
}
