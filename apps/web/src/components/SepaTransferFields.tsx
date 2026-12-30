import { useId } from "react";
import {
  parseEuroAmountToCents,
  SepaTransferValidationError,
  validateSepaTransfer,
  type SepaTransfer,
} from "@machbar/shared";
import { localizedErrorMessage } from "../lib/errorMessage";
import { useStrings } from "../lib/strings";

type Strings = ReturnType<typeof useStrings>;

export function sepaValidationMessage(error: unknown, strings: Strings): string {
  if (error instanceof SepaTransferValidationError) {
    switch (error.field) {
      case "recipient": return strings.sepaInvalidRecipient;
      case "iban": return strings.sepaInvalidIban;
      case "bic": return strings.sepaInvalidBic;
      case "amountCents": return strings.sepaInvalidAmount;
      case "remittance": return strings.sepaInvalidRemittance;
    }
  }
  return localizedErrorMessage(error, strings);
}

export interface SepaTransferDraft {
  recipient: string;
  iban: string;
  bic: string;
  amount: string;
  remittance: string;
}

export function emptySepaTransferDraft(): SepaTransferDraft {
  return { recipient: "", iban: "", bic: "", amount: "", remittance: "" };
}

export function draftFromSepaTransfer(
  transfer: SepaTransfer | null,
): SepaTransferDraft {
  if (!transfer) return emptySepaTransferDraft();
  const whole = Math.floor(transfer.amountCents / 100);
  const fraction = String(transfer.amountCents % 100).padStart(2, "0");
  return {
    recipient: transfer.recipient,
    iban: transfer.iban,
    bic: transfer.bic ?? "",
    amount: `${whole}.${fraction}`,
    remittance: transfer.remittance ?? "",
  };
}

export function sepaTransferFromDraft(draft: SepaTransferDraft): SepaTransfer | null {
  if (Object.values(draft).every((value) => value.trim() === "")) return null;
  return validateSepaTransfer({
    recipient: draft.recipient,
    iban: draft.iban,
    amountCents: parseEuroAmountToCents(draft.amount),
    ...(draft.bic !== "" ? { bic: draft.bic } : {}),
    ...(draft.remittance !== "" ? { remittance: draft.remittance } : {}),
  });
}

export function SepaTransferFields({
  draft,
  disabled = false,
  onChange,
}: {
  draft: SepaTransferDraft;
  disabled?: boolean;
  onChange: (draft: SepaTransferDraft) => void;
}) {
  const strings = useStrings();
  const id = useId();
  const field = (key: keyof SepaTransferDraft, label: string, type = "text") => (
    <label className="field" htmlFor={`${id}-${key}`} key={key}>
      {label}
      <input
        id={`${id}-${key}`}
        type={type}
        inputMode={key === "amount" ? "decimal" : undefined}
        autoComplete="off"
        disabled={disabled}
        value={draft[key]}
        onChange={(event) => onChange({ ...draft, [key]: event.target.value })}
      />
    </label>
  );

  return (
    <div className="sepa-transfer-fields">
      {field("recipient", strings.sepaRecipient)}
      {field("iban", strings.sepaIban)}
      {field("bic", strings.sepaBic)}
      {field("amount", strings.sepaAmount)}
      <label className="field" htmlFor={`${id}-remittance`}>
        {strings.sepaRemittance}
        <textarea
          id={`${id}-remittance`}
          disabled={disabled}
          value={draft.remittance}
          rows={2}
          onChange={(event) => onChange({ ...draft, remittance: event.target.value })}
        />
      </label>
    </div>
  );
}
