import { useState } from "react";
import type { Member } from "@machbar/shared";
import { localizedErrorMessage } from "../lib/errorMessage";
import { useStrings } from "../lib/strings";
import { BottomSheet } from "./BottomSheet";
import { ErrorState, LoadingState } from "./AsyncStates";
import { MemberChoiceGroup } from "./MemberChoiceGroup";

export function MemberSelectionSheet({
  title,
  label,
  idPrefix,
  members,
  value,
  valueIsExplicit = true,
  unassignedLabel,
  hint,
  onClose,
  onCancel,
  onSelect,
  canOffer = false,
  excludeMemberId,
  onOffer,
  pendingRecipientName,
  onWithdraw,
  handoffLoading = false,
  handoffError = null,
  onRetryHandoffs,
}: {
  title: string;
  label: string;
  idPrefix: string;
  members: Member[];
  value: number | null;
  valueIsExplicit?: boolean | undefined;
  unassignedLabel: string | null;
  hint?: string | undefined;
  onClose: () => void;
  onCancel?: () => void;
  onSelect: (memberId: number | null) => Promise<void>;
  canOffer?: boolean;
  excludeMemberId?: number | null;
  onOffer?: (memberId: number) => Promise<void>;
  pendingRecipientName?: string | null | undefined;
  onWithdraw?: (() => Promise<void>) | undefined;
  handoffLoading?: boolean;
  handoffError?: string | null;
  onRetryHandoffs?: () => void;
}) {
  const strings = useStrings();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offerTarget, setOfferTarget] = useState("");

  const choose = async (memberId: number | null) => {
    if (saving) return;
    if (memberId === value && valueIsExplicit) {
      (onCancel ?? onClose)();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSelect(memberId);
      onClose();
    } catch (cause) {
      setError(localizedErrorMessage(cause, strings));
    } finally {
      setSaving(false);
    }
  };

  return (
    <BottomSheet title={title} onClose={() => {
      if (!saving) (onCancel ?? onClose)();
    }}>
      <div className="stack task-quick-action-sheet">
        {hint ? <p className="text-muted">{hint}</p> : null}
        <MemberChoiceGroup
          label={label}
          idPrefix={idPrefix}
          members={members}
          value={value}
          onChange={(memberId) => void choose(memberId)}
          unassignedLabel={unassignedLabel}
          disabled={saving}
          autoFocus
        />
        {handoffLoading ? <LoadingState /> : null}
        {handoffError ? <ErrorState message={handoffError} {...(onRetryHandoffs ? { onRetry: onRetryHandoffs } : {})} /> : null}
        {pendingRecipientName && onWithdraw ? (
          <div className="stack">
            <p className="text-muted">{strings.handoffWaitingFor(pendingRecipientName)}</p>
            <button type="button" className="btn" disabled={saving} onClick={async () => {
              setSaving(true);
              setError(null);
              try { await onWithdraw(); }
              catch (cause) { setError(localizedErrorMessage(cause, strings)); }
              finally { setSaving(false); }
            }}>{strings.handoffWithdraw}</button>
          </div>
        ) : canOffer && onOffer ? (
          <div className="stack">
            <label className="field-label" htmlFor={`${idPrefix}-handoff`}>{strings.handoffOffer}</label>
            <select id={`${idPrefix}-handoff`} value={offerTarget} onChange={(event) => setOfferTarget(event.target.value)} disabled={saving}>
              <option value="">{strings.selectHandoffMember}</option>
              {members.filter((member) => member.id !== excludeMemberId).map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
            </select>
            <button type="button" className="btn" disabled={saving || !offerTarget} onClick={async () => {
              if (!offerTarget) return;
              setSaving(true);
              setError(null);
              try { await onOffer(Number(offerTarget)); onClose(); }
              catch (cause) { setError(localizedErrorMessage(cause, strings)); }
              finally { setSaving(false); }
            }}>{strings.handoffSend}</button>
          </div>
        ) : null}
        {error ? <div className="task-row-error" role="alert">{error}</div> : null}
        <button type="button" className="btn" onClick={onCancel ?? onClose} disabled={saving}>
          {strings.cancel}
        </button>
      </div>
    </BottomSheet>
  );
}
