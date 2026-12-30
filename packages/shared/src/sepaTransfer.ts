export interface SepaTransfer {
  recipient: string;
  iban: string;
  bic?: string;
  amountCents: number;
  remittance?: string;
}

export type SepaTransferField =
  | "recipient"
  | "iban"
  | "bic"
  | "amountCents"
  | "remittance";

export class SepaTransferValidationError extends Error {
  constructor(
    readonly field: SepaTransferField,
    message: string,
  ) {
    super(message);
    this.name = "SepaTransferValidationError";
  }
}

const ibanLengths: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22,
  BH: 22, BR: 29, BY: 28, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22,
  DK: 18, DO: 28, EE: 20, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22,
  GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22,
  IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28,
  LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24, ME: 22,
  MK: 19, MN: 20, MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24,
  PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31,
  SE: 24, SI: 19, SK: 24, SM: 27, SV: 28, TL: 23, TN: 24, TR: 26,
  UA: 29, VA: 22, XK: 20,
};

const eeaCountries = new Set([
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR",
  "GR", "HR", "HU", "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MT",
  "NL", "NO", "PL", "PT", "RO", "SE", "SI", "SK",
]);

function invalid(field: SepaTransferField, message: string): never {
  throw new SepaTransferValidationError(field, message);
}

function assertText(
  value: unknown,
  field: "recipient" | "iban" | "remittance",
  maxCharacters: number,
  required: boolean,
): asserts value is string {
  if (typeof value !== "string") {
    invalid(field, `${field} must be text.`);
  }
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    invalid(field, `${field} cannot contain line breaks or control characters.`);
  }
  if (required && value.trim().length === 0) {
    invalid(field, `${field} is required.`);
  }
  if (Array.from(value).length > maxCharacters) {
    invalid(field, `${field} must be at most ${maxCharacters} characters.`);
  }
}

function ibanChecksumIsValid(iban: string): boolean {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const character of rearranged) {
    const digits = character >= "A" && character <= "Z"
      ? String(character.charCodeAt(0) - 55)
      : character;
    for (const digit of digits) {
      remainder = (remainder * 10 + Number(digit)) % 97;
    }
  }
  return remainder === 1;
}

export function validateSepaTransfer(value: unknown): SepaTransfer {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalid("recipient", "SEPA transfer details must be an object.");
  }
  const input = value as Record<string, unknown>;
  const allowedFields = new Set([
    "recipient", "iban", "bic", "amountCents", "remittance",
  ]);
  if (Object.keys(input).some((key) => !allowedFields.has(key))) {
    invalid("recipient", "SEPA transfer details contain an unsupported field.");
  }

  assertText(input.recipient, "recipient", 70, true);
  assertText(input.iban, "iban", 34, true);
  const iban = input.iban.replace(/ /g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/u.test(iban)) {
    invalid("iban", "Enter an IBAN using letters, digits, and optional spaces.");
  }
  const expectedLength = ibanLengths[iban.slice(0, 2)];
  if (expectedLength === undefined || iban.length !== expectedLength) {
    invalid("iban", "The IBAN length does not match its country.");
  }
  if (!ibanChecksumIsValid(iban)) {
    invalid("iban", "The IBAN checksum is invalid; check the account details.");
  }

  if (!Number.isSafeInteger(input.amountCents) || (input.amountCents as number) < 1 ||
      (input.amountCents as number) > 99_999_999_999) {
    invalid("amountCents", "Enter an amount from EUR 0.01 to EUR 999,999,999.99 in whole cents.");
  }

  let bic: string | undefined;
  if (input.bic !== undefined && input.bic !== null && input.bic !== "") {
    if (typeof input.bic !== "string" || /[\u0000-\u001f\u007f-\u009f]/u.test(input.bic)) {
      invalid("bic", "Enter a valid BIC using 8 or 11 letters and digits.");
    }
    bic = input.bic.toUpperCase();
    if (!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/u.test(bic)) {
      invalid("bic", "A BIC must contain 8 or 11 valid letters and digits.");
    }
  } else if (!eeaCountries.has(iban.slice(0, 2))) {
    invalid("bic", "A BIC is required for transfers to this country.");
  }

  let remittance: string | undefined;
  if (input.remittance !== undefined) {
    assertText(input.remittance, "remittance", 140, false);
    remittance = input.remittance;
  }

  const normalized: SepaTransfer = {
    recipient: input.recipient,
    iban,
    amountCents: input.amountCents as number,
    ...(bic !== undefined ? { bic } : {}),
    ...(remittance !== undefined ? { remittance } : {}),
  };
  buildEpcTransferPayload(normalized);
  return normalized;
}

export function parseEuroAmountToCents(value: string): number {
  const match = /^(0|[1-9]\d{0,8})(?:[.,](\d{1,2}))?$/u.exec(value);
  if (!match) {
    invalid("amountCents", "Enter an amount with at most two decimal places.");
  }
  const cents = BigInt(match[1]!) * 100n +
    BigInt((match[2] ?? "").padEnd(2, "0") || "0");
  if (cents < 1n || cents > 99_999_999_999n) {
    invalid("amountCents", "Enter an amount from EUR 0.01 to EUR 999,999,999.99.");
  }
  return Number(cents);
}

export function buildEpcTransferPayload(transfer: SepaTransfer): string {
  const amount = `EUR${Math.floor(transfer.amountCents / 100)}.${String(
    transfer.amountCents % 100,
  ).padStart(2, "0")}`;
  const fields = [
    "BCD",
    "002",
    "1",
    "SCT",
    transfer.bic ?? "",
    transfer.recipient,
    transfer.iban,
    amount,
  ];
  if (transfer.remittance) fields.push("", "", transfer.remittance);
  const payload = fields.join("\n");
  if (new TextEncoder().encode(payload).length > 331) {
    invalid("remittance", "These payment details exceed the EPC limit of 331 UTF-8 bytes.");
  }
  return payload;
}
