import { api } from "./api";
import { useItemMutations } from "./useItemMutations";

export function useResponsibilityHandoffActions() {
  const { run, ...feedback } = useItemMutations();
  const offer = (entityType: "task" | "project", workItemId: number, recipientMemberId: number, expectedRevision: number) =>
    run({ id: workItemId, throwOnError: true, mutate: () => api.offerResponsibility({ entityType, workItemId, recipientMemberId, expectedRevision }) });
  const resolve = (id: number, decision: "accept" | "decline" | "withdraw") =>
    run({ id, throwOnError: true, mutate: () => api.resolveResponsibilityHandoff(id, decision) });
  return { ...feedback, offer, resolve };
}
