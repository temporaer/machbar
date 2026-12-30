import { fireEvent, render, screen } from "@testing-library/react";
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
