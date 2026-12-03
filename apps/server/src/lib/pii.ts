/**
 * Best-effort masking of common personal data before text is stored or sent to
 * a model. Pattern based (no ML), so it is fast and predictable; it is a
 * safety net, not a compliance guarantee.
 */

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Italian codice fiscale (also with letters in place of digits, "omocodia"), any case.
const CODICE_FISCALE = /\b[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-EHLMPR-T][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]\b/gi;
// IBAN: country code, check digits, 11-30 alphanumerics (spaces allowed in groups of 4).
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;
// Italian partita IVA: 11 digits, optionally after "IT" (check digit verified).
const PARTITA_IVA = /\b(?:IT ?)?\d{11}\b/gi;
// 13-19 digits, optionally separated by spaces or dashes: card number candidates (Luhn-checked).
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
// Phone numbers: optional +country, at least 8 digits with common separators.
const PHONE = /(?<![\w+])\+?\d[\d ()./-]{6,18}\d(?!\w)/g;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function ibanValid(raw: string): boolean {
  const s = raw.replace(/ /g, "");
  if (s.length < 15 || s.length > 34) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const digit of v) rem = (rem * 10 + Number(digit)) % 97;
  }
  return rem === 1;
}

/** Check digit of an Italian VAT number (the Luhn variant it uses). */
export function partitaIvaValid(digits: string): boolean {
  if (!/^\d{11}$/.test(digits) || /^0{11}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    let d = digits.charCodeAt(i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10 === digits.charCodeAt(10) - 48;
}

/** Dates, times and amounts that look like phone numbers. */
const NOT_A_PHONE = [
  /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/, // 2026-01-15
  /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/, // 15/01/2026
  /^\d{1,2}[.:]\d{2}\s*-\s*\d{1,2}[.:]\d{2}$/, // 08.30-12.30
  /^[1-9]\d{0,2}(?:\.\d{3}){2,}$/, // 12.345.678
];

export function redactPii(text: string): string {
  return text
    .replace(EMAIL, "[email]")
    .replace(CODICE_FISCALE, "[tax id]")
    .replace(IBAN, (m) => (ibanValid(m) ? "[iban]" : m))
    .replace(PARTITA_IVA, (m) => (partitaIvaValid(m.replace(/^IT ?/i, "")) ? "[vat]" : m))
    .replace(CARD, (m) => {
      const digits = m.replace(/\D/g, "");
      return digits.length >= 13 && luhn(digits) ? "[card]" : m;
    })
    .replace(PHONE, (m) => {
      const digits = m.replace(/\D/g, "");
      // Skip dates, times, amounts, versions and short numbers.
      if (digits.length < 8 || digits.length > 15) return m;
      const t = m.trim();
      if (NOT_A_PHONE.some((re) => re.test(t))) return m;
      return "[phone]";
    });
}

/**
 * The address of a page without its query string or fragment, which can carry ids or tokens
 * (`?pratica=123&token=…`). Null for anything that is not an http(s) URL.
 */
export function pageUrlOnly(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}
