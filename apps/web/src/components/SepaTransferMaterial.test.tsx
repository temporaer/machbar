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
  it.each(["edit", "retire"] as const)("does not download an export that finishes after %s", async action => {
    let finish!: BlobCallback;
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      measureText: () => ({ width: 10 }), fillRect: () => {}, drawImage: () => {}, fillText: () => {},
    } as unknown as CanvasRenderingContext2D);
    const qr = vi.spyOn(QRCode, "toCanvas").mockResolvedValue(undefined);
    const blob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => { finish = callback; });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      const { unmount } = render(<LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={transfer} revision={1} onSave={vi.fn()} />
      </LocaleProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Save PNG" }));
      await waitFor(() => expect(blob).toHaveBeenCalledOnce());
      if (action === "edit") {
        fireEvent.click(screen.getByRole("button", { name: /edit/i }));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      } else {
        unmount();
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

  it.each([false, true])("hides old payment until the committed revision is read (clear=%s)", async clear => {
    const saved = clear ? null : { ...transfer, amountCents: 500 };
    const onSave = vi.fn().mockResolvedValue({ id: 1, revision: 2, sepaTransfer: saved });
    const renderMaterial = (revision: number, value: typeof transfer | null) => (
      <LocaleProvider initialLocale="en">
        <SepaTransferMaterial transfer={value} revision={revision} onSave={onSave} />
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
});
