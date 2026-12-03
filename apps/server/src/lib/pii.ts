/**
 * Best-effort masking of common personal data before text is stored or sent to
 * a model. Pattern based (no ML), so it is fast and predictable; it is a
 * safety net, not a compliance guarantee. Every pattern has a bounded length,
 * so the time grows linearly with the text.
 */

/** What redactPii puts in place of each kind of personal data. */
export const PII_PLACEHOLDERS = { email: "[email]", taxId: "[tax id]", iban: "[iban]", vat: "[vat]", card: "[card]", phone: "[phone]" } as const;
type PiiKind = keyof typeof PII_PLACEHOLDERS;
const P = PII_PLACEHOLDERS;

const PLACEHOLDER_LIST: readonly string[] = Object.values(PII_PLACEHOLDERS);

/** The text holds a placeholder exactly as redactPii writes it (left by an earlier masking, say). */
export const hasPiiPlaceholder = (text: string): boolean => PLACEHOLDER_LIST.some((p) => text.includes(p));

// ---------------------------------------------------------------------------------------------
// Placeholders in tool arguments. The check runs only while the model was given placeholders;
// then a word like these in square brackets is no real value for a tool, so recall comes first.

/** Other names a model may give a placeholder when it copies or translates it, short ones too. */
const PLACEHOLDER_WORDS: Record<PiiKind, readonly string[]> = {
  email: ["e-mail", "mail", "pec", "email address", "e-mail address", "indirizzo email", "indirizzo e-mail", "indirizzo di posta", "indirizzo di posta elettronica", "posta elettronica"],
  taxId: ["cf", "tax code", "tax number", "tax id number", "fiscal code", "codice fiscale", "it fiscal code"],
  iban: ["conto", "conto corrente", "bank account", "iban number", "iban code", "codice iban"],
  vat: ["piva", "vat number", "vat id", "partita iva", "it vat code"],
  card: ["carta", "card number", "credit card", "credit card number", "carta di credito", "numero di carta", "numero carta", "numero della carta"],
  phone: ["tel", "cell", "cellulare", "mobile", "telephone", "phone number", "telephone number", "mobile number", "telefono", "telefono cellulare", "numero di telefono", "numero di cellulare"],
};
/** Words that say a detail was hidden: alone ("[redacted]", "[PII]") or with a name ("[email hidden]", "[REDACTED: email]"). */
const HIDDEN_WORDS = [
  ...["redacted", "hidden", "masked", "removed", "omitted", "anonymized", "anonymised", "for privacy"],
  ...["oscurato", "oscurata", "nascosto", "nascosta", "omesso", "omessa", "rimosso", "rimossa", "anonimizzato", "anonimizzata", "per privacy"],
];
const HIDDEN_ALONE = [...HIDDEN_WORDS, "pii", "dato oscurato", "dati oscurati", "dato nascosto", "dato personale", "dati personali", "personal data"];
/** Whose detail it is, before or after a name ("[your email]", "[la sua email]", "[telefono del cittadino]"). */
const OWNER_BEFORE = [
  ...["your", "user", "users", "visitor", "visitors", "customer", "customers", "citizen", "citizens"],
  ...["tuo", "tua", "il tuo", "la tua", "suo", "sua", "il suo", "la sua", "vostro", "vostra", "il vostro", "la vostra"],
];
const OWNER_AFTER = ["dell utente", "del visitatore", "del cliente", "del cittadino", "del richiedente", "dell interessato", "of the user", "of the visitor", "of the customer", "of the citizen"];

/** Case, accents, spaces, dashes, underscores, dots, ":", "()" and invisible characters do not matter: "[E-Mail]", "[tax_id]", "[email (hidden)]". */
const foldWord = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[\s._+*'"`\\:()\u2010-\u2015\u2212\u2018\u2019\u200B-\u200D\u2060\uFEFF\u00AD-]+/g, "");
const PLACEHOLDER_BY_WORD = new Map<string, string>();
for (const k of Object.keys(P) as PiiKind[]) {
  for (const word of [P[k].slice(1, -1), ...PLACEHOLDER_WORDS[k]]) PLACEHOLDER_BY_WORD.set(foldWord(word), P[k]);
}
for (const h of HIDDEN_ALONE) PLACEHOLDER_BY_WORD.set(foldWord(h), "[redacted]");
const byLength = (xs: string[]) => xs.map(foldWord).sort((a, b) => b.length - a.length);
const AFFIX_BEFORE = byLength([...HIDDEN_WORDS, ...OWNER_BEFORE]);
const AFFIX_AFTER = byLength([...HIDDEN_WORDS, ...OWNER_AFTER]);

/**
 * The placeholder a bracketed label names: a name, maybe with a hidden word, an owner or a number around it
 * ("[EMAIL_1]"). Of "a/b" or "a o b" ("[telefono/cellulare]", "[email or phone]") the first one named counts.
 */
function placeholderNamed(label: string): string | null {
  for (const one of label.replace(/(^|[\s(:/])l['’]/gi, "$1").split(/\/|\s(?:o|or|oppure|e|and)\s/i)) {
    const hit = oneNamed(one);
    if (hit) return hit;
  }
  return null;
}
function oneNamed(label: string): string | null {
  let w = foldWord(label);
  for (let i = 0; i < 6 && w; i++) {
    const hit = PLACEHOLDER_BY_WORD.get(w);
    if (hit) return hit;
    let next = w.replace(/\d+$/, "");
    if (next === w) {
      const a = AFFIX_AFTER.find((x) => w.length > x.length && w.endsWith(x));
      if (a) next = w.slice(0, -a.length);
    }
    if (next === w) {
      const b = AFFIX_BEFORE.find((x) => w.length > x.length && w.startsWith(x));
      if (b) next = w.slice(b.length);
    }
    if (next === w) return null;
    w = next;
  }
  return null;
}

const BRACKETED = /\[([^[\]]{1,60})\]/g;
/** Where a link goes: a URL, "<", "/", "#" or "www.". */
const URL_START = "(?:<|[a-z][a-z0-9+.-]*:|[#/]|www\\.)";
/** Markdown link definitions ("[1]: https://…" at the start of a line, a URL after it): their ids. */
const LINK_DEFINITION = new RegExp(`^[ \\t]{0,3}\\[([^[\\]\\n]{1,60})\\]:[ \\t]*${URL_START}`, "gim");
const DEFINITION_TARGET = new RegExp(`^:[ \\t]*${URL_START}`, "i");
const LINK_TARGET = /^\((?:[a-z][a-z0-9+.-]*:|[#/<])/i;
const LINK_REFERENCE = /^\[([^[\]\n]{0,60})\]/;
const decodePercent = (s: string) => s.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
const brackets = (s: string) =>
  s
    .replace(/&(?:#0*91;?|#x0*5b;?|lsqb;|lbrack;)|\\(?:u005b|x5b)|[⟦【〔〖〘]/gi, "[")
    .replace(/&(?:#0*93;?|#x0*5d;?|rsqb;|rbrack;)|\\(?:u005d|x5d)|[⟧】〕〗〙]/gi, "]");

/**
 * A bracketed word is Markdown, not a placeholder, only as link text: "[email](mailto:…)" (a URL,
 * "#" or "/" follows), "[email][1]" (an id defined in the text or a number follows), that id itself,
 * or a link definition "[email]: https://…" at the start of a line. "tel [phone]: …", "[email]: x"
 * or "[email](given in chat)" count.
 */
function markdownLink(s: string, at: number, end: number, defined: Set<string>): boolean {
  const next = s[end];
  const id = (x: string) => x.trim().toLowerCase();
  if (s[at - 1] === "]" && defined.has(id(s.slice(at + 1, end - 1)))) return true;
  if (next === "(") return LINK_TARGET.test(s.slice(end, end + 40));
  if (next === "[") {
    const ref = LINK_REFERENCE.exec(s.slice(end, end + 64))?.[1];
    return ref !== undefined && (/^\d{1,4}$/.test(id(ref)) || defined.has(id(ref) || id(s.slice(at + 1, end - 1))));
  }
  if (next === ":") {
    const before = s.slice(Math.max(0, at - 4), at);
    const lineStart = /\n[ \t]{0,3}$/.test(before) || (at <= 3 && /^[ \t]*$/.test(before));
    return lineStart && DEFINITION_TARGET.test(s.slice(end, end + 20));
  }
  return false;
}

function placeholderInText(text: string): string | null {
  // URL-encoded (also more than once), HTML entities, escapes and other square brackets count too.
  let s = text;
  for (let i = 0; i < 3; i++) {
    const next = decodePercent(s);
    if (next === s) break;
    s = next;
  }
  s = brackets(s).normalize("NFKC");
  let defined: Set<string> | null = null;
  for (const m of s.matchAll(BRACKETED)) {
    const hit = placeholderNamed(m[1]!);
    if (!hit) continue;
    defined ??= new Set([...s.matchAll(LINK_DEFINITION)].map((d) => d[1]!.trim().toLowerCase()));
    if (!markdownLink(s, m.index, m.index + m[0].length, defined)) return hit;
  }
  return null;
}

/**
 * The first placeholder left by redactPii (or another way of writing one) in a text or in the
 * keys and strings of a JSON value, as redactPii writes it; null if none. The value it hid is not known.
 */
export function piiPlaceholderIn(value: unknown): string | null {
  // A stack, not recursion: arguments can be nested deeper than the call stack allows.
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") {
      const hit = placeholderInText(v);
      if (hit) return hit;
    } else if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
    } else if (v && typeof v === "object") {
      const entries = Object.entries(v);
      for (let i = entries.length - 1; i >= 0; i--) stack.push(entries[i]![1], entries[i]![0]);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Masking.

/**
 * Words around numbers, lower case and without accents (it, en, de, fr, es). The nearest one before a
 * number decides: "pratica 12345678" is kept, "pratica, tel. 12345678" is masked.
 * - phone: a number after one is a phone number, also glued to it ("Cel3331234567").
 * - reference: a bare number right after one (case, protocol, order, invoice…) is kept, unless it has
 *   the shape of a phone number (PHONE_SHAPES); after a plain "numero" or "n." an international one
 *   ("00" and 9-14 digits) too.
 * - technical: the same for serial, part, lot, asset, model and version numbers, also when written in
 *   groups or with dots ("S/N 1234-5678-9012", "versione 10.0.26300.1234"). A card number is masked
 *   also right after one.
 * - one: a reference word that names one number: only the first number after it is a reference
 *   ("matricola 12345678 87654321": the second one is a number of its own).
 * - glued: short words a phone number is often glued to ("al3331234567").
 * - label: names glued to the detail they name ("cfRSSMRA80A01H501U", "IBANIT60…").
 */
const NUMBER_WORDS = {
  phone: [
    ...["tel", "telefono", "telefoni", "telefonare", "telefonico", "telephone", "telefon", "telefonnummer", "cel", "cell", "cellulare", "cellphone", "mobile", "mobil", "movil"],
    ...["handy", "portable", "phone", "whatsapp", "fax", "sms", "chiamami", "chiamatemi", "chiamare", "recapito", "recapiti", "contatto", "contatti", "contact", "kontakt"],
    ...["mio numero", "al numero", "al n.", "al nr.", "my number"],
  ],
  reference: [
    ...["n", "n.", "n°", "nº", "nr", "nr.", "num", "num.", "numero", "numeri", "prot", "prot.", "protocollo", "protocolli", "pratica", "pratiche", "verbale", "verbali"],
    ...["ordine", "ordini", "fattura", "fatture", "ricevuta", "ricevute", "codice", "codici", "cod", "cod.", "cig", "cup", "pdr", "pod", "iuv", "matricole"],
    ...["determina", "determine", "delibera", "delibere", "atto", "atti", "ticket", "tickets", "id", "order", "orders", "invoice", "invoices", "reference", "ref", "ref."],
    ...["case", "cases", "aktenzeichen", "bestellnummer", "rechnung", "dossier", "commande", "facture", "expediente", "pedido", "factura"],
  ],
  technical: [
    ...["seriale", "serie", "serial", "sn", "seriennummer", "pn", "part number", "articolo", "sku", "lotto", "lot", "lote", "batch", "asset", "cespite"],
    ...["inventario", "inventory", "inventar", "inventaire", "firmware", "fw", "build", "versione", "version", "release", "revisione", "revision", "rev", "rev."],
    ...["modello", "model", "modell", "modele", "modelo", "incident", "incidente", "issue"],
  ],
  one: ["matricola"],
  glued: ["al", "allo", "alla", "n", "nr", "num", "wa"],
  label: { taxId: ["cf", "c.f.", "codfisc", "codicefiscale"], iban: ["iban"], vat: ["piva", "p.iva", "vat", "partitaiva"] },
};
/** "number": a plain "numero" or "n.", a reference word that also comes before international phone numbers. */
type Context = "phone" | "reference" | "number" | "technical" | "one" | null;
const WORD_CONTEXT = new Map<string, Context>();
for (const k of ["technical", "reference", "one", "phone"] as const) for (const w of NUMBER_WORDS[k]) WORD_CONTEXT.set(w, k);
for (const w of ["n", "n.", "n°", "nº", "nr", "nr.", "num", "num.", "numero", "numeri"]) WORD_CONTEXT.set(w, "number");
/** Shapes of phone numbers (Italian mobile and landline numbers, maybe after 39 or 0039): phone numbers also after a reference word. */
const PHONE_SHAPES = [/^(?:0039|39)?3\d{8,9}$/, /^(?:0039|39)?0[1-9]\d{5,9}$/];

/**
 * A copy of the text of the same length in which look-alike characters are plain ASCII: full-width
 * letters and digits, no-break and thin spaces, Unicode dashes (invisible characters become spaces).
 * The patterns run on it; what they find is replaced in the original, which otherwise stays as it was.
 */
const LOOK_ALIKE = /[！-～  -‍  ⁠　﻿­‐-―−﹣]/g;
function plainView(text: string): string {
  return text.replace(LOOK_ALIKE, (c) => {
    const n = c.charCodeAt(0);
    if (n >= 0xff01) return String.fromCharCode(n - 0xfee0);
    return (n >= 0x2010 && n <= 0x2015) || n === 0x2212 || n === 0xfe63 ? "-" : " ";
  });
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Starts after anything but a letter or digit ("_", "-", "." and "/" separate too), or right after one of `labels`. */
const start = (labels: readonly string[], not = "A-Za-z0-9") => `(?:(?<![${not}])|(?<=(?<![A-Za-z])(?:${labels.map(esc).join("|")})))`;
const END = "(?![A-Za-z0-9])";

// E-mail: local part, "@" (a line break may sit next to it), domain; letters of any alphabet. The local part
// is matched up to 64 characters (so each start is cheap) and then extended back to where it begins.
const LOCAL = "[\\p{L}\\p{N}._%+-]";
const LOCAL_CHAR = new RegExp(LOCAL, "u");
const NEWLINE = "(?:[ \\t]{0,2}\\r?\\n[ \\t]{0,2})?";
const EMAIL = new RegExp(`${LOCAL}{1,64}${NEWLINE}@${NEWLINE}([\\p{L}\\p{N}.-]{1,253}\\.\\p{L}{2,63}|\\[\\d{1,3}(?:\\.\\d{1,3}){3}\\])`, "gu");
/** Image names like "logo@2x.png" look like e-mails. */
const IMAGE_SCALE = /^\d+(?:\.\d+)?x\.(?:png|jpe?g|gif|svg|webp|avif|bmp|ico|tiff?)$/i;
// Italian codice fiscale (also with letters in place of digits, "omocodia"), any case.
const CF_DIGIT = "[0-9LMNPQRSTUV]";
const CODICE_FISCALE = new RegExp(`${start(NUMBER_WORDS.label.taxId)}[A-Z]{6}${CF_DIGIT}{2}[A-EHLMPR-T]${CF_DIGIT}{2}[A-Z]${CF_DIGIT}{3}[A-Z]${END}`, "gi");
// The same with spaces or marks between its characters ("RSS MRA 80A01 H501U", "R|S|S|…"): then its digits are digits.
const GAP = "(?:[ \\t|._/\\\\-]{1,3}|[ \\t]{0,2}\\r?\\n[ \\t]{0,2})?";
const CF_SPACED_PARTS = ["[A-Z]", "[A-Z]", "[A-Z]", "[A-Z]", "[A-Z]", "[A-Z]", "\\d", "\\d", "[A-EHLMPR-T]", "\\d", "\\d", "[A-Z]", "\\d", "\\d", "\\d", "[A-Z]"];
const CF_SPACED = new RegExp(`${start(NUMBER_WORDS.label.taxId)}${CF_SPACED_PARTS.join(GAP)}${END}`, "gi");
// IBAN: country code, check digits, 11-30 letters or digits in groups of any size (spaces, dashes, a line break);
// also glued to a word when its start has no spaces ("contoIT60…"): its checks are strict.
const IBAN = new RegExp(`(?:${start(NUMBER_WORDS.label.iban)}|(?<=[A-Za-z])(?=[A-Z]{2}\\d{2}))[A-Z] ?[A-Z] ?\\d ?\\d(?:(?:[ -]{1,2}|[ \\t]?\\r?\\n)?[A-Z0-9]){11,30}${END}`, "gi");
/** IBAN length per country (ISO 13616 registry). */
const IBAN_LENGTH = new Map(
  (
    "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 " +
    "FR27 GB22 GE22 GI23 GL18 GR27 GT28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 " +
    "ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 " +
    "ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30"
  )
    .split(" ")
    .map((x) => [x.slice(0, 2), Number(x.slice(2))] as const),
);
// Italian partita IVA: 11 digits, optionally after "IT" (check digit verified).
const PARTITA_IVA = new RegExp(`${start(NUMBER_WORDS.label.vat)}(?:IT[ -]?)?\\d{11}${END}`, "gi");
// Digits in groups (spaces, dots or dashes between them, or one line break): where card numbers are looked for.
const DIGIT_GROUPS = /(?<![A-Za-z0-9])\d+(?:(?:[ .-]{1,2}|[ \t]?\r?\n[ \t]?)\d+)*(?![A-Za-z0-9])/g;
/** How card numbers are written in groups: 4-4-4-4(-3), 4-6-5 and 4-6-4 (or one group of 15-19 digits). */
const CARD_GROUPINGS = [
  [4, 4, 4, 4, 3],
  [4, 4, 4, 4],
  [4, 6, 5],
  [4, 6, 4],
];
// Phone number candidates: digits and separators, maybe in brackets or after "+" (also right after a letter or digit),
// or glued to a short word ("al3331234567").
const PHONE = new RegExp(`(?:${start(NUMBER_WORDS.phone, "A-Za-z0-9+")}|(?<=[A-Za-z0-9])(?=\\(?\\+)|(?<=(?<![A-Za-z0-9])(?:${NUMBER_WORDS.glued.join("|")})))\\(?\\+?\\d[\\d ()./\\t\\r\\n-]{6,}\\d${END}`, "gi");

/** Check digit sums of the Luhn check for every prefix of `d`: sums[p][i] doubles the digits at positions of parity p. */
function luhnSums(d: string): [Int32Array, Int32Array] {
  const sums: [Int32Array, Int32Array] = [new Int32Array(d.length + 1), new Int32Array(d.length + 1)];
  for (let i = 0; i < d.length; i++) {
    const x = d.charCodeAt(i) - 48;
    const twice = x * 2 > 9 ? x * 2 - 9 : x * 2;
    sums[0][i + 1] = sums[0][i]! + (i % 2 === 0 ? twice : x);
    sums[1][i + 1] = sums[1][i]! + (i % 2 === 1 ? twice : x);
  }
  return sums;
}
/** The Luhn check of d[a, b), with the sums of luhnSums(d): the second digit from the right is doubled. */
const luhnValid = (sums: [Int32Array, Int32Array], a: number, b: number) => {
  const s = sums[b % 2 as 0 | 1];
  return (s[b]! - s[a]!) % 10 === 0;
};

/** `rem` (mod 97) followed by the IBAN digits of `ch` (a letter counts as two digits, A = 10). */
function mod97(rem: number, ch: string): number {
  const v = ch >= "0" && ch <= "9" ? ch : String(ch.charCodeAt(0) - 55);
  for (let i = 0; i < v.length; i++) rem = (rem * 10 + v.charCodeAt(i) - 48) % 97;
  return rem;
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

/** EAN-13 (also ISBN-13) check digit. */
function eanValid(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += (d.charCodeAt(i) - 48) * (i % 2 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === d.charCodeAt(12) - 48;
}
/** ISBN-10 check digit (digits only). */
function isbn10Valid(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += (10 - i) * (d.charCodeAt(i) - 48);
  return sum % 11 === 0;
}

/**
 * Years, dates, times, amounts, IP addresses, version numbers and references with a year, one or more joined by "-", "/"
 * or spaces ("2025-2026", "01/01/2024-31/12/2024", "08.30-12.30", "1.000.000-2.000.000", "192.168.1.10"):
 * not phone numbers. Each one must end at a separator or at the end.
 */
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const AMOUNTS = /[1-9]\d{0,2}(?:\.\d{3}){2,}(?=$|[\s/-])/y; // 12.345.678
/** Version numbers: four or more parts, the second of one digit ("10.0.26300.1234"), unless written like a phone number. */
const VERSION = /\d{1,4}\.\d(?:\.\d+){2,}(?=$|[\s/-])/y;
/** A reference with a year ("12345/2024"), unless the number is written like a phone number ("3331234567/2024"). */
const YEAR_REF = /\d+\/(?:19|20)\d{2}(?=$|[\s/-])/y;
const NUMBER_PARTS = [
  new RegExp(`${OCTET}(?:\\.${OCTET}){3}(?:\\/\\d{1,2})?(?=$|[\\s/-])`, "y"), // 192.168.1.10, 10.0.0.0/24
  /\d{1,2}[./-]\d{1,2}[./-](?:19|20)?\d{2}(?=$|[\s/-])/y, // 15/01/2026
  /\d{1,2} \d{1,2} (?:19|20)\d{2}(?=$|[\s/-])/y, // 05 11 2024
  /(?:19|20)\d{2}[./-]\d{1,2}[./-]\d{1,2}(?=$|[\s/-])/y, // 2026-01-15
  YEAR_REF,
  /(?:19|20)\d{2}\/\d+(?=$|[\s/-])/y, // 2024/0012345
  AMOUNTS,
  /(?:[01]?\d|2[0-4])[.:][0-5]\d(?=$|[\s/-])/y, // 08.30
  /(?:19|20)\d{2}(?=$|[\s/-])/y, // 2025
  VERSION,
];
/** "12.500": an amount only with "€" or "euro" right next to it (`money`), or joined to another amount ("1.000-2.000"). */
const AMOUNT = /[1-9]\d{0,2}\.\d{3}(?=$|[\s/-])/y;
const PART_JOIN = /\s*[-/]\s*|\s+/y;
function notPhoneParts(c: string, money: (from: number, to: number) => boolean): boolean {
  let i = 0;
  let parts = 0;
  let amounts = 0;
  let lone = false;
  for (;;) {
    let part = NUMBER_PARTS.find((re) => {
      re.lastIndex = i;
      return re.test(c);
    });
    if (!part) {
      AMOUNT.lastIndex = i;
      if (!AMOUNT.test(c)) return false;
      part = AMOUNT;
      if (!money(i, AMOUNT.lastIndex)) lone = true;
    }
    if (part === VERSION && phoneShaped(c.slice(i, part.lastIndex))) return false;
    if (part === YEAR_REF && phoneShaped(c.slice(i, c.indexOf("/", i)))) return false;
    parts++;
    if (part === AMOUNT || part === AMOUNTS) amounts++;
    i = part.lastIndex;
    if (i === c.length) return !lone || (amounts === parts && parts > 1);
    PART_JOIN.lastIndex = i;
    if (!PART_JOIN.test(c) || PART_JOIN.lastIndex === c.length) return false;
    i = PART_JOIN.lastIndex;
  }
}

const digitCount = (s: string) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) n++;
  return n;
};

/** Digit groups written like a phone number: one group, or a mobile prefix (3xx) or an area code (0x…) first, maybe after 39 or 0039. */
function phoneGroups(groups: readonly string[]): boolean {
  if (!PHONE_SHAPES.some((re) => re.test(groups.join("")))) return false;
  const first = groups[0]!;
  if (groups.length === 1 || /^3\d\d$/.test(first) || /^0[1-9]\d{0,2}$/.test(first)) return true;
  return /^(?:39|0039)$/.test(first) && phoneGroups(groups.slice(1));
}
/** A number written like a phone number: after "+" or in phone-like groups. */
const phoneShaped = (c: string) => /^\(?\+/.test(c) || phoneGroups(c.match(/\d+/g) ?? []);
/** A short word right before a number ("al" in "al3331234567"). */
const GLUED = new RegExp(`(?<![A-Za-z0-9])(?:${NUMBER_WORDS.glued.join("|")})$`, "i");
/** An international number after "00" ("0041791234567"). */
const INTERNATIONAL = /^00[1-9]\d{8,13}$/;
/** The numbers of a candidate: split at spaces, "-", "/" and ".". */
const NUMBER_TOKEN = /\(?\+?\d[^\s/.-]*/g;
/**
 * Numbers in `c` written like a phone number (8 to 15 digits): [start, end] of the first such run, the
 * longest from there, never all of `c`; with `atStart`, a run from its first number (all of it too).
 */
function phoneRun(c: string, atStart = false): Span | null {
  const tokens: { s: number; e: number; groups: string[] }[] = [];
  for (const t of c.matchAll(NUMBER_TOKEN)) {
    tokens.push({ s: t.index, e: t.index + t[0].length, groups: t[0].match(/\d+/g)! });
    if (atStart && tokens.length > 15) break;
  }
  for (let i = 0; i < (atStart ? Math.min(1, tokens.length) : tokens.length); i++) {
    const plus = /^\(?\+/.test(c.slice(tokens[i]!.s, tokens[i]!.s + 2));
    const groups: string[] = [];
    let best = -1;
    for (let j = i, d = 0; j < tokens.length; j++) {
      for (const g of tokens[j]!.groups) d += g.length;
      if (d > 15) break;
      groups.push(...tokens[j]!.groups);
      if (d >= 8 && (plus || phoneGroups(groups)) && (atStart || i > 0 || j < tokens.length - 1)) best = j;
    }
    if (best >= 0) return [tokens[i]!.s, tokens[best]!.e];
  }
  return null;
}
/**
 * The first number of view[s, e) (a phone number at its start, else its first digits) and what follows
 * it, when that has 8 or more digits: a code or a matricola is the first number only. Null otherwise.
 */
function firstAndRest(view: string, s: number, e: number): [first: Span, rest: Span] | null {
  const c = view.slice(s, e);
  const first = phoneRun(c, true)?.[1] ?? /^\d*/.exec(c)![0].length;
  const head = first > 0 ? trimmed(view, s, s + first) : null;
  const rest = head ? trimmed(view, s + first, e) : null;
  return head && rest && digitCount(view.slice(rest[0], rest[1])) >= 8 ? [head, rest] : null;
}

const PLACEHOLDER_AT_END = new RegExp(`(?:${PLACEHOLDER_LIST.map(esc).join("|")})$`);
/** Between two numbers of a list: commas, semicolons or "and"/"or" ("12345678, 87654321", "12345678 e 87654321"). */
const LIST_GAP = /^[\s,;&/().-]*(?:(?:e|ed|o|od|oppure|and|or|und|oder|et|ou|y)[\s,;&/().-]*)?$/i;

/** The words of a text, folded; "s/n" and "p/n" are one word. */
const foldedWords = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/(?<![a-z])([a-z])\/([a-z])(?![a-z])/g, "$1$2")
    .match(/[a-z°º]+\.?/g) ?? [];

/** What the words say: the nearest phone word, or a reference or technical word among the last three. */
function wordsContext(words: string[]): Context {
  for (let k = words.length - 1; k >= 0; k--) {
    const w = words[k]!;
    const found =
      (k > 0 && WORD_CONTEXT.get(`${words[k - 1]} ${w}`)) || WORD_CONTEXT.get(w) || (w.endsWith(".") ? WORD_CONTEXT.get(w.slice(0, -1)) : undefined);
    if (found === "phone" || (found && words.length - k <= 3)) return found;
  }
  return null;
}

/**
 * What the words before a number say about it, back to the previous number or placeholder (at most 40
 * characters). In a list ("pratiche 12345678, 87654321") the words before the first number count for all.
 */
function numberContext(view: string, at: number): Context {
  for (let hop = 0; hop < 4; hop++) {
    const w = view.slice(Math.max(0, at - 40), at);
    const cut = w.search(/[\d\]][^\d\]]*$/);
    const gap = w.slice(cut + 1);
    const found = wordsContext(foldedWords(gap));
    // A word that names one number does not count for a list after it.
    if (found || cut < 0 || !LIST_GAP.test(gap)) return found === "one" && hop > 0 ? null : found;
    // Back over the previous number (or a placeholder in its place) to the words before it.
    const end = at - gap.length;
    let p = end;
    const stop = Math.max(0, p - 200);
    while (p > stop) {
      if (/[\d ()./\t\r\n+-]/.test(view[p - 1]!)) p--;
      else {
        const placeholder = PLACEHOLDER_AT_END.exec(view.slice(Math.max(0, p - 10), p));
        if (!placeholder) break;
        p -= placeholder[0].length;
      }
    }
    if (p === end) return null;
    at = p;
  }
  return null;
}

type Mode = "any" | "formatted";
type Span = [start: number, end: number];

/**
 * The brackets in `c` that split it: one without its partner, or a pair with no digit after it before
 * the next split ("(06) 1234567" stays whole; "Albo 2024 (12345678)" splits). The parts have none left.
 */
function bracketCuts(c: string): number[] {
  if (!c.includes("(") && !c.includes(")")) return [];
  const partner = new Int32Array(c.length).fill(-1);
  const open: number[] = [];
  for (let i = 0; i < c.length; i++) {
    if (c[i] === "(") open.push(i);
    else if (c[i] === ")" && open.length) {
      const o = open.pop()!;
      partner[o] = i;
      partner[i] = o;
    }
  }
  const kept = new Uint8Array(c.length);
  const cuts: number[] = [];
  let digitAfter = false;
  for (let i = c.length - 1; i >= 0; i--) {
    const ch = c.charCodeAt(i);
    if (ch >= 48 && ch <= 57) digitAfter = true;
    else if (ch === 41 && partner[i]! >= 0 && digitAfter) kept[i] = kept[partner[i]!] = 1;
    else if ((ch === 40 || ch === 41) && !kept[i]) {
      cuts.push(i);
      digitAfter = false;
    }
  }
  return cuts.reverse();
}

/** Where a phone number candidate can start: a digit, maybe after "(" or "+". */
const NUMBER_START = /\(?\+?\d/y;
/** The part of view[s, e) from where a candidate can start to its last digit, or null. */
function trimmed(view: string, s: number, e: number): Span | null {
  while (e > s && !/\d/.test(view[e - 1]!)) e--;
  for (; s < e; s++) {
    NUMBER_START.lastIndex = s;
    if (NUMBER_START.test(view)) break;
  }
  return e > s ? [s, e] : null;
}

/** "€" or "euro" right before or after view[s, e): an amount. */
const moneyAround = (view: string, s: number, e: number) =>
  /(?:€|\beur(?:o|os)?\.?)\s*$/i.test(view.slice(Math.max(0, s - 8), s)) || /^\s*(?:€|eur(?:o|os)?\b)/i.test(view.slice(e, e + 8));

/**
 * `masked` (in order, inside view[s, e)) and, looked at again on its own, what is left between them:
 * what a second masking would see, so masking twice changes nothing.
 */
function withRest(view: string, s: number, e: number, masked: Span[], ctx: Context, mode: Mode): Span[] {
  if (!masked.length) return [];
  const out: Span[] = [];
  let from = s;
  for (const span of [...masked, [e, e] as Span]) {
    const t = span[0] > from ? trimmed(view, from, span[0]) : null;
    if (t && t[1] - t[0] >= 8) for (const x of phoneSpans(view, t[0], t[1], ctx, mode)) out.push(x);
    if (span[1] > span[0]) out.push(span);
    from = span[1];
  }
  return out;
}

/** What of a phone number candidate view[s, e) is a phone number. `ctx`: what the words before it say. */
function phoneSpans(view: string, s: number, e: number, ctx: Context, mode: Mode): Span[] {
  const c = view.slice(s, e);
  const parts = (cuts: number[]) => {
    const out: Span[] = [];
    let from = s;
    for (const cut of [...cuts.map((x) => s + x), e]) {
      const t = trimmed(view, from, cut);
      if (t) for (const x of phoneSpans(view, t[0], t[1], ctx, mode)) out.push(x);
      from = cut + 1;
    }
    return withRest(view, s, e, out, ctx, mode);
  };
  // Too few digits for a number.
  if (digitCount(c) < 8 && !c.includes("+")) return [];
  const brackets = bracketCuts(c);
  if (brackets.length) return parts(brackets);
  // A number may be split by one line break, not by more.
  const breaks = [...c.matchAll(/\n/g)].map((m) => m.index);
  if (breaks.length > 1) return parts(breaks);
  const money = (at: number) => (a: number, b: number) => moneyAround(view, s + at + a, s + at + b);
  if (notPhoneParts(c, money(0))) return [];
  // Years, dates and times around a number are kept: "2024 3331234567" masks only the number.
  // After "+" only a year at the end (a "+" never starts one), when what is left is a whole number ("+39 333 1234567 2024").
  const plus = /^\(?\+/.test(c);
  const tokens = [...c.matchAll(/\S+/g)];
  const plain = (t: RegExpExecArray) => /^[-/]+$/.test(t[0]) || notPhoneParts(t[0], money(t.index));
  let i = 0;
  let j = tokens.length - 1;
  while (i <= j && plain(tokens[i]!)) i++;
  while (j >= i && plain(tokens[j]!)) j--;
  if (i > 0 || j < tokens.length - 1) {
    if (i > j) return [];
    const from = tokens[i]!.index;
    const to = tokens[j]!.index + tokens[j]![0].length;
    const rest = c.slice(from, to).replace(/\D/g, "");
    if (plus ? rest.length >= 11 || PHONE_SHAPES.some((re) => re.test(rest)) : rest.length >= 8) {
      return withRest(view, s, e, phoneSpans(view, s + from, s + to, ctx, mode), ctx, mode);
    }
    // Too little left: kept, unless a phone number is glued to a year ("06 1234 5678/2024").
    const year = /[\s/-]+(?:19|20)\d{2}$/.exec(c);
    if (!plus) return year && phoneShaped(c.slice(0, year.index)) ? withRest(view, s, e, [[s, s + year.index]], ctx, mode) : [];
  }
  // A phone number glued to a year by "/" ("3331234567/2024"): the number only.
  const glued = /\/(?:19|20)\d{2}$/.exec(c);
  if (glued && phoneShaped(c.slice(0, glued.index))) return withRest(view, s, e, [[s, s + glued.index]], ctx, mode);
  const digits = c.replace(/\D/g, "");
  if (digits.length > 15) return longRunSpans(view, s, e, ctx, mode);
  if (plus) return [[s, e]];
  if (digits.length < 8) return [];
  if (ctx === "phone") return [[s, e]];
  // After a reference word a bare number stays, after a technical word any number, unless written like a
  // phone number; a phone number among short ones is masked alone ("modello 730/3479876543", "versione 2 3479876543 3").
  if (ctx === "technical" || ctx === "reference" || ctx === "number") {
    if (!phoneShaped(c) && !(ctx === "number" && INTERNATIONAL.test(digits))) {
      const run = phoneRun(c);
      const masked = run ? phoneSpans(view, s + run[0], s + run[1], ctx, mode) : [];
      if (masked.length) return withRest(view, s, e, masked, ctx, mode);
      if (ctx === "technical" || /^\d+$/.test(c)) return [];
    }
  }
  // Book and product codes (ISBN, EAN), unless written like a phone number.
  if (digits.length === 13 && (/^97[89]/.test(digits) || (/^\d+$/.test(c) && eanValid(digits) && !phoneShaped(c)))) return [];
  if (digits.length === 10 && /^\d+(?:-\d+){3}$/.test(c) && isbn10Valid(digits)) return [];
  if (mode === "formatted") {
    // Page addresses and titles are full of ids: only a number written like a phone number counts.
    const formatted = (/^\(?00[1-9]/.test(c) && digits.length >= 11) || (!c.includes("/") && /\d[ ().]+\d/.test(c));
    return formatted ? [[s, e]] : [];
  }
  return [[s, e]];
}

interface Token {
  s: number;
  e: number;
  digits: number;
  /** A year, date, time or amount: not the start or end of a number. */
  plain: boolean;
  plus: boolean;
  /** Can start a phone number written in groups: "+", "39", "0039", a mobile prefix or an area code. */
  lead: boolean;
}

/**
 * More than 15 digits: no single number. The candidate is split at spaces, "/" and "-" into numbers of
 * 8-15 digits, as many of them phone-shaped as can be and as few digits left out as can be
 * ("333 1234567 06 1234 5678", "3331234567/0612345678", "n. 12345678 - 3331234567"). The split counts when
 * one part is phone-shaped or every part is a single group; else only single groups of 8-15 digits are
 * numbers ("1234 5678 9012 3456" stays). Each part is then looked at as a number on its own; with nothing
 * masked the run stays, unless a phone word comes before it or it starts with "+".
 */
function longRunSpans(view: string, s: number, e: number, ctx: Context, mode: Mode): Span[] {
  const tokens: Token[] = [];
  for (const w of view.slice(s, e).matchAll(/\S+/g)) {
    const ws = s + w.index;
    if (notPhoneParts(w[0], (a, b) => moneyAround(view, ws + a, ws + b))) {
      tokens.push({ s: ws, e: ws + w[0].length, digits: digitCount(w[0]), plain: true, plus: false, lead: false });
      continue;
    }
    for (const p of w[0].matchAll(/[^/-]+/g)) {
      const digits = digitCount(p[0]);
      const plus = /^\(?\+/.test(p[0]);
      const lead = plus || /^\D*(?:3\d\d|0[1-9]\d{0,2}|39|0039)(?!\d)/.test(p[0]);
      if (digits) tokens.push({ s: ws + p.index, e: ws + p.index + p[0].length, digits, plain: false, plus, lead });
    }
  }
  // best[k]: the best split of tokens[0, k): [phone-shaped parts, digits left out, start of the last part or -1, single groups only].
  type Plan = [shaped: number, left: number, from: number, single: boolean];
  const best: Plan[] = [[0, 0, -1, true]];
  for (let k = 1; k <= tokens.length; k++) {
    const t = tokens[k - 1]!;
    const prev = best[k - 1]!;
    let plan: Plan = [prev[0], prev[1] + (t.plain ? 0 : t.digits), -1, prev[3]];
    let digits = 0;
    for (let j = k - 1; j >= 0 && !t.plain; j--) {
      digits += tokens[j]!.digits;
      if (digits > 15 || (j < k - 1 && tokens[j + 1]!.plus)) break;
      if (digits < 8 || tokens[j]!.plain) continue;
      const [shaped, left, , single] = best[j]!;
      const more = shaped + ((j === k - 1 || tokens[j]!.lead) && phoneShaped(view.slice(tokens[j]!.s, t.e)) ? 1 : 0);
      if (more > plan[0] || (more === plan[0] && left < plan[1])) plan = [more, left, j, single && j === k - 1];
    }
    best.push(plan);
  }
  let found: Span[] = [];
  for (let k = tokens.length; k > 0; ) {
    const from = best[k]![2];
    if (from < 0) k--;
    else {
      found.push([tokens[from]!.s, tokens[k - 1]!.e]);
      k = from;
    }
  }
  found.reverse();
  const last = best[tokens.length]!;
  if (!found.length || (last[0] === 0 && !last[3])) found = tokens.filter((t) => !t.plain && t.digits >= 8 && t.digits <= 15).map((t): Span => [t.s, t.e]);
  const spansOf = ([a, b]: Span) => {
    const t = trimmed(view, a, b);
    return t ? phoneSpans(view, t[0], t[1], ctx, mode) : [];
  };
  const masked = found.flatMap(spansOf);
  if (!masked.length) return ctx === "phone" || /^\(?\+/.test(view.slice(s, e)) ? [[s, e]] : [];
  return withRest(view, s, e, masked, ctx, mode);
}

/** The parts in `a` or `b`, in order; overlapping ones are joined. */
function union(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  for (const [x, y] of [...a, ...b].sort((p, q) => p[0] - q[0])) {
    const last = out.at(-1);
    if (last && x < last[1]) last[1] = Math.max(last[1], y);
    else out.push([x, y]);
  }
  return out;
}

/**
 * After a word that names one number ("matricola"): the first number is a reference, what follows it a
 * number of its own. What is masked when all of it is read as after a reference word stays masked too.
 * With the first number kept, it and what is left before the first masked part are looked at again, as a
 * second masking would see them.
 */
function oneNumberSpans(view: string, s: number, e: number, mode: Mode): Span[] {
  const whole = phoneSpans(view, s, e, "reference", mode);
  const split = firstAndRest(view, s, e);
  if (!split) return whole;
  const head = phoneSpans(view, ...split[0], "reference", mode);
  const rest = phoneSpans(view, ...split[1], null, mode);
  const before = !head.length && rest.length ? trimmed(view, s, rest[0]![0]) : null;
  return union(whole, [...(before ? oneNumberSpans(view, before[0], before[1], mode) : head), ...rest]);
}

interface Masking {
  text: string;
  view: string;
}
type Found = [start: number, end: number, placeholder: string][];

/**
 * Masks, in the text and in its view, what `pick` finds in each match of `re` in the view (`from`: where
 * this search started). Scanning goes on after the last masked part (or the match; with `afterMatch`,
 * always after the match); `null` from `pick` looks again from the next character.
 */
function mask(t: Masking, re: RegExp, pick: (m: RegExpExecArray, from: number) => Found | null, afterMatch = false): void {
  let text = "";
  let view = "";
  let last = 0;
  re.lastIndex = 0;
  for (let from = 0, m = re.exec(t.view); m; from = re.lastIndex, m = re.exec(t.view)) {
    const found = pick(m, from);
    if (found === null) {
      re.lastIndex = m.index + 1;
      continue;
    }
    for (const [s, e, p] of found) {
      text += t.text.slice(last, s) + p;
      view += t.view.slice(last, s) + p;
      last = e;
    }
    re.lastIndex = found.length && !afterMatch ? last : m.index + m[0].length;
  }
  if (last) {
    t.text = text + t.text.slice(last);
    t.view = view + t.view.slice(last);
  }
}
const whole =
  (placeholder: string) =>
  (m: RegExpExecArray): Found => [[m.index, m.index + m[0].length, placeholder]];

/** The IBAN at the start of the match: its country's length, mod-97 valid, at least 10 digits after the country; else null. */
function ibanFound(m: RegExpExecArray): Found | null {
  const chars = [...m[0].matchAll(/[A-Za-z0-9]/g)];
  const up = chars.map((x) => x[0].toUpperCase());
  const n = IBAN_LENGTH.get(up[0]! + up[1]!);
  if (!n || up.length < n || digitCount(up.slice(4, n).join("")) < 10) return null;
  // The check moves the country and check digits to the end.
  let rem = 0;
  for (const ch of [...up.slice(4, n), ...up.slice(0, 4)]) rem = mod97(rem, ch);
  return rem === 1 ? [[m.index, m.index + chars[n - 1]!.index + 1, P.iban]] : null;
}

/**
 * Card numbers among digit groups (Luhn-checked): first those written like one (CARD_GROUPINGS, or one
 * group of 15-19 digits), then the longest run of whole groups with 13-19 digits from each group (no dots
 * between them, at most one line break). A run with a phone number in it ("333 1234567 333 7654321") is
 * left for the phone check.
 */
function cardsFound(view: string, m: RegExpExecArray): Found {
  const groups = [...m[0].matchAll(/\d+/g)].map((g) => ({ s: m.index + g.index, e: m.index + g.index + g[0].length, d: g[0] }));
  const all = groups.map((g) => g.d).join("");
  if (all.length < 13) return [];
  const n = groups.length;
  const at = [0];
  for (const g of groups) at.push(at.at(-1)! + g.d.length);
  const sums = luhnSums(all);
  const luhn = (a: number, b: number) => luhnValid(sums, at[a]!, at[b + 1]!);
  // Line breaks and dots between group k - 1 and group k, counted up to k.
  const breaks = [0];
  const dots = [0];
  for (let k = 1; k < n; k++) {
    const sep = view.slice(groups[k - 1]!.e, groups[k]!.s);
    breaks.push(breaks[k - 1]! + (sep.includes("\n") ? 1 : 0));
    dots.push(dots[k - 1]! + (sep.includes(".") ? 1 : 0));
  }
  // phoneEnd[k]: the first group where a phone number starting at group k ends.
  const phoneEnd = groups.map((g, k) => {
    if (!/^(?:3\d\d|0[1-9]\d{0,2}|39|0039)$/.test(g.d)) return phoneGroups([g.d]) ? k : Infinity;
    for (let b = k, d = 0; b < n && (d += groups[b]!.d.length) <= 14; b++) if (phoneGroups(groups.slice(k, b + 1).map((x) => x.d))) return b;
    return Infinity;
  });
  const used = new Uint8Array(n);
  const out: Found = [];
  const take = (a: number, b: number) => {
    used.fill(1, a, b + 1);
    out.push([groups[a]!.s, groups[b]!.e, P.card]);
  };
  for (let a = 0; a < n; a++) {
    const len = groups[a]!.d.length;
    if (len >= 15 && len <= 19 && luhn(a, a)) {
      take(a, a);
      continue;
    }
    const shape = CARD_GROUPINGS.find((g) => a + g.length <= n && g.every((l, i) => groups[a + i]!.d.length === l) && breaks[a + g.length - 1]! - breaks[a]! <= 1 && luhn(a, a + g.length - 1));
    if (shape) {
      take(a, a + shape.length - 1);
      a += shape.length - 1;
    }
  }
  for (let a = 0; a < n; a++) {
    let end = -1;
    let phone = Infinity;
    for (let b = a, d = 0; b < n && !used[b] && (d += groups[b]!.d.length) <= 19; b++) {
      if (b > a && (dots[b]! > dots[a]! || breaks[b]! - breaks[a]! > 1)) break;
      phone = Math.min(phone, phoneEnd[b]!);
      if (d >= 13 && (b > a || d >= 15) && phone > b && luhn(a, b)) end = b;
    }
    if (end >= 0) {
      take(a, end);
      a = end;
    }
  }
  return out.sort((x, y) => x[0] - y[0]);
}

/**
 * `phones: "formatted"` (page addresses and titles, full of ids and codes): a number is taken for
 * a phone number only when written like one (after "+", or "00" and a country code, or in groups) or
 * after a phone word. E-mails, tax codes, IBANs, VAT and card numbers are masked the same way everywhere.
 */
export function redactPii(text: string, opts: { phones?: Mode } = {}): string {
  const t: Masking = { text, view: plainView(text) };
  const mode = opts.phones ?? "any";
  mask(t, EMAIL, (m, from) => {
    if (IMAGE_SCALE.test(m[1]!)) return [];
    let s = m.index;
    while (s > from && LOCAL_CHAR.test(t.view[s - 1]!)) s--;
    return [[s, m.index + m[0].length, P.email]];
  });
  mask(t, CODICE_FISCALE, whole(P.taxId));
  mask(t, CF_SPACED, whole(P.taxId));
  mask(t, IBAN, ibanFound);
  mask(t, PARTITA_IVA, (m) => (partitaIvaValid(m[0].replace(/\D/g, "")) ? whole(P.vat)(m) : []));
  mask(t, DIGIT_GROUPS, (m) => cardsFound(t.view, m), true);
  mask(
    t,
    PHONE,
    (m) => {
      const s = m.index;
      const e = s + m[0].length;
      const found = (spans: Span[]): Found => spans.map(([a, b]): Found[number] => [a, b, P.phone]);
      const ctx = numberContext(t.view, s);
      // Glued to a short word ("al3331234567"): after a phone word, or alone when it starts like a phone number
      // ("al3331234567/2024"). Else it is a code ("nr12345678"), and a number after it is looked at on its own.
      const glued = GLUED.exec(t.view.slice(Math.max(0, s - 8), s));
      if (glued && !/^\(?\+/.test(m[0])) {
        const before = numberContext(t.view, s - glued[0].length);
        if (before !== "phone" && (before || !phoneRun(m[0], true))) {
          const split = firstAndRest(t.view, s, e);
          return split ? found(phoneSpans(t.view, ...split[1], before === "one" ? null : before, mode)) : [];
        }
      }
      return found(ctx === "one" ? oneNumberSpans(t.view, s, e, mode) : phoneSpans(t.view, s, e, ctx, mode));
    },
    true,
  );
  return t.text;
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
