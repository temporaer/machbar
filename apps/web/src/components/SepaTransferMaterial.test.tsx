import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import QRCode from "qrcode";
import { describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "../lib/locale";
import { SepaTransferMaterial } from "./SepaTransferMaterial";

const transfer = {
  recipient: "Synthetic Example",
  iban: "DE36000000000000000000",
  amountCents: 123,
  remittance: "Initial",
};

describe("SEPA material editing", () => {
  it("keeps malformed stored details recoverable without exposing payment actions", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<LocaleProvider initialLocale="en">
      <SepaTransferMaterial transfer={{ ...transfer, iban: "DE58A00000000000000000" }} revision={1} onSave={onSave} />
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
      <SepaTransferMaterial transfer={malformed} revision={1} onSave={onSave} />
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
      <SepaTransferMaterial transfer={false as unknown as typeof transfer} revision={1} onSave={vi.fn()} />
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
    render(<LocaleProvider initialLocale="en"><SepaTransferMaterial transfer={transfer} revision={1} onSave={onSave} /></LocaleProvider>);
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
        <SepaTransferMaterial transfer={{ ...transfer, recipient: "—", remittance: "—" }} revision={1} onSave={vi.fn()} />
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
        <SepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={vi.fn()} />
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
      <SepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={vi.fn()} />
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
        <SepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={vi.fn()} />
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
    const onSave = vi.fn().mockResolvedValue({ id: 1, revision: 2, sepaTransfer: saved });
    const renderMaterial = (revision: number, value: typeof transfer | null, readUncertain = false) => (
      <LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={value} revision={revision} readUncertain={readUncertain} onSave={onSave} />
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
        <SepaTransferMaterial transfer={value} revision={revision} onSave={onSave} />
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
      <SepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={onSave} />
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
    const renderMaterial = (readUncertain: boolean) => <LocaleProvider initialLocale="en">
      <SepaTransferMaterial transfer={transfer} revision={1} readUncertain={readUncertain} onSave={vi.fn().mockResolvedValue(undefined)} />
    </LocaleProvider>;
    const { rerender } = render(renderMaterial(false));
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save payment details" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Show GiroCode" })).toBeVisible());
    rerender(renderMaterial(true));
    expect(screen.getByText("Payment details are unavailable until the task refresh succeeds.")).toBeVisible();
  });
});
