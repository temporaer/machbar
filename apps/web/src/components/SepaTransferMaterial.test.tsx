import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

describe("SEPA material", () => {
  it("shows no manual editor or empty payment section", () => {
    const material = (value: typeof transfer | null) => <LocaleProvider initialLocale="en">
      <SepaTransferMaterial transfer={value} />
    </LocaleProvider>;
    const { rerender } = render(material(transfer));
    expect(screen.getAllByText("Synthetic Example")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Edit payment details" })).not.toBeInTheDocument();
    rerender(material(null));
    expect(screen.queryByRole("region", { name: "Payment details" })).not.toBeInTheDocument();
  });

  it("restores expanded details and GiroCode intent after an unchanged refetch", async () => {
    const qr = vi.spyOn(QRCode, "toDataURL").mockImplementation(() => Promise.resolve("data:image/png;base64,synthetic"));
    try {
      const material = (readUncertain: boolean, value = transfer) => <LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={value} readUncertain={readUncertain} />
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
        <SepaTransferMaterial transfer={transfer} />
      </LocaleProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Show GiroCode" }));
      const dialog = screen.getByRole("dialog");
      await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("QR generation failed"));
      expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();
    } finally {
      qr.mockRestore();
    }
  });

  it("does not expose malformed stored details or payment actions", () => {
    render(<LocaleProvider initialLocale="en">
      <SepaTransferMaterial transfer={{ ...transfer, iban: "DE58A00000000000000000" }} />
    </LocaleProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("saved payment details are invalid");
    expect(screen.getByRole("alert")).not.toHaveTextContent(/edit|clear/i);
    expect(screen.getByRole("alert")).toHaveTextContent("connected agent or API");
    expect(screen.queryByText("Synthetic Example")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /copy|GiroCode|PNG/i })).not.toBeInTheDocument();
  });

  it("does not render or export malformed transported values", () => {
    const malformed = { ...transfer, recipient: { toString: null, valueOf: null }, amountCents: { toString: null, valueOf: null } } as unknown as typeof transfer;
    render(<LocaleProvider initialLocale="en">
      <SepaTransferMaterial transfer={malformed} />
    </LocaleProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("saved payment details are invalid");
    expect(screen.queryByRole("button", { name: /copy|GiroCode|PNG/i })).not.toBeInTheDocument();
  });

  it("does not mistake a malformed falsy transported value for an absent transfer", () => {
    render(<LocaleProvider initialLocale="en">
      <SepaTransferMaterial transfer={false as unknown as typeof transfer} />
    </LocaleProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("saved payment details are invalid");
    expect(screen.queryByRole("button", { name: "Edit payment details" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show GiroCode" })).not.toBeInTheDocument();
  });

  it("copies a literal dash and announces which field was copied, but not an absent optional field", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      render(<LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={{ ...transfer, recipient: "—", remittance: "—" }} />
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
        <SepaTransferMaterial transfer={transfer} readUncertain={readUncertain} />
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

  it.each(["change", "clear"] as const)("retires a pending copy when material is replaced by %s", async change => {
    let finish!: () => void;
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: () => new Promise<void>((resolve) => { finish = resolve; }),
    } });
    try {
      const material = (value: typeof transfer | null) => <LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={value} />
      </LocaleProvider>;
      const { rerender } = render(material(transfer));
      fireEvent.click(screen.getByText("Show payment details"));
      fireEvent.click(screen.getByRole("button", { name: "Copy IBAN" }));
      rerender(material(change === "clear" ? null : { ...transfer, recipient: "Remote recipient" }));
      rerender(material(transfer));
      await act(async () => { finish(); });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("drops an export error when the payment is corrected", async () => {
    const qr = vi.spyOn(QRCode, "toCanvas").mockRejectedValue(new Error("Export failed"));
    try {
      const material = (amountCents: number) => <LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={{ ...transfer, amountCents }} />
      </LocaleProvider>;
      const { rerender } = render(material(100));
      fireEvent.click(screen.getByRole("button", { name: "Save PNG" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Export failed");
      rerender(material(200));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      qr.mockRestore();
    }
  });

  it("suppresses payment output while the canonical task read is uncertain", () => {
    const renderMaterial = (readUncertain: boolean) => <LocaleProvider initialLocale="en">
      <SepaTransferMaterial transfer={transfer} readUncertain={readUncertain} />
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

  it.each(["change", "clear", "retire", "failed read", "failed read and recovery"] as const)("does not download an export that finishes after %s", async action => {
    let finish!: BlobCallback;
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      measureText: () => ({ width: 10 }), fillRect: () => {}, drawImage: () => {}, fillText: () => {},
    } as unknown as CanvasRenderingContext2D);
    const qr = vi.spyOn(QRCode, "toCanvas").mockResolvedValue(undefined);
    const blob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => { finish = callback; });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      const renderMaterial = (readUncertain: boolean, value: typeof transfer | null = transfer) => <LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={value} readUncertain={readUncertain} />
      </LocaleProvider>;
      const { unmount, rerender } = render(renderMaterial(false));
      fireEvent.click(screen.getByRole("button", { name: "Save PNG" }));
      await waitFor(() => expect(blob).toHaveBeenCalledOnce());
      if (action === "change" || action === "clear") {
        rerender(renderMaterial(false, action === "clear" ? null : { ...transfer, amountCents: 500 }));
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

  it.each([false, true])("replaces the read-only output after a remote update (clear=%s)", clear => {
    const updated = clear ? null : { ...transfer, recipient: "Remote recipient", amountCents: 500 };
    const renderMaterial = (value: typeof transfer | null, readUncertain = false) => (
      <LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={value} readUncertain={readUncertain} />
      </LocaleProvider>
    );
    const { rerender } = render(renderMaterial(transfer));
    rerender(renderMaterial(transfer, true));
    expect(screen.queryByRole("button", { name: "Show GiroCode" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save PNG" })).not.toBeInTheDocument();
    expect(screen.queryByText("Synthetic Example")).not.toBeInTheDocument();
    rerender(renderMaterial(updated));
    expect(screen.queryByText("Synthetic Example")).not.toBeInTheDocument();
    if (clear) expect(screen.queryByRole("button", { name: "Show GiroCode" })).not.toBeInTheDocument();
    else {
      expect(screen.getAllByText("€5.00")).toHaveLength(2);
      expect(screen.getAllByText("Remote recipient")).toHaveLength(2);
    }
  });
});
