import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import QRCode from "qrcode";
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { LocaleProvider } from "../lib/locale";
import { useTaskDetailEditingSession } from "../lib/taskDetailEditingSession";
import { makeTask } from "../test/fixtures";
import { SepaTransferMaterial } from "./SepaTransferMaterial";

const transfer = {
  recipient: "Synthetic Example",
  iban: "DE36000000000000000000",
  amountCents: 123,
  remittance: "Initial",
};

type SessionBoundProps = Omit<ComponentProps<typeof SepaTransferMaterial>, "session">;

function SessionBoundSepaTransferMaterial({ recoveredSessionId, onSession, ...props }: SessionBoundProps & {
  recoveredSessionId?: symbol | null;
  onSession?: (id: symbol | null) => void;
}) {
  const session = useTaskDetailEditingSession({
    taskId: 1,
    openingId: 1,
    memberId: null,
    readRevision: props.revision,
    recoveredSessionId: recoveredSessionId ?? null,
  });
  onSession?.(session.sessionId);
  return <SepaTransferMaterial {...props} session={session} />;
}

describe("SEPA material editing", () => {
  it.each([401, 403, 404])("retires a rejected draft after save returns %s even if the transfer stays readable", async status => {
    const cause = Object.assign(new Error("Access denied"), { name: "ApiError", status });
    const onSave = vi.fn().mockRejectedValue(cause);
    let sessionId: symbol | null = null;
    const material = (recoveredSessionId: symbol | null = null) => <LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} onSave={onSave}
        recoveredSessionId={recoveredSessionId} onSession={id => { sessionId = id; }} />
    </LocaleProvider>;
    const { rerender } = render(material());
    const retiredSessionId = sessionId!;
    fireEvent.click(screen.getByRole("button", { name: "Edit payment details" }));
    fireEvent.change(screen.getByLabelText("Remittance information"), { target: { value: "Rejected draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));
    await waitFor(() => expect(screen.queryByLabelText("Remittance information")).not.toBeInTheDocument());
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit payment details" })).toBeDisabled();
    expect(onSave).toHaveBeenCalledOnce();
    rerender(material(retiredSessionId));
    fireEvent.click(screen.getByRole("button", { name: "Edit payment details" }));
    expect(screen.getByLabelText("Remittance information")).toHaveValue("Initial");
  });

  it.each([409, 500])("retains a payment draft after ordinary save failure %s", async status => {
    const cause = Object.assign(new Error("Save failed"), {
      name: "ApiError", status, code: status === 409 ? "stale_write_conflict" : undefined,
    });
    render(<LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} onSave={vi.fn().mockRejectedValue(cause)} />
    </LocaleProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Edit payment details" }));
    fireEvent.change(screen.getByLabelText("Remittance information"), { target: { value: "Keep draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));
    await waitFor(() => expect(screen.getAllByRole("alert").length).toBeGreaterThan(0));
    expect(screen.getByLabelText("Remittance information")).toHaveValue("Keep draft");
  });

  it("keeps the draft when a successful save response has no usable revision", async () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} onSave={onSave} />
    </LocaleProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Edit payment details" }));
    fireEvent.change(screen.getByLabelText("Remittance information"), { target: { value: "Keep until revision is known" } });
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(
      "The payment details could not be saved safely. Stay here to check the draft.",
    ));
    expect(screen.getByLabelText("Remittance information")).toHaveValue("Keep until revision is known");
    expect(screen.getByRole("button", { name: "Save payment details" })).toBeVisible();
  });

  it("restores expanded details and GiroCode intent after an unchanged refetch", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL").mockImplementation(() => Promise.resolve("data:image/png;base64,synthetic"));
    try {
      const material = (readUncertain: boolean, value = transfer) => <LocaleProvider initialLocale="en">
        <SessionBoundSepaTransferMaterial transfer={value} revision={1} readUncertain={readUncertain} onSave={vi.fn()} />
      </LocaleProvider>;
      const { rerender } = render(material(false));
      const details = screen.getByText("Show payment details").closest("details")!;
      details.open = true;
      fireEvent(details, new Event("toggle"));
      fireEvent.click(screen.getByRole("button", { name: "Show GiroCode" }));
      await screen.findByRole("img", { name: /GiroCode/ });
      rerender(material(true));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.queryByText("Synthetic Example")).not.toBeInTheDocument();
      rerender(material(false, { ...transfer }));
      await screen.findByRole("img", { name: /GiroCode/ });
      expect(screen.getByText("Show payment details").closest("details")).toHaveAttribute("open");
      rerender(material(false, { ...transfer, amountCents: 500 }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByText("Show payment details").closest("details")).not.toHaveAttribute("open");
    } finally {
      qr.mockRestore();
    }
  });

  it("announces QR generation failure inside the active GiroCode dialog instead of loading", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL").mockRejectedValue(new Error("QR generation failed"));
    try {
      render(<LocaleProvider initialLocale="en">
        <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} onSave={vi.fn()} />
      </LocaleProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Show GiroCode" }));
      const dialog = screen.getByRole("dialog");
      await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("QR generation failed"));
      expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();
    } finally {
      qr.mockRestore();
    }
  });

  it("keeps malformed stored details recoverable without exposing payment actions", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={{ ...transfer, iban: "DE58A00000000000000000" }} revision={1} onSave={onSave} />
    </LocaleProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("saved payment details are invalid");
    expect(screen.queryByText("Synthetic Example")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /copy|GiroCode|PNG/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit payment details" }));
    expect(screen.getByLabelText("IBAN")).toHaveValue("DE58A00000000000000000");
    fireEvent.change(screen.getByLabelText("IBAN"), { target: { value: transfer.iban } });
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(transfer, 1));
  });

  it("allows malformed transported values to be cleared without rendering or exporting them", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const malformed = { ...transfer, recipient: { toString: null, valueOf: null }, amountCents: { toString: null, valueOf: null } } as unknown as typeof transfer;
    render(<LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={malformed} revision={1} onSave={onSave} />
    </LocaleProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("saved payment details are invalid");
    fireEvent.click(screen.getByRole("button", { name: "Edit payment details" }));
    for (const label of ["IBAN", "Remittance information"]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: "" } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(null, 1));
  });

  it("does not mistake a malformed falsy transported value for an absent transfer", () => {
    render(<LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={false as unknown as typeof transfer} revision={1} onSave={vi.fn()} />
    </LocaleProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("saved payment details are invalid");
    expect(screen.getByRole("button", { name: "Edit payment details" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show GiroCode" })).not.toBeInTheDocument();
  });

  it.each([
    ["IBAN", "AE070000000000000000000", /country is not supported/i],
    ["BIC (optional)", "TESTZZXX", /assigned country code/i],
    ["Remittance information", "💶".repeat(100), /331 UTF-8 bytes/i],
    ["Remittance information", "first\nsecond", /line breaks and control/i],
  ])("explains invalid %s without sending a write", (label, value, message) => {
    const onSave = vi.fn();
    render(<LocaleProvider initialLocale="en"><SessionBoundSepaTransferMaterial transfer={transfer} revision={1} onSave={onSave} /></LocaleProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Edit payment details" }));
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Show GiroCode" })).not.toBeInTheDocument();
  });

  it("copies a literal dash and announces which field was copied, but not an absent optional field", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      render(<LocaleProvider initialLocale="en">
        <SessionBoundSepaTransferMaterial transfer={{ ...transfer, recipient: "—", remittance: "—" }} revision={1} onSave={vi.fn()} />
      </LocaleProvider>);
      fireEvent.click(screen.getByText("Show payment details"));
      expect(screen.getByRole("button", { name: "Copy BIC (optional)" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Copy Remittance information" })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Copy Remittance information" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("—"));
      expect(screen.getByRole("button", { name: /Remittance information.*Copied/i })).toBeVisible();
      expect(screen.getByRole("status")).toHaveTextContent(/Remittance information.*Copied|Copied.*Remittance information/i);
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("does not announce a copy that finishes after the read becomes uncertain", async () => {
    let finish!: () => void;
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: () => new Promise<void>((resolve) => { finish = resolve; }),
    } });
    try {
      const material = (readUncertain: boolean) => <LocaleProvider initialLocale="en">
        <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={vi.fn()} />
      </LocaleProvider>;
      const { rerender } = render(material(false));
      fireEvent.click(screen.getByText("Show payment details"));
      fireEvent.click(screen.getByRole("button", { name: "Copy IBAN" }));
      rerender(material(true));
      rerender(material(false));
      await act(async () => { finish(); });
      fireEvent.click(screen.getByText("Show payment details"));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Copy IBAN" })).toBeVisible();
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("suppresses payment output while the canonical task read is uncertain", () => {
    const renderMaterial = (readUncertain: boolean) => <LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={vi.fn()} />
    </LocaleProvider>;
    const { rerender } = render(renderMaterial(false));
    expect(screen.getAllByText("Synthetic Example")).toHaveLength(2);
    rerender(renderMaterial(true));
    expect(screen.queryAllByText("Synthetic Example")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Show GiroCode" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save PNG" })).not.toBeInTheDocument();
    rerender(renderMaterial(false));
    expect(screen.getAllByText("Synthetic Example")).toHaveLength(2);
  });

  it.each(["edit", "retire", "failed read", "failed read and recovery"] as const)("does not download an export that finishes after %s", async action => {
    let finish!: BlobCallback;
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      measureText: () => ({ width: 10 }), fillRect: () => {}, drawImage: () => {}, fillText: () => {},
    } as unknown as CanvasRenderingContext2D);
    const qr = vi.spyOn(QRCode, "toCanvas").mockResolvedValue(undefined);
    const blob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => { finish = callback; });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      const renderMaterial = (readUncertain: boolean) => <LocaleProvider initialLocale="en">
        <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={vi.fn()} />
      </LocaleProvider>;
      const { unmount, rerender } = render(renderMaterial(false));
      fireEvent.click(screen.getByRole("button", { name: "Save PNG" }));
      await waitFor(() => expect(blob).toHaveBeenCalledOnce());
      if (action === "edit") {
        fireEvent.click(screen.getByRole("button", { name: /edit/i }));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      } else if (action === "retire") {
        unmount();
      } else {
        rerender(renderMaterial(true));
        if (action === "failed read and recovery") rerender(renderMaterial(false));
      }
      await act(async () => { finish(new Blob(["synthetic"])); });
      expect(click).not.toHaveBeenCalled();
    } finally {
      canvas.mockRestore();
      qr.mockRestore();
      blob.mockRestore();
      click.mockRestore();
    }
  });

  it.each([false, true])("hides old payment until the committed update is read (clear=%s)", async clear => {
    const saved = clear ? null : { ...transfer, amountCents: 500 };
    const onSave = vi.fn().mockResolvedValue(makeTask({ id: 1, revision: 2, sepaTransfer: saved }));
    const renderMaterial = (revision: number, value: typeof transfer | null, readUncertain = false) => (
      <LocaleProvider initialLocale="en">
        <SessionBoundSepaTransferMaterial transfer={value} revision={revision} readUncertain={readUncertain} onSave={onSave} />
      </LocaleProvider>
    );
    const { rerender } = render(renderMaterial(1, transfer));
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    if (clear) {
      for (const label of ["Recipient", "IBAN", "Amount in EUR", "Remittance information"]) {
        fireEvent.change(screen.getByLabelText(label), { target: { value: "" } });
      }
    } else {
      fireEvent.change(screen.getByLabelText("Amount in EUR"), { target: { value: "5.00" } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));
    rerender(renderMaterial(1, transfer, true));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Show GiroCode" })).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Save PNG" })).not.toBeInTheDocument();
    expect(screen.queryByText("Synthetic Example")).not.toBeInTheDocument();
    rerender(renderMaterial(2, saved));
    if (clear) expect(screen.queryByRole("button", { name: "Show GiroCode" })).not.toBeInTheDocument();
    else expect(screen.getAllByText("€5.00")).toHaveLength(2);
  });

  it("keeps a stale draft without saving it over newer payment details", () => {
    const onSave = vi.fn();
    const renderMaterial = (revision: number, value = transfer) => (
      <LocaleProvider initialLocale="en">
        <SessionBoundSepaTransferMaterial transfer={value} revision={revision} onSave={onSave} />
      </LocaleProvider>
    );
    const { rerender } = render(renderMaterial(1));
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    fireEvent.change(screen.getByLabelText("Remittance information"), { target: { value: "Draft" } });
    rerender(renderMaterial(2, { ...transfer, amountCents: 500 }));
    expect(screen.getByLabelText("Remittance information")).toHaveValue("Draft");
    expect(screen.getByRole("button", { name: "Save payment details" })).toBeDisabled();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /reload payment/i }));
    expect(screen.getByLabelText("Remittance information")).toHaveValue("Initial");
    expect(screen.getByLabelText("Amount in EUR")).toHaveValue("5.00");
  });

  it("retains a draft during an uncertain read and permits cancellation", () => {
    const onSave = vi.fn();
    const renderMaterial = (readUncertain: boolean) => <LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={onSave} />
    </LocaleProvider>;
    const { rerender } = render(renderMaterial(false));
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    fireEvent.change(screen.getByLabelText("Remittance information"), { target: { value: "Unsaved draft" } });
    rerender(renderMaterial(true));
    expect(screen.getByLabelText("Remittance information")).toHaveValue("Unsaved draft");
    expect(screen.getByRole("button", { name: "Save payment details" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryAllByText("Synthetic Example")).toHaveLength(0);
    expect(onSave).not.toHaveBeenCalled();
    rerender(renderMaterial(false));
    expect(screen.getAllByText("Synthetic Example")).toHaveLength(2);
  });

  it("does not describe a later failed remote read as a local save", async () => {
    const onSave = vi.fn().mockResolvedValue(makeTask({ id: 1, revision: 2 }));
    const renderMaterial = (readUncertain: boolean) => <LocaleProvider initialLocale="en">
      <SessionBoundSepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={onSave} />
    </LocaleProvider>;
    const { rerender } = render(renderMaterial(false));
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Show GiroCode" })).toBeVisible());
    expect(onSave).toHaveBeenCalledWith(transfer, 1);
    rerender(renderMaterial(true));
    expect(screen.getByText("Payment details are unavailable until the task refresh succeeds.")).toBeVisible();
  });
});
