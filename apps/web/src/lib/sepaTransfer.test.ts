import { describe, expect, it } from "vitest";
import {
  buildEpcTransferPayload,
  parseEuroAmountToCents,
  validateSepaTransfer,
  type SepaTransfer,
} from "@machbar/shared";

function ibanFor(countryCode: string, bankAndAccount: string): string {
  const rearranged = `${bankAndAccount}${countryCode}00`;
  const numeric = rearranged.replace(/[A-Z]/g, (letter) =>
    String(letter.charCodeAt(0) - 55),
  );
  const remainder = [...numeric].reduce(
    (value, digit) => (value * 10 + Number(digit)) % 97,
    0,
  );
  return `${countryCode}${String(98 - remainder).padStart(2, "0")}${bankAndAccount}`;
}

const transfer: SepaTransfer = {
  recipient: "Muster Empfänger",
  iban: ibanFor("DE", "000000000000000000"),
  amountCents: 12345,
  remittance: "Rechnung Ä-17",
};

describe("SEPA transfer validation and EPC payload", () => {
  it("normalizes IBAN and emits the canonical UTF-8 EPC fields with optional BIC", () => {
    const result = validateSepaTransfer({
      ...transfer,
      iban: ` ${transfer.iban.slice(0, 4)} ${transfer.iban.slice(4)} `,
      bic: "TESTDEXX",
    });

    expect(result).toEqual({ ...transfer, bic: "TESTDEXX" });
    expect(buildEpcTransferPayload(result)).toBe(
      [
        "BCD",
        "002",
        "1",
        "SCT",
        "TESTDEXX",
        "Muster Empfänger",
        transfer.iban,
        "EUR123.45",
        "",
        "",
        "Rechnung Ä-17",
      ].join("\n"),
    );
    expect(new TextEncoder().encode(buildEpcTransferPayload(result)).length)
      .toBeLessThanOrEqual(331);
  });

  it("omits unused trailing fields and separators when BIC and remittance are absent", () => {
    const result = validateSepaTransfer({
      recipient: transfer.recipient,
      iban: transfer.iban,
      amountCents: 1,
    });

    expect(buildEpcTransferPayload(result)).toBe(
      ["BCD", "002", "1", "SCT", "", transfer.recipient, transfer.iban, "EUR0.01"].join("\n"),
    );
  });

  it("supports UTF-8 remittance without a BIC while retaining both blank EPC fields", () => {
    const result = validateSepaTransfer({
      recipient: transfer.recipient,
      iban: transfer.iban,
      amountCents: 1,
      remittance: "Grüße 💶",
    });

    expect(buildEpcTransferPayload(result)).toBe(
      [
        "BCD",
        "002",
        "1",
        "SCT",
        "",
        transfer.recipient,
        transfer.iban,
        "EUR0.01",
        "",
        "",
        "Grüße 💶",
      ].join("\n"),
    );
  });

  it("accepts a grouped IBAN based on normalized length", () => {
    const iban = ibanFor("MT", `TEST00000${"A".repeat(18)}`);
    const grouped = iban.match(/.{1,4}/g)!.join(" ");
    expect(grouped.length).toBeGreaterThan(34);
    expect(validateSepaTransfer({ ...transfer, iban: grouped }).iban).toBe(iban);
  });

  it.each([
    ["out-of-scope AE", { iban: ibanFor("AE", "0".repeat(19)), bic: "ABCDAEAA" }],
    ["out-of-scope BR", { iban: ibanFor("BR", "0".repeat(25)), bic: "ABCDBRAA" }],
    ["checksum-valid wrong length", { iban: ibanFor("DE", "0".repeat(17)) }],
    ["checksum-valid German BBAN with a letter", { iban: "DE58A00000000000000000" }],
    ["checksum-valid check digits 00", { iban: "DE00000000000000000066" }],
    ["checksum-valid check digits 01", { iban: "DE01000000000000000048" }],
    ["checksum-valid check digits 99", { iban: "DE99000000000000000030" }],
    ["unassigned BIC country", { bic: "TESTZZXX" }],
    ["non-ASCII BIC expansion", { bic: "ABßDEXX" }],
    ["non-ASCII IBAN expansion", { iban: `de${transfer.iban.slice(2, -1)}ß` }],
    ["Unicode line separator", { remittance: "a\u2028b" }],
    ["Unicode paragraph separator", { recipient: "a\u2029b" }],
    ["lone high surrogate", { remittance: "a\ud800b" }],
    ["lone low surrogate", { recipient: "a\udc00b" }],
  ])("rejects %s", (_case, patch) => {
    expect(() => validateSepaTransfer({ ...transfer, ...patch })).toThrow();
  });

  it("enforces the actual UTF-8 byte limit without replacing code points", () => {
    const input = { ...transfer, recipient: "R".repeat(70), remittance: "ü".repeat(70) + "x".repeat(70) };
    const payload = buildEpcTransferPayload(validateSepaTransfer(input));
    expect(new TextEncoder().encode(payload).length).toBe(331);
    expect(payload).toContain(input.remittance);
    expect(() => validateSepaTransfer({ ...input, remittance: "ü".repeat(71) + "x".repeat(69) })).toThrow();
  });

  it.each([
    ["invalid checksum", { ...transfer, iban: "DE36000000000000000001" }],
    ["wrong country length", { ...transfer, iban: "DE89" + "3".repeat(16) }],
    ["invalid amount", { ...transfer, amountCents: 0 }],
    ["fractional cents", { ...transfer, amountCents: 1.5 }],
    ["amount over EPC maximum", { ...transfer, amountCents: 100_000_000_000 }],
    ["recipient over 70 characters", { ...transfer, recipient: "R".repeat(71) }],
    ["remittance over 140 characters", { ...transfer, remittance: "R".repeat(141) }],
    ["line separator", { ...transfer, remittance: "first\nsecond" }],
    ["control character", { ...transfer, recipient: "Test\u0000Person" }],
    ["payload over 331 UTF-8 bytes", { ...transfer, remittance: "ü".repeat(140) }],
    ["invalid BIC length", { ...transfer, bic: "TESTDEXXX" }],
    ["missing BIC outside the EEA", {
      recipient: transfer.recipient,
      iban: ibanFor("CH", "00000000000000000"),
      amountCents: transfer.amountCents,
    }],
  ])("rejects %s without changing payment data", (_case, input) => {
    expect(() => validateSepaTransfer(input)).toThrow();
  });

  it("rejects a BIC when it is malformed instead of silently omitting it", () => {
    expect(() => validateSepaTransfer({ ...transfer, bic: "BAD!" })).toThrow();
  });

  it("parses EUR decimal input into exact integer cents", () => {
    expect(parseEuroAmountToCents("0,01")).toBe(1);
    expect(parseEuroAmountToCents("123.4")).toBe(12340);
    expect(parseEuroAmountToCents("999999999.99")).toBe(99_999_999_999);
    expect(() => parseEuroAmountToCents("1.001")).toThrow();
    expect(() => parseEuroAmountToCents("1000000000")).toThrow();
  });
});
