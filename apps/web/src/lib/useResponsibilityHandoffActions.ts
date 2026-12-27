import { api } from "./api";
import { useItemMutations } from "./useItemMutations";
import { useStrings } from "./strings";

export function useResponsibilityHandoffActions() {
  const strings = useStrings();
  const { run, ...feedback } = useItemMutations();
  const offer = (entityType: "task" | "project", workItemId: number, recipientMemberId: number, expectedRevision: number) =>
    run({ id: workItemId, throwOnError: true, mutate: () => api.offerResponsibility({ entityType, workItemId, recipientMemberId, expectedRevision }) });
  const resolve = (id: number, decision: "accept" | "decline" | "withdraw" | "retain") =>
    run({
      id,
      throwOnError: true,
      mutate: () => api.resolveResponsibilityHandoff(id, decision),
      committedError: (result) => decision === "accept" && result.status === "stale" ? strings.apiErrorMessages.handoff_stale : undefined,
    });
  return { ...feedback, offer, resolve };
}
