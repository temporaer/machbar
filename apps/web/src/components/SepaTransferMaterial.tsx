import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import {
  buildEpcTransferPayload,
  validateSepaTransfer,
  type SepaTransfer,
  type Task,
} from "@machbar/shared";
import { isReadAccessError, localizedErrorMessage } from "../lib/errorMessage";
import type {
  TaskDetailEditReceipt,
  TaskDetailEditingSession,
} from "../lib/taskDetailEditingSession";
import { useLocale } from "../lib/locale";
import { useStrings } from "../lib/strings";
import { BottomSheet } from "./BottomSheet";
import {
  draftFromSepaTransfer,
  SepaTransferFields,
  sepaTransferFromDraft,
  sepaValidationMessage,
} from "./SepaTransferFields";

function euroAmount(amountCents: number, locale: string): string {
  const whole = Math.floor(amountCents / 100).toLocaleString(locale);
  const fraction = String(amountCents % 100).padStart(2, "0");
  return locale === "de" ? `${whole},${fraction} €` : `€${whole}.${fraction}`;
}

function qrOptions() {
  return {
    errorCorrectionLevel: "M" as const,
    margin: 4,
    width: 640,
    color: { dark: "#000000", light: "#ffffff" },
  };
}

async function qrCanvas(payload: string): Promise<HTMLCanvasElement> {
  const qr = QRCode.create(payload, { errorCorrectionLevel: "M" });
  if (qr.version > 13) throw new Error("The EPC payload exceeds QR version 13.");
  const canvas = document.createElement("canvas");
  await QRCode.toCanvas(canvas, payload, qrOptions());
  return canvas;
}

async function exportPng(transfer: SepaTransfer): Promise<Blob> {
  const qr = await qrCanvas(buildEpcTransferPayload(validateSepaTransfer(transfer)));
  const measurement = qr.getContext("2d");
  if (!measurement) throw new Error("The browser cannot measure the GiroCode label.");
  measurement.font = "600 21px sans-serif";
  const width = Math.max(qr.width, 720);
  const maxWidth = width - 36;
  const lines = [
    `Recipient: ${transfer.recipient}`,
    `IBAN: ${transfer.iban}`,
    `Amount: ${euroAmount(transfer.amountCents, "en")}`,
    ...(transfer.remittance ? [`Reference: ${transfer.remittance}`] : []),
  ];
  const rows: string[] = [];
  for (const line of lines) {
    let current = "";
    for (const character of line) {
      const next = current + character;
      if (current && measurement.measureText(next).width > maxWidth) {
        rows.push(current);
        current = character;
      } else {
        current = next;
      }
    }
    if (current) rows.push(current);
  }
  const output = document.createElement("canvas");
  output.width = width;
  output.height = qr.height + 36 + rows.length * 28 + 12;
  const context = output.getContext("2d");
  if (!context) throw new Error("The browser cannot draw the GiroCode PNG.");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, output.width, output.height);
  context.drawImage(qr, Math.floor((output.width - qr.width) / 2), 0);
  context.fillStyle = "#000000";
  context.textAlign = "center";
  context.font = "600 21px sans-serif";
  rows.forEach((row, index) => context.fillText(row, output.width / 2, qr.height + 36 + index * 28));
  return new Promise((resolve, reject) => {
    output.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("The browser could not create the GiroCode PNG."));
    }, "image/png");
  });
}

export interface SepaTransferEditorHandle {
  dirty: boolean;
  saving: boolean;
  /** A save was denied; the draft is gone and no exit may count it as saved. */
  retired: boolean;
  lastSavedReceipt: TaskDetailEditReceipt | undefined;
  save: () => Promise<{ saved: boolean; receipt?: TaskDetailEditReceipt }>;
  discard: () => void;
}

export function SepaTransferMaterial({
  transfer,
  revision,
  session,
  readUncertain = false,
  disabled = false,
  onSave,
  onEditorChange,
}: {
  transfer: SepaTransfer | null;
  revision: number;
  session: TaskDetailEditingSession;
  readUncertain?: boolean;
  disabled?: boolean;
  onSave: (transfer: SepaTransfer | null, revision: number) => Promise<Task | undefined>;
  onEditorChange?: (editor: SepaTransferEditorHandle | null) => void;
}) {
  const strings = useStrings();
  const { locale } = useLocale();
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [draft, setDraft] = useState(() => draftFromSepaTransfer(transfer));
  const [baselineDraft, setBaselineDraft] = useState(draft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retired, setRetired] = useState(false);
  const lastSavedReceipt = useRef<TaskDetailEditReceipt | null>(null);
  const [codeOpen, setCodeOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [codeUrl, setCodeUrl] = useState<{ payload: string; url: string } | null>(null);
  const [copied, setCopied] = useState<"recipient" | "iban" | "bic" | "amount" | "remittance" | null>(null);
  const payload = useMemo(
    () => {
      if (transfer == null) return null;
      try {
        return buildEpcTransferPayload(validateSepaTransfer(transfer));
      } catch {
        return null;
      }
    },
    [transfer],
  );
  const payloadToken = useMemo(() => ({}), [payload, readUncertain]);
  const currentPayloadToken = useRef(payloadToken);
  currentPayloadToken.current = payloadToken;
  const currentReadUncertain = useRef(readUncertain);
  currentReadUncertain.current = readUncertain;
  const exportGeneration = useRef(0);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const sessionRetired = session.retired;
  const baselineRevision = session.revisionForDraft("sepa") ?? revision;
  const stale = editing && (session.isDraftConflicted("sepa") || sessionRetired ||
    (baselineRevision !== null && (revision > baselineRevision ||
      (session.revision !== null && session.revision > baselineRevision))));
  useEffect(() => {
    if (!readUncertain) setSaved(false);
    setCopied(null);
  }, [readUncertain]);
  useEffect(() => {
    setCodeUrl(null);
    setCodeOpen(false);
    setDetailsOpen(false);
    setCopied(null);
  }, [payload]);
  useEffect(() => {
    if (!editing) setDraft(draftFromSepaTransfer(transfer));
  }, [transfer]);
  useEffect(() => {
    if (!sessionRetired) return;
    lastSavedReceipt.current = null;
    setDraft(draftFromSepaTransfer(transfer));
    setBaselineDraft(draftFromSepaTransfer(transfer));
    setEditing(false);
    setRetired(true);
  }, [sessionRetired, transfer]);
  useEffect(() => {
    let active = true;
    setCodeUrl(null);
    setCodeError(null);
    if (codeOpen && payload && !readUncertain) {
      void QRCode.toDataURL(payload, qrOptions()).then((url) => {
        const qr = QRCode.create(payload, { errorCorrectionLevel: "M" });
        if (qr.version > 13) throw new Error("The EPC payload exceeds QR version 13.");
        if (active) setCodeUrl({ payload, url });
      }).catch((cause: unknown) => {
        if (active) setCodeError(localizedErrorMessage(cause, strings));
      });
    }
    return () => { active = false; };
  }, [codeOpen, payload, readUncertain, strings]);

  const beginEdit = () => {
    if (!session.begin("sepa", { sepaTransfer: transfer })) return;
    exportGeneration.current += 1;
    lastSavedReceipt.current = null;
    setRetired(false);
    setCopied(null);
    setDraft(draftFromSepaTransfer(transfer));
    setBaselineDraft(draftFromSepaTransfer(transfer));
    setError(null);
    setCodeOpen(false);
    setEditing(true);
  };
  const cancelEdit = () => {
    lastSavedReceipt.current = null;
    setDraft(draftFromSepaTransfer(transfer));
    setError(null);
    session.endDraft("sepa");
    setEditing(false);
  };
  const isDirty = () => editing && (Object.keys(draft) as (keyof typeof draft)[])
    .some((key) => draft[key] !== baselineDraft[key]);
  const priorSaveOutcome = () => ({
    saved: true,
    ...(lastSavedReceipt.current !== null ? { receipt: lastSavedReceipt.current } : {}),
  });
  const save = async (): Promise<{ saved: boolean; receipt?: TaskDetailEditReceipt }> => {
    if (retired || sessionRetired) return { saved: false };
    if (!editing) return priorSaveOutcome();
    if (saving || stale || disabled || readUncertain) return { saved: false };
    let value: SepaTransfer | null;
    try {
      value = sepaTransferFromDraft(draft);
    } catch (cause) {
      setError(sepaValidationMessage(cause, strings));
      return { saved: false };
    }
    setSaving(true);
    setError(null);
    try {
      const result = await session.commit(
        "sepa",
        (expectedRevision) => onSave(value, expectedRevision),
        (updated) => {
          const actual = updated.sepaTransfer;
          if (value === null || !actual) return value === actual;
          return actual.recipient === value.recipient && actual.iban === value.iban &&
            actual.amountCents === value.amountCents && actual.bic === value.bic &&
            (actual.remittance ?? "") === (value.remittance ?? "");
        },
        undefined,
        (owner, baseline, updated) => {
          if (!baseline || typeof baseline !== "object") return false;
          const snapshot = baseline as { title?: string; notes?: string };
          if (owner === "title" && typeof snapshot.title === "string") {
            return updated.title === snapshot.title;
          }
          if (owner === "notes" && typeof snapshot.notes === "string") {
            return updated.notes === snapshot.notes;
          }
          return false;
        },
      );
      if (!active.current) return { saved: false };
      if (result.kind === "retired") return { saved: false };
      if ((result.kind !== "committed" && result.kind !== "unchanged") || result.receipt.sessionId !== session.sessionId) {
        setError(strings.sepaExitSaveFailed);
        return { saved: false };
      }
      const receipt = result.receipt;
      lastSavedReceipt.current = receipt;
      session.endDraft("sepa");
      exportGeneration.current += 1;
      setSaved(currentReadUncertain.current);
      setDraft(draftFromSepaTransfer(value));
      setCodeUrl(null);
      setCodeOpen(false);
      setEditing(false);
      return { saved: true, receipt };
    } catch (cause) {
      if (!active.current) return { saved: false };
      if (isReadAccessError(cause)) {
        setDraft(draftFromSepaTransfer(transfer));
        setEditing(false);
        setRetired(true);
      }
      setError(sepaValidationMessage(cause, strings));
      return { saved: false };
    } finally {
      if (active.current) setSaving(false);
    }
  };
  const dirty = isDirty();
  const editorOperations = useRef({ save, discard: cancelEdit });
  editorOperations.current = { save, discard: cancelEdit };
  const editorHandle = useMemo<SepaTransferEditorHandle>(() => ({
    dirty,
    saving,
    retired,
    get lastSavedReceipt() { return lastSavedReceipt.current ?? undefined; },
    save: () => editorOperations.current.save(),
    discard: () => editorOperations.current.discard(),
  }), [dirty, saving, retired]);
  useLayoutEffect(() => {
    onEditorChange?.(editorHandle);
  }, [editorHandle, onEditorChange]);
  useLayoutEffect(() => () => onEditorChange?.(null), [onEditorChange]);
  const copy = async (field: NonNullable<typeof copied>, value: string) => {
    const token = payloadToken;
    const generation = exportGeneration.current;
    setCopied(null);
    try {
      await navigator.clipboard.writeText(value);
      if (active.current && currentPayloadToken.current === token && exportGeneration.current === generation) setCopied(field);
    } catch {
      if (active.current && currentPayloadToken.current === token && exportGeneration.current === generation) setError(strings.sepaCopyError);
    }
  };
  const amount = transfer != null && payload ? euroAmount(transfer.amountCents, locale) : "";

  return (
    <section className="section sepa-transfer" aria-label={strings.sepaTransferTitle}>
      <div className="row-between">
        <h2 className="section-title">{strings.sepaTransferTitle}</h2>
        {!editing && !readUncertain ? (
          <button type="button" className="btn btn-sm" disabled={disabled || sessionRetired} onClick={beginEdit}>
            {transfer != null ? strings.sepaEdit : strings.sepaTransferAdd}
          </button>
        ) : null}
      </div>
      {editing ? (
        <div className="stack">
          <SepaTransferFields draft={draft} disabled={saving || disabled} onChange={setDraft} />
          {readUncertain ? <p>{strings.sepaReadUncertain}</p> : null}
          {stale ? <p role="alert" className="capture-error">{strings.sepaStaleDraft}</p> : null}
          {error ? <p role="alert" className="capture-error">{error}</p> : null}
          <div className="row">
            <button type="button" className="btn btn-sm btn-primary" disabled={saving || disabled || stale || readUncertain} onClick={() => void save()}>
              {strings.sepaSave}
            </button>
            {stale ? <button type="button" className="btn btn-sm" disabled={saving || disabled || readUncertain} onClick={() => {
              if (!session.rebaseDraftToRead("sepa", { sepaTransfer: transfer })) return;
              setDraft(draftFromSepaTransfer(transfer));
              setBaselineDraft(draftFromSepaTransfer(transfer));
              setError(null);
            }}>{strings.sepaReloadDraft}</button> : null}
            <button type="button" className="btn btn-sm" disabled={saving} onClick={cancelEdit}>
              {strings.sepaCancel}
            </button>
          </div>
        </div>
      ) : readUncertain ? (
        <p role={saved ? "status" : undefined}>{saved ? strings.sepaSavedAwaitingRead : strings.sepaReadUncertain}</p>
      ) : transfer != null && !payload ? (
        <p role="alert" className="capture-error">{strings.sepaInvalidStored}</p>
      ) : transfer != null ? (
        <>
          <div className="sepa-transfer-summary">
            <span>{transfer.recipient}</span>
            <strong>{amount}</strong>
          </div>
          <details className="sepa-transfer-details" open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
            <summary>{strings.sepaShowDetails}</summary>
            <dl>
              {([
                [strings.sepaRecipient, transfer.recipient, "recipient"],
                [strings.sepaIban, transfer.iban, "iban"],
                [strings.sepaBic, transfer.bic || null, "bic"],
                [strings.sepaAmount, amount, "amount"],
                [strings.sepaRemittance, transfer.remittance || null, "remittance"],
              ] as const).map(([label, value, key]) => (
                <div className="sepa-transfer-detail" key={key}>
                  <dt>{label}</dt>
                  <dd>{value ?? "—"}</dd>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={value === null}
                    aria-label={`${strings.sepaCopyField(label)}${copied === key ? `: ${strings.sepaCopied}` : ""}`}
                    onClick={() => { if (value !== null) void copy(key, value); }}
                  >
                    {copied === key ? strings.sepaCopied : strings.sepaCopy}
                  </button>
                </div>
              ))}
            </dl>
          </details>
          {copied ? <span role="status" className="text-muted">{{
            recipient: strings.sepaRecipient,
            iban: strings.sepaIban,
            bic: strings.sepaBic,
            amount: strings.sepaAmount,
            remittance: strings.sepaRemittance,
          }[copied]}: {strings.sepaCopied}</span> : null}
          <div className="row">
            <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => { setError(null); setCodeOpen(true); }}>
              {strings.sepaShowCode}
            </button>
            <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => {
              const exportToken = payloadToken;
              const generation = exportGeneration.current;
              void exportPng(transfer).then((blob) => {
                if (!active.current || currentPayloadToken.current !== exportToken || exportGeneration.current !== generation) return;
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement("a");
                const name = transfer.recipient.normalize("NFKD")
                  .replace(/[\u0300-\u036f]/gu, "")
                  .replace(/[^a-zA-Z0-9]+/gu, "-")
                  .replace(/^-|-$/gu, "")
                  .slice(0, 40) || "transfer";
                anchor.href = url;
                anchor.download = `girocode-${name}.png`;
                anchor.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
              }).catch((cause: unknown) => {
                if (active.current && currentPayloadToken.current === exportToken && exportGeneration.current === generation) setError(localizedErrorMessage(cause, strings));
              });
            }}>
              {strings.sepaDownloadPng}
            </button>
          </div>
        </>
      ) : (
        <p className="text-muted">{strings.sepaTransferEmpty}</p>
      )}
      {!editing && error ? <p role="alert" className="capture-error">{error}</p> : null}
      {codeOpen && payload && !readUncertain ? (
        <BottomSheet
          title={strings.sepaShowCode}
          labelledBy="sepa-code-title"
          onClose={() => setCodeOpen(false)}
        >
          <div className="sepa-code-content">
            <p>{strings.sepaCodeInstructions}</p>
            {codeError ? <p role="alert" className="capture-error">{codeError}</p> : codeUrl?.payload === payload ? <img src={codeUrl.url} alt={strings.sepaCodeAlt} /> : <p role="status">{strings.loading}</p>}
            <dl>
              <div><dt>{strings.sepaRecipient}</dt><dd>{transfer?.recipient}</dd></div>
              <div><dt>{strings.sepaIban}</dt><dd>{transfer?.iban}</dd></div>
              <div><dt>{strings.sepaAmount}</dt><dd>{amount}</dd></div>
              {transfer?.remittance ? <div><dt>{strings.sepaRemittance}</dt><dd>{transfer.remittance}</dd></div> : null}
            </dl>
            <button type="button" className="btn" onClick={() => setCodeOpen(false)}>{strings.close}</button>
          </div>
        </BottomSheet>
      ) : null}
    </section>
  );
}
