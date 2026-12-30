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

export type SepaTransferValidationReason =
  | "invalid_details" | "text_type" | "text_controls" | "text_required"
  | "text_length" | "iban_format" | "iban_country" | "iban_structure"
  | "iban_checksum" | "bic_format" | "bic_required" | "amount"
  | "payload_bytes";

export class SepaTransferValidationError extends Error {
  constructor(
    readonly field: SepaTransferField,
    message: string,
    readonly reason: SepaTransferValidationReason,
  ) {
    super(message);
    this.name = "SepaTransferValidationError";
  }
}

// EPC409-09 v8.0 scheme-country and territory IBAN prefixes.
const ibanLengths: Record<string, number> = {
  AD: 24, AL: 28, AT: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24,
  DE: 22, DK: 18, EE: 20, ES: 24, FI: 18, FR: 27, GB: 22, GI: 23,
  GR: 27, HR: 21, HU: 28, IE: 22, IS: 26, IT: 27, LI: 21, LT: 20,
  LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MT: 31, NL: 18,
  NO: 15, PL: 28, PT: 25, RO: 24, RS: 22, SE: 24, SI: 19, SK: 24,
  SM: 27, VA: 22,
};

// SWIFT ISO 13616 IBAN Registry, Release 103 (September 2026), BBAN structures.
// https://www.swift.com/swift-resource/9606/download
const bbanPatterns: Record<string, RegExp> = {
  AD: /^[0-9]{8}[A-Z0-9]{12}$/, AL: /^[0-9]{8}[A-Z0-9]{16}$/,
  AT: /^[0-9]{16}$/, BE: /^[0-9]{12}$/,
  BG: /^[A-Z]{4}[0-9]{6}[A-Z0-9]{8}$/, CH: /^[0-9]{5}[A-Z0-9]{12}$/,
  CY: /^[0-9]{8}[A-Z0-9]{16}$/, CZ: /^[0-9]{20}$/,
  DE: /^[0-9]{18}$/, DK: /^[0-9]{14}$/, EE: /^[0-9]{16}$/,
  ES: /^[0-9]{20}$/, FI: /^[0-9]{14}$/,
  FR: /^[0-9]{10}[A-Z0-9]{11}[0-9]{2}$/,
  GB: /^[A-Z]{4}[0-9]{14}$/, GI: /^[A-Z]{4}[A-Z0-9]{15}$/,
  GR: /^[0-9]{7}[A-Z0-9]{16}$/, HR: /^[0-9]{17}$/,
  HU: /^[0-9]{24}$/, IE: /^[A-Z]{4}[0-9]{14}$/, IS: /^[0-9]{22}$/,
  IT: /^[A-Z][0-9]{10}[A-Z0-9]{12}$/, LI: /^[0-9]{5}[A-Z0-9]{12}$/,
  LT: /^[0-9]{16}$/, LU: /^[0-9]{3}[A-Z0-9]{13}$/,
  LV: /^[A-Z]{4}[A-Z0-9]{13}$/, MC: /^[0-9]{10}[A-Z0-9]{11}[0-9]{2}$/,
  MD: /^[A-Z0-9]{20}$/, ME: /^[0-9]{18}$/,
  MK: /^[0-9]{3}[A-Z0-9]{10}[0-9]{2}$/,
  MT: /^[A-Z]{4}[0-9]{5}[A-Z0-9]{18}$/, NL: /^[A-Z]{4}[0-9]{10}$/,
  NO: /^[0-9]{11}$/, PL: /^[0-9]{24}$/, PT: /^[0-9]{21}$/,
  RO: /^[A-Z]{4}[A-Z0-9]{16}$/, RS: /^[0-9]{18}$/,
  SE: /^[0-9]{20}$/, SI: /^[0-9]{15}$/, SK: /^[0-9]{20}$/,
  SM: /^[A-Z][0-9]{10}[A-Z0-9]{12}$/, VA: /^[0-9]{18}$/,
};

// ISO 3166-1 alpha-2 assigned codes, iso-codes 4.16.0 offline data.
// This validates country syntax only; it does not verify a BIC directory entry.
const bicCountries = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(" "));

const eeaCountries = new Set([
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR",
  "GR", "HR", "HU", "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MT",
  "NL", "NO", "PL", "PT", "RO", "SE", "SI", "SK",
]);

function invalid(field: SepaTransferField, reason: SepaTransferValidationReason, message: string): never {
  throw new SepaTransferValidationError(field, message, reason);
}

function assertText(
  value: unknown,
  field: "recipient" | "iban" | "remittance",
  maxCharacters: number,
  required: boolean,
): asserts value is string {
  if (typeof value !== "string") {
    invalid(field, "text_type", `${field} must be text.`);
  }
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(value)) {
    invalid(field, "text_controls", `${field} cannot contain line breaks or control characters.`);
  }
  if (required && value.trim().length === 0) {
    invalid(field, "text_required", `${field} is required.`);
  }
  if (Array.from(value).length > maxCharacters) {
    invalid(field, "text_length", `${field} must be at most ${maxCharacters} characters.`);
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
    invalid("recipient", "invalid_details", "SEPA transfer details must be an object.");
  }
  const input = value as Record<string, unknown>;
  const allowedFields = new Set([
    "recipient", "iban", "bic", "amountCents", "remittance",
  ]);
  if (Object.keys(input).some((key) => !allowedFields.has(key))) {
    invalid("recipient", "invalid_details", "SEPA transfer details contain an unsupported field.");
  }

  assertText(input.recipient, "recipient", 70, true);
  assertText(input.iban, "iban", Number.MAX_SAFE_INTEGER, true);
  if (!/^[A-Za-z0-9 ]+$/u.test(input.iban)) {
    invalid("iban", "iban_format", "Enter an IBAN using ASCII letters, digits, and optional spaces.");
  }
  const iban = input.iban.replace(/ /g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/u.test(iban)) {
    invalid("iban", "iban_format", "Enter an IBAN using letters, digits, and optional spaces.");
  }
  const expectedLength = ibanLengths[iban.slice(0, 2)];
  if (expectedLength === undefined) {
    invalid("iban", "iban_country", "The IBAN country is not supported for SEPA transfers.");
  }
  if (iban.length !== expectedLength || !bbanPatterns[iban.slice(0, 2)]?.test(iban.slice(4))) {
    invalid("iban", "iban_structure", "The IBAN does not match its country's account structure.");
  }
  const checkDigits = Number(iban.slice(2, 4));
  if (checkDigits < 2 || checkDigits > 98 || !ibanChecksumIsValid(iban)) {
    invalid("iban", "iban_checksum", "The IBAN checksum is invalid; check the account details.");
  }

  if (!Number.isSafeInteger(input.amountCents) || (input.amountCents as number) < 1 ||
      (input.amountCents as number) > 99_999_999_999) {
    invalid("amountCents", "amount", "Enter an amount from EUR 0.01 to EUR 999,999,999.99 in whole cents.");
  }

  let bic: string | undefined;
  if (input.bic !== undefined && input.bic !== null && input.bic !== "") {
    if (typeof input.bic !== "string" || !/^[A-Za-z0-9]+$/u.test(input.bic)) {
      invalid("bic", "bic_format", "Enter a valid BIC using 8 or 11 letters and digits.");
    }
    bic = input.bic.toUpperCase();
    if (!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/u.test(bic) ||
        !bicCountries.has(bic.slice(4, 6))) {
      invalid("bic", "bic_format", "A BIC must contain 8 or 11 valid letters and digits and an assigned country code.");
    }
  } else if (!eeaCountries.has(iban.slice(0, 2))) {
    invalid("bic", "bic_required", "A BIC is required for transfers to this country.");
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
    invalid("amountCents", "amount", "Enter an amount with at most two decimal places.");
  }
  const cents = BigInt(match[1]!) * 100n +
    BigInt((match[2] ?? "").padEnd(2, "0") || "0");
  if (cents < 1n || cents > 99_999_999_999n) {
    invalid("amountCents", "amount", "Enter an amount from EUR 0.01 to EUR 999,999,999.99.");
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
    invalid("remittance", "payload_bytes", "These payment details exceed the EPC limit of 331 UTF-8 bytes.");
  }
  return payload;
}
