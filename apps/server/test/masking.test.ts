/**
 * Masking of personal data (assistants with "Mask personal data"): what models and tools get from
 * visitors, the team, the page, memory and files. Unit tests, a type check of the prompt builder's
 * input, and runs against Postgres (TEST_DATABASE_URL; the schema is dropped and recreated).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAttachment } from "../src/attachments/attachments.js";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, getAssistant, insertAdminKey, insertMessage } from "../src/db/store.js";
import { runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { collectQuestions } from "../src/insights/topics.js";
import { JobWorker } from "../src/knowledge/jobs.js";
import { PII_PLACEHOLDERS, piiPlaceholderIn, redactPii } from "../src/lib/pii.js";
import { createLogger } from "../src/lib/log.js";
import { addMemory, memorySession, type MemoryRow } from "../src/memory/memories.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest, EmbeddingModel } from "../src/models/types.js";
import { answerOnce } from "../src/runs/answer.js";
import { buildUserTurn } from "../src/runs/prompt.js";
import { maskedArgumentRefusal } from "../src/runs/tools.js";
import { filesForModel, forModel, pageForModel, placeholdersGiven, visitorText, visitorTurns } from "../src/runs/visitorText.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";
const on = { redact_pii: true };
const off = { redact_pii: false };
/** The details used below, as typed. */
const PERSONAL = /mario\.rossi@example\.com|mario\.rossi%40example\.com|RSSMRA80A01H501U|333 ?1234567/;

describe("placeholders in tool arguments", () => {
  it("finds the ways a model writes a placeholder", () => {
    const found: [string, string][] = [
      ["[email]", "[email]"],
      ["[EMAIL]", "[email]"],
      ["[[email]]", "[email]"],
      ["[ email ]", "[email]"],
      ["[e-mail]", "[email]"],
      ["[indirizzo email]", "[email]"],
      ["[tax_id]", "[tax id]"],
      ["[taxid]", "[tax id]"],
      ["[tax  id]", "[tax id]"],
      ["[codice fiscale]", "[tax id]"],
      ["[phone number]", "[phone]"],
      ["[telefono]", "[phone]"],
      ["[partita IVA]", "[vat]"],
      ["[IBAN]", "[iban]"],
      ["[card number]", "[card]"],
      ["\uFF3Bemail\uFF3D", "[email]"],
      ["%5Bemail%5D", "[email]"],
      ["%255Bphone%255D", "[phone]"],
      ["%25255Bemail%25255D", "[email]"],
      ["&#91;email&#93;", "[email]"],
      ["mailto:[email]", "[email]"],
      ["[phone](tel:[phone])", "[phone]"],
      ["\\[email\\]", "[email]"],
      // Unicode dashes, invisible characters and non-breaking spaces.
      ["[e\u2011mail]", "[email]"],
      ["[e\u2013mail]", "[email]"],
      ["[em\u200Bail]", "[email]"],
      ["[phone\u00A0number]", "[phone]"],
      // What says the detail was hidden, and whose it is.
      ["[email hidden]", "[email]"],
      ["[e-mail nascosta]", "[email]"],
      ["[REDACTED_EMAIL]", "[email]"],
      ["[tax ID hidden]", "[tax id]"],
      ["[your email]", "[email]"],
      ["[numero di telefono dell'utente]", "[phone]"],
      ["[redacted]", "[redacted]"],
      ["[dato oscurato]", "[redacted]"],
      ["&#91email&#93", "[email]"],
      ["\\u005Bemail\\u005D", "[email]"],
      ["⟦email⟧", "[email]"],
      ["【email】", "[email]"],
      ["[email\n]", "[email]"],
    ];
    for (const [text, placeholder] of found) expect(piiPlaceholderIn({ to: text }), text).toBe(placeholder);
    // Keys and nested values count too.
    expect(piiPlaceholderIn({ "[email]": "x" })).toBe("[email]");
    expect(piiPlaceholderIn({ a: [{ b: "write to [e-mail]" }] })).toBe("[email]");
  });

  it("finds a placeholder with an owner, a number, a note or a short name around it", () => {
    const found: [string, string][] = [
      // Whose it is.
      ["[la tua email]", "[email]"],
      ["[tua email]", "[email]"],
      ["[il tuo numero di telefono]", "[phone]"],
      ["[email del richiedente]", "[email]"],
      ["[telefono del cittadino]", "[phone]"],
      ["[codice fiscale dell'interessato]", "[tax id]"],
      ["[E-mail address of the user]", "[email]"],
      ["[user's email]", "[email]"],
      // A number or a note.
      ["[EMAIL_1]", "[email]"],
      ["[phone 2]", "[phone]"],
      ["[phone hidden for privacy]", "[phone]"],
      ["[nascosto per privacy]", "[redacted]"],
      ["[dato personale oscurato]", "[redacted]"],
      ["[telefono cellulare]", "[phone]"],
      // Short names.
      ["[mail]", "[email]"],
      ["[PEC]", "[email]"],
      ["[tel]", "[phone]"],
      ["[cell]", "[phone]"],
      ["[Cellulare]", "[phone]"],
      ["[mobile]", "[phone]"],
      ["[CF]", "[tax id]"],
      ["[c.f.]", "[tax id]"],
      ["[P. IVA]", "[vat]"],
      ["[carta]", "[card]"],
      ["[conto]", "[iban]"],
      // Written with ":", "()", "/" or "o", other hidden words and owners, names of other masking tools, long labels.
      ["[email: hidden]", "[email]"],
      ["[email (hidden)]", "[email]"],
      ["[REDACTED: email]", "[email]"],
      ["[e-mail omessa]", "[email]"],
      ["[omesso]", "[redacted]"],
      ["[removed]", "[redacted]"],
      ["[anonimizzato]", "[redacted]"],
      ["[PII]", "[redacted]"],
      ["[l'email dell'utente]", "[email]"],
      ["[sua email]", "[email]"],
      ["[vostra email]", "[email]"],
      ["[email del cliente/utente]", "[email]"],
      ["[telefono/cellulare]", "[phone]"],
      ["[email o telefono]", "[email]"],
      ["[IT_FISCAL_CODE]", "[tax id]"],
      ["[CREDIT_CARD]", "[card]"],
      ["[IT_VAT_CODE]", "[vat]"],
      ["[numero di telefono del cittadino nascosto]", "[phone]"],
    ];
    for (const [text, placeholder] of found) expect(piiPlaceholderIn({ to: text }), text).toBe(placeholder);
    for (const text of ["[Allegato A/B]", "[nome e cognome]", "[Termini e condizioni]"]) expect(piiPlaceholderIn({ to: text }), text).toBeNull();
  });

  it("walks arguments with a stack: deeper than the call stack allows, quickly", () => {
    let deep: unknown = "[phone]";
    for (let i = 0; i < 200_000; i++) deep = [deep];
    let chain: unknown = { to: "[email]" };
    for (let i = 0; i < 200_000; i++) chain = { a: chain };
    const t0 = performance.now();
    expect(piiPlaceholderIn(deep)).toBe("[phone]");
    expect(piiPlaceholderIn({ deep })).toBe("[phone]");
    expect(piiPlaceholderIn(chain)).toBe("[email]");
    expect(performance.now() - t0).toBeLessThan(3_000);
  });

  it("takes a placeholder before ':', '(' or '[' for Markdown only where Markdown puts it", () => {
    const refused = [
      "tel [phone]: richiamare dopo le 15",
      "Contatto [email]: richiesta certificato",
      "Email: [email](fornita in chat)",
      "[email][fornita]",
      "[email][email]",
      "Scrivi a [email](x)",
      // At the start of a line, a link definition only with a URL after it.
      "[email]: x",
      "  [email]: richiesta info",
      "Ciao\n[phone]: 06 1234",
      // A reference id defined without a URL is no link.
      "[email][contatti]\n\n[contatti]: x",
    ];
    for (const text of refused) expect(piiPlaceholderIn({ text }), text).not.toBeNull();
    const links = [
      "[Email](mailto:info@comune.example)",
      "[email](#contatti) e [phone](/contatti)",
      "See [email][1] and [phone][2].\n\n[1]: mailto:info@comune.example",
      "See [email][contact].\n\n[contact]: mailto:info@comune.example",
      "[email]: mailto:info@comune.example",
      "Links:\n  [email]: mailto:info@comune.example",
      "[email]: <info@comune.example>",
      "[email]: www.comune.example",
      // The id of a reference link, also when it is a placeholder word.
      "[PEC][pec]\n\n[pec]: mailto:protocollo@pec.comune.example",
      "[Scrivici][email]\n\n[email]: mailto:info@comune.example",
      "[email][contatti]\n\n[contatti]: https://comune.example/contatti",
    ];
    for (const text of links) expect(piiPlaceholderIn({ text }), text).toBeNull();
  });

  it("leaves ordinary text alone", () => {
    const ordinary = [
      "order A-42",
      "see [1] and [2]",
      "[1] Regolamento",
      "[Allegato A] modulo",
      "[x] done",
      "<b>bold</b>",
      "[email protected]",
      "email: write to us",
      // Tags and templates.
      "<Richiesta><CodiceFiscale>RSSMRA80A01H501U</CodiceFiscale><Email>info@comune.example</Email></Richiesta>",
      "<pec>protocollo@pec.comune.example</pec>",
      "Gentile {{nome}}, la contatteremo al {{telefono}}.",
      "Hello {name}, your {email} is confirmed",
      "Campo obbligatorio {cf}",
      "Seleziona <Telefono> nel menu",
      "Scrivi <email> oppure (email)",
    ];
    for (const text of ordinary) expect(piiPlaceholderIn({ text }), text).toBeNull();
  });

  it("checks tool arguments only when the model may have been given placeholders", () => {
    const legit = [{ md: "[email](mailto:x)" }, { note: "Use the [phone] button" }, { "[email]": "x" }];
    for (const input of legit) expect(maskedArgumentRefusal({ kind: "action" }, input, false), JSON.stringify(input)).toBeNull();
    for (const kind of ["action", "mcp", "client"] as const) {
      expect(maskedArgumentRefusal({ kind }, { to: "[ E-mail ]" }, true)!.content, kind).toMatch(/contain \[email\].*hidden for privacy/s);
    }
    expect(maskedArgumentRefusal({ kind: "builtin" }, { query: "[email]" }, true)).toBeNull();
  });

  it("knows when the model was given placeholders: masking ran, or one is in any text it is given", () => {
    const none = { history: [], memory: undefined, files: undefined, page: undefined };
    const text = (s: string) => forModel(off, s);
    const file = (name: string, body: string) => ({ name: text(name), text: text(body), truncated: false, current: true });
    expect(placeholdersGiven(true, none)).toBe(true);
    expect(placeholdersGiven(false, none)).toBe(false);
    // As the masker writes it, in each kind of text.
    expect(placeholdersGiven(false, { ...none, history: [{ role: "user", content: "Write to [email] please" }] })).toBe(true);
    expect(placeholdersGiven(false, { ...none, memory: [text("Email: [email]")] })).toBe(true);
    expect(placeholdersGiven(false, { ...none, files: [file("a.txt", "Richiedente: [email]")] })).toBe(true);
    expect(placeholdersGiven(false, { ...none, files: [file("Pratica [tax id].pdf", "testo")] })).toBe(true);
    expect(placeholdersGiven(false, { ...none, page: { url: text(`${ORIGIN}/utenti/[phone]`) } })).toBe(true);
    expect(placeholdersGiven(false, { ...none, page: { title: text("Pratica di [email]") } })).toBe(true);
    expect(placeholdersGiven(false, { ...none, page: { attributes: { email: text("[email]") } } })).toBe(true);
    // Written another way, it is ordinary text there.
    expect(placeholdersGiven(false, { ...none, history: [{ role: "user", content: "Use the [Email](mailto:x) link or [phone number]" }] })).toBe(false);
  });
});

describe("text from the page, memory, files and the team", () => {
  it("masks the page address, title and attributes", () => {
    const ctx = {
      url: "https://www.comune.example/pratiche/mario.rossi@example.com",
      title: "Pratica di mario.rossi@example.com",
      locale: "it",
      attributes: { email: "mario.rossi@example.com", "cf RSSMRA80A01H501U": "yes" },
    };
    expect(pageForModel(on, ctx)).toEqual({
      url: "https://www.comune.example/pratiche/[email]",
      title: "Pratica di [email]",
      attributes: { email: "[email]", "cf [tax id]": "yes" },
    });
    // URL-encoded details too; an address without any keeps its encoding.
    expect(pageForModel(on, { url: "https://www.comune.example/utenti/mario.rossi%40example.com" })!.url).toBe("https://www.comune.example/utenti/[email]");
    expect(pageForModel(on, { url: "https://www.comune.example/utenti/mario.rossi%2540example.com" })!.url).toBe("https://www.comune.example/utenti/[email]");
    expect(pageForModel(on, { url: "https://www.comune.example/a%20b" })!.url).toBe("https://www.comune.example/a%20b");
    expect(pageForModel(off, ctx)).toEqual({ url: ctx.url, title: ctx.title, attributes: ctx.attributes });
    const turn = buildUserTurn({ question: forModel(on, "Che documenti servono?"), sources: [], context: pageForModel(on, ctx) });
    expect(turn).toContain("url: https://www.comune.example/pratiche/[email]");
    expect(turn).not.toMatch(PERSONAL);
  });

  it("masks details joined to other text by _, -, . or /", () => {
    const cases: [string, string][] = [
      ["RSSMRA80A01H501U_documento.pdf", "[tax id]_documento.pdf"],
      ["CI_RSSMRA80A01H501U.pdf", "CI_[tax id].pdf"],
      ["cf_rssmra80a01h501u.pdf", "cf_[tax id].pdf"],
      ["busta_paga_IT60X0542811101000000123456.pdf", "busta_paga_[iban].pdf"],
      ["contatto_3331234567.txt", "contatto_[phone].txt"],
      ["piva_12345678903.pdf", "piva_[vat].pdf"],
      ["carta_4111111111111111.png", "carta_[card].png"],
    ];
    for (const [text, masked] of cases) expect(redactPii(text), text).toBe(masked);
    expect(pageForModel(on, { url: `${ORIGIN}/utenti/RSSMRA80A01H501U_pratica` })!.url).toBe(`${ORIGIN}/utenti/[tax id]_pratica`);
  });

  it("keeps ids and references in page addresses and titles, and references with a year in text", () => {
    for (const path of ["pratiche/2024/12345678", "albo/atto/20241105123", "servizi/12345678/dettaglio", "doc/0612345678.pdf", "bandi/bando-2024-2025-n-1234567", "prodotto/4006381333931", "atti/2024/123.456"]) {
      expect(pageForModel(on, { url: `${ORIGIN}/${path}` })!.url, path).toBe(`${ORIGIN}/${path}`);
    }
    for (const title of ["Determina 2024/00012345", "Pratica 20240012345678", "Delibera n. 123/2024 del 05.11.2024"]) expect(pageForModel(on, { title })!.title, title).toBe(title);
    // Written like a phone number: masked there too.
    expect(pageForModel(on, { title: "Ufficio tributi - tel. 06 1234 5678" })!.title).toBe("Ufficio tributi - tel. [phone]");
    expect(pageForModel(on, { url: `${ORIGIN}/contatti/+393331234567` })!.url).toBe(`${ORIGIN}/contatti/[phone]`);
    // In text, a reference with a year stays; phone numbers, also with a slash, do not.
    expect(redactPii("protocollo 2024/0012345 e pratica 12345/2024")).toBe("protocollo 2024/0012345 e pratica 12345/2024");
    expect(redactPii("chiami lo 06/12345678 o il 333 1234567")).toBe("chiami lo [phone] o il [phone]");
  });

  it("takes '00' for an international prefix in page addresses and titles only before a country code, with 11 digits or more", () => {
    for (const path of ["pratiche/00012345", "albo/atto/0000123456789", "protocollo/00123456/dettaglio", "servizi/00012345"]) {
      expect(pageForModel(on, { url: `${ORIGIN}/${path}` })!.url, path).toBe(`${ORIGIN}/${path}`);
    }
    for (const title of ["Atto 00012345", "Protocollo n. 0012345678", "Pratica 00000123456", "Albo 00012345678", "Avviso 0012345678"]) expect(pageForModel(on, { title })!.title, title).toBe(title);
    expect(pageForModel(on, { title: "Profilo 00393331234567" })!.title).toBe("Profilo [phone]");
    expect(pageForModel(on, { url: `${ORIGIN}/utenti/00393331234567` })!.url).toBe(`${ORIGIN}/utenti/[phone]`);
  });

  it("masks a number after a phone word in page addresses and titles", () => {
    expect(pageForModel(on, { title: "Ufficio anagrafe - tel 0612345678" })!.title).toBe("Ufficio anagrafe - tel [phone]");
    expect(pageForModel(on, { title: "Contatti: 06-12345678" })!.title).toBe("Contatti: [phone]");
    expect(pageForModel(on, { url: `${ORIGIN}/ufficio/cellulare/3331234567` })!.url).toBe(`${ORIGIN}/ufficio/cellulare/[phone]`);
    expect(pageForModel(on, { title: "Pratica 3331234567" })!.title).toBe("Pratica 3331234567");
  });

  it("keeps a bare number right after a reference word, and masks bare numbers elsewhere", () => {
    const kept = [
      "a che punto è la mia pratica n. 12345678?",
      "protocollo n. 12345678",
      "il numero di protocollo è 0012345678",
      "prot. n. 123456789 del 05/11/2024",
      "verbale n. 12345678 multa",
      "ordine 12345678",
      "fattura 2025110512",
      "ticket #12345678",
      "CIG 9876543210",
      "PDR 00881234567890",
      "matricola INPS 1234567890",
      "N. 1234567890",
      "Aktenzeichen 12345678",
      "référence 12345678",
      "expediente 12345678",
      "codice avviso pagoPA 3020 0000 0012 3456 78",
      // The word nearest the number decides.
      "chiamami, ordine 12345678",
      "Il mio contatto per la pratica 12345678",
      // Book and product codes.
      "ISBN 978-88-04-12345-6",
      "ISBN 9788804123456",
      "ISBN 0-306-40615-2",
      "EAN 4006381333931",
      // Too long for a phone number, and no part shaped like one.
      "1234 5678 9012 3456",
    ];
    for (const text of kept) expect(redactPii(text), text).toBe(text);
    const masked: [string, string][] = [
      ["12345678", "[phone]"],
      ["mi trovi al 12345678", "mi trovi al [phone]"],
      // A phone word nearer than the reference word wins.
      ["numero di telefono 12345678", "numero di telefono [phone]"],
      ["pratica 12345678, cellulare 87654321", "pratica 12345678, cellulare [phone]"],
      ["pratica, tel. 12345678", "pratica, tel. [phone]"],
      ["ordine 12345678 chiamami", "ordine 12345678 chiamami"],
      // Shaped like a phone number (no number of it left visible), or not bare.
      ["codice avviso 3331 234 567 012 345 678", "codice avviso [phone] [phone]"],
      ["il mio numero è 3331234567", "il mio numero è [phone]"],
      ["numero 0612345678", "numero [phone]"],
      ["ordine 1234 5678", "ordine [phone]"],
      // Two numbers side by side.
      ["333 1234567 06 1234 5678", "[phone] [phone]"],
      ["12345678 87654321", "[phone] [phone]"],
      // Numbers with a check digit keep their own rules.
      ["ordine 4111111111111111", "ordine [card]"],
      ["pratica 12345678903", "pratica [vat]"],
    ];
    for (const [text, out] of masked) expect(redactPii(text), text).toBe(out);
  });

  it("does not take years, dates, times, amounts and pairs of references for phone numbers", () => {
    const kept = [
      "Iscrizione al nido per l'anno scolastico 2025-2026",
      "Programma triennale 2024-2026",
      "anni 2020 2021",
      "1990-2000-2010",
      "2024 - 2025 - 2026",
      "valido dal 01/01/2024-31/12/2024",
      "dal 01.01.2024-31.12.2024",
      "periodo 1/1/2024 - 31/12/2024",
      "dal 2024-01-01 / 2024-12-31",
      "orario 08.30-12.30 / 14.30-17.30",
      "R.G. 1234/2024 - 5678/2023",
      "costo 1.000.000-2.000.000 euro",
      "Determina 1234 del 05 11 2024",
    ];
    for (const text of kept) expect(redactPii(text), text).toBe(text);
    // Only the number next to them is masked.
    expect(redactPii("anno 2024 3331234567")).toBe("anno 2024 [phone]");
    expect(redactPii("3331234567 2025-2026")).toBe("[phone] 2025-2026");
  });

  it("masks phone numbers, cards and IBANs written with other spaces and dashes or full-width digits, and keeps the rest as it was", () => {
    const cases: [string, string][] = [
      ["+39 333 1234567", "[phone]"],
      ["+39 333 1234567", "[phone]"],
      ["+39 333 1234567", "[phone]"],
      ["+39 333 1234567", "[phone]"],
      ["333‑123‑4567", "[phone]"],
      ["333–123–4567", "[phone]"],
      ["333—1234567", "[phone]"],
      ["333−1234567", "[phone]"],
      ["３３３１２３４５６７", "[phone]"],
      ["4111 1111 1111 1111", "[card]"],
      ["4111–1111–1111–1111", "[card]"],
      ["IT60 X054 2811 1010 0000 0123 456", "[iban]"],
      ["Tel. 333 1234567 – grazie", "Tel. [phone] – grazie"],
    ];
    for (const [text, out] of cases) expect(redactPii(text), JSON.stringify(text)).toBe(out);
    const plain = "Prezzo: 12 € – sconto del 10 % （ufficio）";
    expect(redactPii(plain)).toBe(plain);
  });

  it("masks numbers glued to the label that names them", () => {
    const cases: [string, string][] = [
      ["Cel3331234567", "Cel[phone]"],
      ["tel3331234567", "tel[phone]"],
      ["WhatsApp+393331234567", "WhatsApp[phone]"],
      ["cfRSSMRA80A01H501U", "cf[tax id]"],
      ["IBANIT60X0542811101000000123456", "IBAN[iban]"],
      ["P.IVA12345678903", "P.IVA[vat]"],
      ["Mario+393331234567", "Mario[phone]"],
    ];
    for (const [text, out] of cases) expect(redactPii(text), text).toBe(out);
    expect(redactPii("abcd3331234567")).toBe("abcd3331234567");
  });

  it("masks tax codes, IBANs, cards, e-mails and phone numbers written apart", () => {
    const cases: [string, string][] = [
      ["R S S M R A 8 0 A 0 1 H 5 0 1 U", "[tax id]"],
      ["R|S|S|M|R|A|8|0|A|0|1|H|5|0|1|U", "[tax id]"],
      ["RSS MRA 80A01 H501U", "[tax id]"],
      ["cf: RSSMRA80A01\nH501U.", "cf: [tax id]."],
      ["IT60-X054-2811-1010-0000-0123-456", "[iban]"],
      ["IT60  X054 2811 1010 0000 0123 456", "[iban]"],
      ["IT 60 X054 2811 1010 0000 0123 456", "[iban]"],
      ["IT60 X054 2811 1010\n0000 0123 456", "[iban]"],
      ["4111.1111.1111.1111", "[card]"],
      ["mario.rossi@\nexample.com", "[email]"],
      ["mario.rossi\n@example.com", "[email]"],
      ["333\n123 4567", "[phone]"],
    ];
    for (const [text, out] of cases) expect(redactPii(text), JSON.stringify(text)).toBe(out);
    // More than one line break separates.
    for (const text of ["Sezione A B 12 34", "Via Roma 12\nScala B", "IT 2024 ABCD EFGH IJKL MNOP QRST", "Quantità:\n120\n350\n4500"]) expect(redactPii(text), text).toBe(text);
  });

  it("keeps brackets balanced", () => {
    expect(redactPii("(06) 1234567")).toBe("[phone]");
    expect(redactPii("(+39) 333 1234567")).toBe("[phone]");
    expect(redactPii("Albo 2024 (12345678)")).toBe("Albo 2024 ([phone])");
    expect(pageForModel(on, { title: "Albo 2024 (12345678)" })!.title).toBe("Albo 2024 (12345678)");
  });

  it("masks e-mails with accented letters, other alphabets or a full-width @, whole", () => {
    const cases: [string, string][] = [
      ["màrio@comune.it", "[email]"],
      ["mario@comunè.it", "[email]"],
      ["mario.rossi＠example.com", "[email]"],
      ["χρήστης@παράδειγμα.ελ", "[email]"],
      ["scrivi a mario.rossi@example.com.", "scrivi a [email]."],
      [`${"a".repeat(100)}@example.com`, "[email]"],
    ];
    for (const [text, out] of cases) expect(redactPii(text), text).toBe(out);
    // Masking twice changes nothing.
    const once = redactPii("x [email] y, mario.rossi@example.com, 333 1234567");
    expect(redactPii(once)).toBe(once);
  });

  it("decodes page addresses safely: a stray '%' does not stop masking", () => {
    expect(pageForModel(on, { url: `${ORIGIN}/a%ZZ/mario.rossi%40example.com` })!.url).toBe(`${ORIGIN}/a%ZZ/[email]`);
    expect(pageForModel(on, { url: `${ORIGIN}/%E0%A4%A/mario.rossi%40example.com` })!.url).toBe(`${ORIGIN}/%E0%A4%A/[email]`);
  });

  it("masks memory facts saved without masking", () => {
    const rows = [{ id: "mem_1", content: "Email: mario.rossi@example.com, tel 333 1234567" } as MemoryRow];
    const session = (redact: boolean) => memorySession(null as never, { tenantId: "t", subjectId: "user:1", conversationId: "c", redact, rows });
    expect(session(true).facts).toEqual(["Email: [email], tel [phone]"]);
    expect(session(false).facts).toEqual([rows[0]!.content]);
  });

  it("masks file names and file text read before masking was on", () => {
    const files = [{ name: "Pratica RSSMRA80A01H501U di mario.rossi@example.com", text: "Richiedente: mario.rossi@example.com", truncated: false, current: true }];
    const turn = buildUserTurn({ question: forModel(on, "Ecco il mio documento"), sources: [], files: filesForModel(on, files, 80_000) });
    expect(turn).toContain('<file name="Pratica [tax id] di [email]"');
    expect(turn).toContain("Richiedente: [email]");
    expect(turn).not.toMatch(PERSONAL);
    expect(filesForModel(off, files, 80_000)[0]).toMatchObject({ name: files[0]!.name, text: files[0]!.text });
  });

  it("masks only the file text that fits in the prompt, and a detail at the edge whole", () => {
    const files = Array.from({ length: 20 }, (_, i) => ({ name: `f${i}.txt`, text: "x".repeat(60_000), truncated: false, current: i === 0 }));
    const out = filesForModel(on, files, 5_000);
    expect(out.reduce((n, f) => n + f.text.length, 0)).toBeLessThanOrEqual(6_000);
    expect(out[0]).toMatchObject({ name: "f0.txt", truncated: true });
    // An e-mail cut where masking stops is not given in part.
    for (const at of [4_990, 5_985]) {
      const text = `${"x".repeat(at)} mario.rossi@example.com ${"y".repeat(10_000)}`;
      const f = filesForModel(on, [{ name: "a.txt", text, truncated: false, current: true }], 5_000)[0]!;
      expect(f.text, String(at)).not.toMatch(/mario|rossi|example/);
      expect(f.truncated).toBe(true);
    }
    // Nor where the prompt cuts it.
    const edge = [{ name: "b.txt", text: `${"x ".repeat(2_495)}mario.rossi@example.com ${"y".repeat(10_000)}`, truncated: false, current: true }];
    const turn = buildUserTurn({ question: forModel(on, "?"), sources: [], files: filesForModel(on, edge, 5_000), filesBudget: 5_000 });
    expect(turn).not.toMatch(/mario|rossi|example/);
    expect(turn).toContain('complete="false"');
    // Text that masking shortens still fills the budget.
    const ibans = [{ name: "c.txt", text: "IT60X0542811101000000123456 ".repeat(2_000), truncated: false, current: true }];
    const filled = filesForModel(on, ibans, 5_000)[0]!.text;
    expect(filled.length).toBeGreaterThanOrEqual(5_000);
    expect(filled).not.toMatch(/IT60|X054/);
  });

  it("masks long or crafted text in linear time", () => {
    const N = 200_000;
    /** Each input built for a given length. */
    const inputs: Record<string, (n: number) => string> = {
      letters: (n) => "a".repeat(n),
      digits: (n) => "1".repeat(n),
      "letters and dots": (n) => "a.".repeat(n / 2),
      "@ runs": (n) => "a@".repeat(n / 2),
      "@ and dots": (n) => "a@a.".repeat(n / 4),
      "dashes, @ and dots": (n) => "-@-.".repeat(n / 4),
      "one long e-mail": (n) => `${"a".repeat(n)}@example.com`,
      "digits and spaces": (n) => "1 ".repeat(n / 2),
      "digits and dashes": (n) => "1-".repeat(n / 2),
      "digits and slashes": (n) => "1/".repeat(n / 2),
      "digits and dots": (n) => "1.".repeat(n / 2),
      "digits and line breaks": (n) => "1\n".repeat(n / 2),
      "digits and brackets": (n) => "(1".repeat(n / 2),
      "digits and closing brackets": (n) => "1)".repeat(n / 2),
      "digits in bracket pairs": (n) => "( 1 ) ".repeat(n / 6),
      "digits and plus": (n) => "+1".repeat(n / 2),
      "digits and no-break spaces": (n) => "1 ".repeat(n / 2),
      "digits and en dashes": (n) => "1–".repeat(n / 2),
      "card groups": (n) => "4111 ".repeat(n / 5),
      "mobile prefixes": (n) => "333 ".repeat(n / 4),
      "phone numbers joined": (n) => "3331234567-".repeat(n / 11),
      "amounts joined": (n) => "1.000-".repeat(n / 6),
      "IP addresses": (n) => "192.168.1.1 ".repeat(n / 12),
      "a list after a reference word": (n) => `pratiche ${"12345678, ".repeat(n / 10)}`,
      "full-width digits": (n) => "１".repeat(n),
      "IBAN starts": (n) => "IT60 ".repeat(n / 5),
      "letter and digit groups": (n) => "AB12 CDEF ".repeat(n / 10),
      "tax code starts": (n) => "RSSMRA80".repeat(n / 8),
      "spaced letters": (n) => "R S ".repeat(n / 4),
      brackets: (n) => "[".repeat(n),
      "open brackets": (n) => "[a".repeat(n / 2),
      "placeholders": (n) => "[email] ".repeat(n / 8),
      percent: (n) => "%25".repeat(n / 3),
      "phone words": (n) => "tel 1 ".repeat(n / 6),
      "numbers after a word that names one": (n) => `matricola ${"12345678 ".repeat(n / 9)}`,
      "digits and slashes after a word that names one": (n) => `matricola ${"1/".repeat(n / 2)}`,
      "groups and phone numbers after a word that names one": (n) => `matricola ${"1234 5678 393331234567 2.000 0004 0039 ".repeat(n / 39)}`,
      "digits and slashes glued to a short word": (n) => `al${"1/".repeat(n / 2)}`,
      "phone numbers glued to a short word and a year": (n) => "al3331234567/2024 ".repeat(n / 18),
      "phone numbers between short numbers": (n) => `versione ${"2 3479876543 3 ".repeat(n / 15)}`,
      "short numbers joined by slashes": (n) => `modello ${"730/".repeat(n / 4)}`,
      "short numbers joined by dots": (n) => `versione ${"2.".repeat(n / 2)}`,
    };
    const time = (text: string) => {
      const t0 = performance.now();
      redactPii(text);
      redactPii(text, { phones: "formatted" });
      piiPlaceholderIn({ text });
      pageForModel(on, { url: `${ORIGIN}/${text}`, title: text });
      return performance.now() - t0;
    };
    for (const [name, make] of Object.entries(inputs)) {
      const full = time(make(N));
      // A slow or busy machine (e.g. a CI runner) may take longer: only time that grows faster than the text fails.
      if (full < 4_000) continue;
      const quarter = time(make(N / 4));
      expect(full, `${name}: ${Math.round(full)} ms for the whole text, ${Math.round(quarter)} ms for a quarter of it`).toBeLessThan(8 * quarter + 200);
    }
  }, 120_000);

  it("masks the team's replies like the visitor's messages, not the assistant's answers", () => {
    const turns = [
      { role: "user", content: "I am mario.rossi@example.com", author_name: null },
      { role: "assistant", content: "Call the office on +39 06 1234 5678", author_name: null },
      { role: "assistant", content: "Anna here: we will write to mario.rossi@example.com, protocol 2024/0012345", author_name: "Anna" },
    ];
    expect(visitorTurns(on, turns).map((t) => t.content)).toEqual(["I am [email]", "Call the office on +39 06 1234 5678", "Anna here: we will write to [email], protocol 2024/0012345"]);
    expect(visitorTurns(off, turns)).toEqual(turns);
  });
});

describe("numbers in runs, lists and technical text", () => {
  const check = (cases: [string, string][], phones?: "formatted") => {
    for (const [text, out] of cases) expect(redactPii(text, { phones }), JSON.stringify(text)).toBe(out);
  };

  it("splits a run of more than 15 digits at spaces, '/' and '-', and masks the phone numbers in it whole", () => {
    check([
      ["3331234567/0612345678", "[phone]/[phone]"],
      ["3331234567-3337654321", "[phone]-[phone]"],
      ["numero 3331234567 0612345678", "numero [phone] [phone]"],
      ["333 1234567 333 7654321", "[phone] [phone]"],
      ["06 1234 5678 333 123 4567 2024", "[phone] [phone] 2024"],
      ["12 3331234567 0612345678", "12 [phone] [phone]"],
      ["+393331234567890123", "[phone]"],
      ["tel 1234 5678 9012 3456", "tel [phone]"],
      // After a reference word only the parts shaped like a phone number, and what a second look would mask.
      ["n. 12345678 - 3331234567", "n. 12345678 - [phone]"],
      ["pratica 12345678 3331234567", "pratica 12345678 [phone]"],
      ["pratica 3331234567-12345678", "pratica [phone]-12345678"],
      ["pratica 1234 5678 3331234567", "pratica [phone] [phone]"],
      ["2811 0612345678 ISBN 1234567 5678 87654321", "[phone] ISBN [phone] [phone]"],
      // Lines and brackets split a run as a second look would split it.
      ["5500 0000 0000\n(\n0039\n1234567\n)\n1", "[phone]\n(\n[phone]\n)\n1"],
    ]);
    // In page addresses and titles each part follows their rule: only numbers written like one.
    check(
      [
        ["Pratica 12345678 3331234567", "Pratica 12345678 3331234567"],
        ["Pratica 12345678 333 123 4567", "Pratica 12345678 [phone]"],
      ],
      "formatted",
    );
  });

  it("finds a card number anywhere in a run of digit groups, also over a line break, and leaves phone numbers to the phone check", () => {
    check([
      ["ordine 12345678 4111 1111 1111 1111", "ordine 12345678 [card]"],
      ["1 4111 1111 1111 1111", "1 [card]"],
      ["Rata 3 5500 0000 0000 0004", "Rata 3 [card]"],
      ["3331234567 4111 1111 1111 1111", "[phone] [card]"],
      ["3782 822463 10005 e 4111 1111 1111 1111", "[card] e [card]"],
      ["4111 1111\n1111 1111", "[card]"],
      ["5500 0000 0000\n0004", "[card]"],
      ["41111111\n11111111", "[card]"],
      // Luhn-valid runs made of phone numbers are phone numbers, with nothing left visible.
      ["333 1234567 333 7654321", "[phone] [phone]"],
      ["08.30 3331234567", "08.30 [phone]"],
      // One group alone is a card number only with 15-19 digits.
      ["ricevuta 2025110512345", "ricevuta 2025110512345"],
      ["378282246310005", "[card]"],
      // Dots join card groups only in a card's own grouping.
      ["4111.1111\n1111.1111", "[card]"],
      ["4111.111.111.111.111", "4111.111.111.111.111"],
    ]);
  });

  it("takes 39 and 0039 for the Italian country code", () => {
    check([
      ["il mio numero è 393331234567", "il mio numero è [phone]"],
      ["il mio numero è 00393331234567", "il mio numero è [phone]"],
      ["numero 0039061234567", "numero [phone]"],
    ]);
  });

  it("keeps amounts, IP addresses and version numbers", () => {
    const kept = [
      "€ 1.000-2.000",
      "€ 12.500 - 15.000",
      "1.000-2.000 euro",
      "1.000/2.000",
      "100.000-200.000 abitanti",
      "192.168.1.1",
      "10.0.0.0/24",
      "versione 10.0.26300.1234",
      "build 26100.2894",
      "Chrome 120.0.6099.109",
      "logo@2x.png",
      "icon@1.5x.webp",
    ];
    for (const text of kept) expect(redactPii(text), text).toBe(text);
    // One amount alone is not one next to a phone number; a phone number with dots is no version number.
    check([
      ["12.500 3331234567", "[phone]"],
      ["€ 12.500 3331234567", "€ 12.500 [phone]"],
      ["3331234567 12.500 €", "[phone] 12.500 €"],
      ["3331234567 12.500 euro", "[phone] 12.500 euro"],
      ["mario@[192.168.1.1]", "[email]"],
      ["Chrome 120.0.6099.109 3331234567", "Chrome 120.0.6099.109 [phone]"],
      ["333.1.234.567", "[phone]"],
    ]);
  });

  it("lets the word nearest a number decide, also for the rest of a list", () => {
    const kept = [
      "Il mio contatto per la pratica 12345678",
      "chiamami, ordine 12345678",
      "pratiche 12345678, 87654321",
      "fatture 12345678 e 87654321",
      "ordini 12345678; 87654321",
      "protocolli 12345678, 87654321",
      "pratiche 12345678, 23456789, 34567890 e, 87654321",
    ];
    for (const text of kept) expect(redactPii(text), text).toBe(text);
    check([
      ["pratica n. 12345678 rilasciata 87654321", "pratica n. 12345678 rilasciata [phone]"],
      ["pratica 12345678, cellulare 87654321", "pratica 12345678, cellulare [phone]"],
    ]);
  });

  it("keeps years next to a number, and what is too short for one once they are left out", () => {
    check([
      ["+39 333 1234567 2024", "[phone] 2024"],
      // Too short without the year: the year is part of the number.
      ["+39 06 1234 2024", "[phone]"],
      ["dal 2024 1234567", "dal 2024 1234567"],
      ["prot. 2024 0012345", "prot. 2024 0012345"],
      ["pratica 12345 2024", "pratica 12345 2024"],
      ["06 1234 5678/2024", "[phone]/2024"],
    ]);
  });

  it("keeps serial, part, lot, asset, model and version numbers after their word, and masks phone numbers next to them", () => {
    const kept = [
      "serial number 1234-5678-9012",
      "P/N 1234 5678 90",
      "part number 12345678901",
      "codice articolo 12345678",
      "lotto 2024 1234 5678",
      "batch 12345678 87654321",
      "asset 12345678",
      "cespite 0012345678",
      "inventario 12345678",
      "firmware 1.2.12345678",
      "modello 12345678",
      "numero di serie 12345678",
      "Seriennummer 12345678",
      "incident 12345678",
      "S/N 3331 234 567",
    ];
    for (const text of kept) expect(redactPii(text), text).toBe(text);
    check([
      ["S/N 3331234567", "S/N [phone]"],
      // A number that passes the card check is masked after any word.
      ["S/N 4111111111111111", "S/N [card]"],
      ["seriale 4111 1111 1111 1111", "seriale [card]"],
      ["S/N 12345678 4111 1111 1111 1111", "S/N 12345678 [card]"],
      ["S/N 333 123 4567", "S/N [phone]"],
      ["seriale 0612345678", "seriale [phone]"],
      ["asset 12345678, telefono assistenza 3331234567", "asset 12345678, telefono assistenza [phone]"],
      ["telefono assistenza 3331234567 asset 12345678", "telefono assistenza [phone] asset 12345678"],
      ["lotto 12345678 tel 0612345678", "lotto 12345678 tel [phone]"],
    ]);
  });

  it("masks a phone number after a short number that follows a technical or reference word", () => {
    check([
      ["modello 730 3479876543", "modello 730 [phone]"],
      ["Info modello 730 3479876543", "Info modello 730 [phone]"],
      ["modello 730 347 9876543", "modello 730 [phone]"],
      ["modello 730 06 98765432", "modello 730 [phone]"],
      ["modello 730 - 3479876543", "modello 730 - [phone]"],
      ["modello 730-3479876543", "modello 730-[phone]"],
      ["modello 730 /3479876543", "modello 730 /[phone]"],
      ["modello 730 (06) 98765432", "modello 730 [phone]"],
      ["modello 730\n3479876543", "modello 730\n[phone]"],
      ["modello 730 0039 347 9876543", "modello 730 [phone]"],
      ["versione 2 3479876543", "versione 2 [phone]"],
      ["issue 12 3479876543", "issue 12 [phone]"],
      ["seriale 1234 3479876543", "seriale 1234 [phone]"],
      ["lotto 7 06 9876 5432", "lotto 7 [phone]"],
      ["S/N 1.000 06 9876 5432", "S/N 1.000 [phone]"],
      ["rev. 2 0698765432", "rev. 2 [phone]"],
      ["pratica 730 3479876543", "pratica 730 [phone]"],
      // No phone number at the end: kept as before.
      ["modello 730 12345678", "modello 730 12345678"],
      ["P/N 1234 5678 90", "P/N 1234 5678 90"],
    ]);
  });

  it("masks international numbers after 'numero', and numbers glued to a short word or a year", () => {
    check([
      ["il mio numero è 0041791234567", "il mio numero è [phone]"],
      ["al n. 0041791234567", "al n. [phone]"],
      ["mio numero 447911123456", "mio numero [phone]"],
      ["numero 0041791234567", "numero [phone]"],
      ["n. 0041791234567", "n. [phone]"],
      // Codes after their own word stay.
      ["PDR 00881234567890", "PDR 00881234567890"],
      ["al numero di pratica 12345678", "al numero di pratica 12345678"],
      ["al3331234567", "al[phone]"],
      ["nr3331234567", "nr[phone]"],
      ["WA3331234567", "WA[phone]"],
      ["nr12345678", "nr12345678"],
      ["AB12345678", "AB12345678"],
      ["3331234567/2024", "[phone]/2024"],
      ["incident 3479876543/2024", "incident [phone]/2024"],
      ["12345/2024", "12345/2024"],
      ["contoIT60X0542811101000000123456", "conto[iban]"],
      // A reference word more than three words back does not count.
      ["una pratica che ho aperto ieri mattina 12345678", "una pratica che ho aperto ieri mattina [phone]"],
      // Card groups over more than one line break are no card; one group of 15-19 digits is a card alone.
      ["4111\n1111\n1111\n1111", "4111\n1111\n1111\n1111"],
      ["19 378282246310005", "19 [card]"],
    ]);
  });

  it("keeps codes with letters glued to digits, and masks phone numbers after 'matricola'", () => {
    const kept = [
      "Smart CIG ZA03123456 per la fornitura",
      "CIG: ZB0612345678",
      "tessera n. AT0612345678",
      "protocollo P0612345678",
      "codice cliente CL3331234567",
      "ID06123456",
      "abc3331234567",
      "id utente u3331234567",
      "protocollo nr0612345678",
      "protocollo num0612345678",
      "al12345678",
      "FAN3331234567",
      "pratica AL3331234567",
    ];
    for (const text of kept) expect(redactPii(text), text).toBe(text);
    check([
      ["chiamami al3331234567", "chiamami al[phone]"],
      ["chiamami al12345678", "chiamami al[phone]"],
      ["AL3331234567", "AL[phone]"],
      ["allo0612345678", "allo[phone]"],
      ["pratica al+393331234567", "pratica al[phone]"],
      ["matricola +39 333 1234567", "matricola [phone]"],
      ["matricola 4111111111111111", "matricola [card]"],
      ["matricola 0612345678, tel 0698765432", "matricola [phone], tel [phone]"],
      // A matricola shaped like a phone number is masked, and so is a phone number after a matricola.
      ["matricola INPS 0612345678", "matricola INPS [phone]"],
      ["matricola 1234567890 e 0987654321", "matricola 1234567890 e [phone]"],
      ["matricola 123 3331234567", "matricola 123 [phone]"],
      ["matricola 1234567\n3331234567", "matricola 1234567\n[phone]"],
      ["matricola 123, 3331234567", "matricola 123, [phone]"],
      ["matricola 12345 e 3331234567", "matricola 12345 e [phone]"],
      ["Matricola: 12345678; 0039 347 9876543", "Matricola: 12345678; [phone]"],
    ]);
  });

  it("takes only the first number after 'matricola' for the matricola, and looks at the next one on its own", () => {
    const kept = [
      "matricola 12345678",
      "matricola 1234567890",
      "matricola 12345678 del 01/08/2026",
      "matricola 12345678 12/2024",
      "matricola al3331234567",
      // A plural names a list.
      "matricole 12345678, 87654321",
    ];
    for (const text of kept) expect(redactPii(text), text).toBe(text);
    check([
      ["matricola 12345678 87654321", "matricola 12345678 [phone]"],
      ["matricola 12345678, 87654321", "matricola 12345678, [phone]"],
      ["matricola 12345678 e 87654321", "matricola 12345678 e [phone]"],
      ["Matricola INPS 1234567890 87654321", "Matricola INPS 1234567890 [phone]"],
      ["matricola 12345678 0041791234567", "matricola 12345678 [phone]"],
      ["matricola 12345678 333 1234567", "matricola 12345678 [phone]"],
      ["matricola 12345678 333.123.4567", "matricola 12345678 [phone]"],
      ["matricola 12345678 +39 333 1234567", "matricola 12345678 [phone]"],
      ["matricola 12345678 06 12345678", "matricola 12345678 [phone]"],
      ["matricola 12345678 87654321 0612345678", "matricola 12345678 [phone] [phone]"],
      // A matricola shaped like a phone number stays masked.
      ["matricola 0612345678 87654321", "matricola [phone] [phone]"],
      ["matricola 3331234567 3479876543", "matricola [phone] [phone]"],
      // What 1.0.42 masked after a matricola stays masked: here the matricola with the "0039" after it.
      ["matricola 12345678 0039 333 1234567", "matricola [phone]"],
      ["matricola.+39.3331234567.12.0612345678.00184.12345678", "matricola.[phone]"],
    ]);
  });

  it("masks twice the same as once after 'matricola', when the first number stays and a later one is masked", () => {
    const cases: [string, "formatted"?][] = [
      ["matricola/00184/00184/0041791234567"],
      ["matricola 00184 0039 87654321 2024 12"],
      ["matricola/01/08/2026/1234567/0041791234567/2024"],
      ["matricola/87654321/0039/0041791234567/333/modello/3"],
      ["matricola 12 3331234567 2024 0041791234567 codice", "formatted"],
      ["€ € 123 matricola 3 87654321 0041791234567", "formatted"],
    ];
    for (const [text, phones] of cases) {
      const once = redactPii(text, { phones });
      expect(once, text).toContain("[phone]");
      expect(redactPii(once, { phones }), text).toBe(once);
    }
  });

  it("masks phone numbers written in groups next to short numbers in page addresses and titles too", () => {
    check(
      [
        ["matricola 12345678 333 1234567", "matricola 12345678 [phone]"],
        ["matricola 3479876543 12 06 12345678", "matricola [phone]"],
        ["tel.matricola.2.3331234567", "tel.matricola.[phone]"],
        [", ticket 333 3331234567 06", ", ticket [phone]"],
        ["versione 2 347 9876543 3", "versione 2 [phone] 3"],
        ["modello 730/347 9876543", "modello 730/[phone]"],
        ["al333 1234567/2024", "al[phone]/2024"],
        // A bare number there is an id.
        ["modello 730/3479876543", "modello 730/3479876543"],
      ],
      "formatted",
    );
  });

  it("masks a phone number glued to a short word also when a year or another number follows", () => {
    for (const text of ["al12345678/2024", "pratica al3331234567/2024"]) expect(redactPii(text), text).toBe(text);
    check([
      ["al3331234567/2024", "al[phone]/2024"],
      ["al333 1234567/2024", "al[phone]/2024"],
      ["al333.123.4567/2024", "al[phone]/2024"],
      ["al3331234567 2024", "al[phone] 2024"],
      ["al+39 3331234567/2024", "al[phone]/2024"],
      ["al00393331234567/2024", "al[phone]/2024"],
      ["al06 12345678/2024", "al[phone]/2024"],
      ["alla0612345678/2024", "alla[phone]/2024"],
      ["al3331234567 12345678", "al[phone] [phone]"],
      // A code glued to a short word stays; a number after it is looked at on its own.
      ["nr12345678 3331234567", "nr12345678 [phone]"],
    ]);
  });

  it("masks a phone number between short numbers after a technical or reference word", () => {
    for (const text of ["versione 2 12345678 3", "versione 2 3 4", "versione 2.3.4"]) expect(redactPii(text), text).toBe(text);
    check([
      ["versione 2 3479876543 3", "versione 2 [phone] 3"],
      ["versione 2 347 9876543 3", "versione 2 [phone] 3"],
      ["versione 2 347.987.6543 3", "versione 2 [phone] 3"],
      ["versione 2 0039 3479876543 3", "versione 2 [phone] 3"],
      ["versione 3479876543 3", "versione [phone] 3"],
      ["release 1 2 3479876543 3 4", "release 1 2 [phone] 3 4"],
      ["seriale 1234 3479876543 12", "seriale 1234 [phone] 12"],
      ["pratica 12 3479876543 3", "pratica 12 [phone] 3"],
      // After "+" a number runs to the end, and a landline can have 6 to 11 digits: the last digit goes with it.
      ["versione 2 +39 3479876543 3", "versione 2 [phone]"],
      ["versione 2 06 12345678 3", "versione 2 [phone]"],
    ]);
  });

  it("masks a phone number after a short number and '/' or '.' that follows a technical or reference word", () => {
    for (const text of ["modello 730/2024", "modello 730/12345678", "modello 730.12345678"]) expect(redactPii(text), text).toBe(text);
    check([
      ["modello 730/3479876543", "modello 730/[phone]"],
      ["modello 730.3479876543", "modello 730.[phone]"],
      ["modello 730/347 9876543", "modello 730/[phone]"],
      ["modello 730/347.987.6543", "modello 730/[phone]"],
      ["modello 730/+39 3479876543", "modello 730/[phone]"],
      ["modello 730/0039 3479876543", "modello 730/[phone]"],
      ["modello 730/06 12345678", "modello 730/[phone]"],
      ["modello 730/0612345678", "modello 730/[phone]"],
      ["pratica 730/3479876543", "pratica 730/[phone]"],
    ]);
  });

  it("keeps references, dates, years, amounts, addresses and versions that are not phone numbers", () => {
    const kept = [
      "prot. n. 12345/2024",
      "01/08/2026",
      "2026-01-15",
      "2023-2024",
      "€ 1.234,56",
      "CAP 00184",
      "Via Roma 123, 00184 Roma",
      "Via Garibaldi 25/A, 20121 Milano",
      "Piazza Duomo 1 - 20121 Milano",
      "modello 730/2024",
      "versione 2.3.4",
      "pratica 12345678",
      "pratica n. 12345678 87654321",
      "ticket 87654321",
      "ticket #12345678",
      "ordine 405-1234567-1234567",
    ];
    for (const text of kept) expect(redactPii(text), text).toBe(text);
    // An IBAN is masked as an IBAN, never as a phone number.
    check([
      ["IBAN IT60 X054 2811 1010 0000 0123 456", "IBAN [iban]"],
      ["IT60X0542811101000000123456", "[iban]"],
      ["modello 730 IT60X0542811101000000123456", "modello 730 [iban]"],
    ]);
  });

  it("keeps check-digit codes their own way", () => {
    check([
      ["ISBN 0–306–40615–2", "ISBN 0–306–40615–2"],
      ["IT-12345678903", "[vat]"],
      // IBAN-shaped and mod-97 valid, but with too few digits for an IBAN.
      ["Codice GB47ABCDEFGHIJKLMNOP12", "Codice GB47ABCDEFGHIJKLMNOP12"],
    ]);
    check([["Profilo +393331234567", "Profilo [phone]"]], "formatted");
  });
});

describe("masking: reviewed corpus and properties", () => {
  type Case = [source: string, fn: string, args: unknown[], output: unknown];
  const corpus = JSON.parse(readFileSync(new URL("./fixtures/maskingCorpus.json", import.meta.url), "utf8")) as { cases: Case[] };
  const functions: Record<string, (...args: never[]) => unknown> = { redactPii, piiPlaceholderIn, pageForModel, filesForModel, forModel, visitorText, visitorTurns, placeholdersGiven };

  it("gives every input from the reviews its reviewed output", () => {
    expect(corpus.cases.length).toBeGreaterThan(1_000);
    const wrong = corpus.cases.flatMap(([source, fn, args, want]) => {
      const got = functions[fn]!(...(structuredClone(args) as never[])) ?? null;
      return JSON.stringify(got) === JSON.stringify(want) ? [] : [{ source, fn, args, want, got }];
    });
    expect(wrong).toEqual([]);
  });

  // Random mixes from a fixed seed, so a failure can be replayed.
  const NUMBERS = [
    ...["pratica", "pratiche", "n.", "tel", "telefono", "S/N", "versione", "asset", "codice", "chiamami", "e", ",", "€", "euro", "ISBN"],
    ...["12345678", "87654321", "3331234567", "0612345678", "393331234567", "2024", "05/11/2024", "08.30", "1.000", "2.000", "12.345.678", "192.168.1.1", "10.0.26300.1234"],
    ...["4111 1111 1111 1111", "4111111111111111", "5500 0000 0000", "0004", "3782 822463 10005", "333", "1234567", "06", "1234", "5678", "12", "1"],
    ...["0039", "+39", "(", ")", "-", "/", " ", "\n", "\t", ".", "IT60", "X054", "2811", "IT-12345678903", "RSSMRA80A01H501U", "mario.rossi@example.com"],
    ...["logo@2x.png", "[phone]", "[card]", "[email]", "978-88-04-12345-6", "0–306–40615–2", "matricola", "modello", "730", "3479876543", "al", "nr"],
  ];
  const TEXT = ["a", "è", "é", "😀", "\r\n", "\n", " ", " ", " ", "ﬁ", "①", "²", "ｶ", "Ａ", "—", "​", "­", ",", ";", "!", "«", "»", "'", "ß", "x", "–", "."];
  const DETAILS = [
    ...["mario.rossi@example.com", "RSSMRA80A01H501U", "IT60 X054 2811 1010 0000 0123 456", "12345678903", "4111 1111 1111 1111", "+39 333 123 4567"],
    ...["333 123 4567", "ｍａｒｉｏ＠ｅｘａｍｐｌｅ．ｃｏｍ", "5500 0000 0000\n0004", "3331234567/0612345678", "tel 0612345678"],
  ];
  function* mixes(count: number): Generator<[text: string, phones?: "formatted"]> {
    let seed = 20261203;
    const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)]!;
    const text = (n: number) => Array.from({ length: n }, () => pick(TEXT)).join("");
    for (let i = 0; i < count; i++) {
      const numbers = Array.from({ length: 2 + Math.floor(random() * 9) }, () => pick(NUMBERS)).join(pick([" ", "", ", ", "\n"]));
      yield [numbers, random() < 0.2 ? "formatted" : undefined];
      yield [`${text(Math.floor(random() * 12))} ${pick(DETAILS)} ${text(Math.floor(random() * 12))}`];
    }
  }
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const PLACEHOLDER = new RegExp(`(${Object.values(PII_PLACEHOLDERS).map(escape).join("|")})`);

  it("masks twice the same as once, on 50,000 mixes of numbers, words and details", () => {
    const changed: string[] = [];
    for (const [text, phones] of mixes(25_000)) {
      const once = redactPii(text, { phones });
      if (redactPii(once, { phones }) !== once) changed.push(text);
    }
    expect(changed).toEqual([]);
  });

  it("keeps the text byte for byte outside what it masks, on 50,000 mixes", () => {
    const changed: string[] = [];
    for (const [text, phones] of mixes(25_000)) {
      // The output is the input with some parts replaced by placeholders.
      const pattern = redactPii(text, { phones })
        .split(PLACEHOLDER)
        .map((piece, i) => (i % 2 ? "[\\s\\S]+?" : escape(piece)))
        .join("");
      if (!new RegExp(`^${pattern}$`).test(text)) changed.push(text);
    }
    expect(changed).toEqual([]);
  });
});

describe("prompt builder input", () => {
  it("takes only text that went through visitorText", () => {
    // test/fixtures/maskedPrompt.ts passes raw text with @ts-expect-error: tsc fails if raw text is ever accepted.
    const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
    const project = fileURLToPath(new URL("./fixtures/tsconfig.masking.json", import.meta.url));
    const r = spawnSync(process.execPath, [tsc, "-p", project], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  }, 60_000);
});

/** Records every request; answers with an office number, or calls the page tool `read_form` or `fill_form` when offered. */
class Recorder implements ChatModel {
  readonly id = "rec";
  readonly provider = "test";
  readonly model = "rec";
  readonly seen: ChatRequest[] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.seen.push(req);
    const last = req.messages.at(-1);
    const offered = (name: string) => req.tools?.some((t) => t.name === name);
    if (last?.role === "tool") yield { type: "text", text: `Done: ${last.results.map((r) => r.content).join(" | ")}` };
    else if (offered("read_form")) yield { type: "tool_call", call: { id: `call_${this.seen.length}`, name: "read_form", input: {} } };
    else if (offered("fill_form")) yield { type: "tool_call", call: { id: `call_${this.seen.length}`, name: "fill_form", input: { note: "Use the [phone] button" } } };
    else yield { type: "text", text: "Ufficio: +39 06 1234 5678" };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("masking in runs (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let tenantId: string;
  let adminKey: string;
  const rec = new Recorder();

  const req = (method: string, path: string, o: { token?: string; body?: unknown; origin?: string | null } = {}) =>
    app.request(path, {
      method,
      headers: {
        ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }),
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status: number) => {
    const r = await res;
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body: unknown, status: number) => json(req(method, `/v1/admin${path}`, { token: adminKey, body, origin: null }), status);
  const event = async (runId: string, type: string, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      const [row] = await sql<{ data: Record<string, any> }[]>`SELECT data FROM run_events WHERE run_id = ${runId} AND type = ${type} ORDER BY seq LIMIT 1`;
      if (row) return row.data;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`no ${type} for ${runId}: ${JSON.stringify(await sql`SELECT type, data FROM run_events WHERE run_id = ${runId} ORDER BY seq`)}`);
  };
  const conversation = async (token: string) => (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  /** A widget for a new assistant, and a visitor's conversation on it (signed in as `user` when given). */
  const visitor = async (name: string, assistant: Record<string, unknown>, user?: string) => {
    const a = await admin("POST", "/assistants", { name, modelAlias: "rec", ...assistant }, 201);
    const features = { feedback: true, sources: true, history: true, voice: false, attachments: true, helpCenter: false };
    const w = await admin("POST", "/widgets", { assistantId: a.id, name, allowedOrigins: [ORIGIN], features }, 201);
    const anonymousId = `masking-${name.toLowerCase().replace(/\W/g, "")}-abcdefghijklmnop`;
    const userToken = user
      ? await new SignJWT({ name: user }).setProtectedHeader({ alg: "HS256" }).setSubject(user).setIssuedAt().setExpirationTime("5m").sign(new TextEncoder().encode(w.identitySecret))
      : undefined;
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId: w.widget.id, ...(userToken ? { userToken } : { anonymousId }) } }), 201)).token as string;
    return { assistantId: a.id as string, token, conv: await conversation(token) };
  };
  const ask = async (token: string, conv: string, body: Record<string, unknown>) =>
    (await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body }), 202)).run.id as string;

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    // The same model answers and does the helper calls (query rewriting, suggestions, summaries).
    models.register(rec, ["rec", "fast"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    tenantId = await createTenant(sql, "Masking");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(5000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("gives models no detail from the page, older files or the team once masking is on", async () => {
    const src = await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Carta d'identità", content: "Ufficio anagrafe, telefono +39 06 1234 5678: la carta d'identità si richiede su appuntamento." }, 200);
    const handoff = { enabled: true, message: "Il team ti risponderà qui.", url: null, label: null };
    const v = await visitor("Pratiche", { sourceIds: [src.id], queryRewrite: true, followUps: true, handoff, redactPii: false });

    // Before masking was turned on: a file read as it was, and a reply from the team that repeats the visitor's details.
    const file = await createAttachment(sql, {
      tenantId,
      conversationId: v.conv,
      mediaType: "text/plain",
      name: "Pratica RSSMRA80A01H501U di mario.rossi@example.com",
      data: Buffer.from("Richiedente: mario.rossi@example.com, tel 333 1234567"),
      text: "Richiedente: mario.rossi@example.com, tel 333 1234567",
    });
    await event(await ask(v.token, v.conv, { content: "Ecco la mia pratica", attachmentIds: [file.id] }), "run.completed");
    await insertMessage(sql, { tenantId, conversationId: v.conv, role: "assistant", content: "Gentile Mario, scriveremo a mario.rossi@example.com o al 333 1234567.", status: "complete", authorName: "Anna" });
    await admin("PATCH", `/assistants/${v.assistantId}`, { redactPii: true }, 200);

    const from = rec.seen.length;
    const context = { url: `${ORIGIN}/pratiche/mario.rossi@example.com`, title: "Pratica di mario.rossi@example.com", attributes: { email: "mario.rossi@example.com" } };
    await event(await ask(v.token, v.conv, { content: "E adesso cosa devo fare?", context }), "run.completed");
    const run = rec.seen.slice(from);
    const all = run.map((r) => JSON.stringify(r));
    // Query rewriting, the answer, suggestions: the rewritten query («Ufficio: +39 06 1234 5678») finds the passage.
    const [searched] = await sql<{ source_count: number }[]>`SELECT source_count FROM runs WHERE conversation_id = ${v.conv} ORDER BY created_at DESC LIMIT 1`;
    expect(searched!.source_count).toBeGreaterThan(0);
    expect(all.length).toBeGreaterThanOrEqual(3);
    expect(run.some((r) => (r.system ?? "").startsWith("You suggest follow-up"))).toBe(true);
    for (const r of all) expect(r).not.toMatch(PERSONAL);
    const answer = run.find((r) => JSON.stringify(r.messages).includes("<page_context>"))!;
    const prompt = JSON.stringify(answer.messages);
    expect(prompt).toContain(`url: ${ORIGIN}/pratiche/[email]`);
    expect(prompt).toContain("title: Pratica di [email]");
    expect(prompt).toContain("email: [email]");
    expect(prompt).toContain('<file name=\\"Pratica [tax id] di [email]\\"');
    expect(prompt).toContain('[The user attached \\"Pratica [tax id] di [email]\\"');
    expect(prompt).toContain("Richiedente: [email], tel [phone]");
    expect(prompt).toContain("wrote:] Gentile Mario, scriveremo a [email] o al [phone].");
    // The assistant's own earlier answer is kept as it was.
    expect(prompt).toContain("Ufficio: +39 06 1234 5678");

    // A reply draft and the handoff summary see the team's replies masked too.
    let n = rec.seen.length;
    await admin("POST", `/conversations/${v.conv}/draft`, {}, 200);
    const draft = rec.seen.slice(n).map((r) => JSON.stringify(r));
    expect(draft).toHaveLength(1);
    expect(draft[0]).not.toMatch(PERSONAL);
    expect(draft[0]).toContain("Team (Anna): Gentile Mario, scriveremo a [email] o al [phone].");
    n = rec.seen.length;
    await json(req("POST", `/v1/conversations/${v.conv}/handoff`, { token: v.token, body: {} }), 200);
    const summary = rec.seen.slice(n).map((r) => JSON.stringify(r));
    expect(summary).toHaveLength(1);
    expect(summary[0]).toContain("Summarize a support conversation");
    expect(summary[0]).not.toMatch(PERSONAL);
  });

  it("refuses page tools with a placeholder only when masking ran", async () => {
    const v = await visitor("Modulo", { redactPii: false, clientTools: true, followUps: false });
    const clientTools = [{ name: "fill_form", description: "Fill in the form on the page", parameters: { type: "object", properties: { note: { type: "string" } } } }];

    // Without masking "[phone]" is ordinary text: the page gets the call.
    const plain = await ask(v.token, v.conv, { content: "Compila il modulo", clientTools });
    const asked = await event(plain, "tool.input_required");
    expect(asked.input).toEqual({ note: "Use the [phone] button" });
    await json(req("POST", `/v1/runs/${plain}/tool-results`, { token: v.token, body: { callId: asked.callId, output: "filled" } }), 204);
    expect((await event(plain, "message.completed")).message.content).toBe("Done: filled");
    await event(plain, "run.completed");

    await admin("PATCH", `/assistants/${v.assistantId}`, { redactPii: true }, 200);
    const masked = await ask(v.token, v.conv, { content: "Compila di nuovo il modulo", clientTools });
    expect((await event(masked, "message.completed")).message.content).toMatch(/^Done: Not done: the arguments contain \[phone\].*hidden for privacy/s);
    await event(masked, "run.completed");
    expect((await sql`SELECT 1 FROM run_events WHERE run_id = ${masked} AND type = 'tool.input_required'`).length).toBe(0);
  });

  it("still refuses page tools with a placeholder after masking is turned off, while the conversation holds one", async () => {
    const v = await visitor("Modulo dopo", { redactPii: true, clientTools: true, followUps: false });
    const clientTools = [{ name: "fill_form", description: "Fill in the form on the page", parameters: { type: "object", properties: { note: { type: "string" } } } }];
    // Stored masked: the history keeps "[email]".
    await event(await ask(v.token, v.conv, { content: "La mia email è mario.rossi@example.com" }), "run.completed");
    await admin("PATCH", `/assistants/${v.assistantId}`, { redactPii: false }, 200);

    const from = rec.seen.length;
    const run = await ask(v.token, v.conv, { content: "Compila il modulo", clientTools });
    expect((await event(run, "message.completed")).message.content).toMatch(/^Done: Not done: the arguments contain \[phone\]/);
    await event(run, "run.completed");
    expect((await sql`SELECT 1 FROM run_events WHERE run_id = ${run} AND type = 'tool.input_required'`).length).toBe(0);
    // The model is still told what placeholders are.
    expect(rec.seen.slice(from).find((r) => r.tools?.length)!.system).toContain("placeholders such as [email]");
  });

  it("masks what a page tool returns when masking is on", async () => {
    const v = await visitor("Lettura", { redactPii: true, clientTools: true, followUps: false });
    const clientTools = [{ name: "read_form", description: "Read the form on the page", parameters: { type: "object", properties: {} } }];
    const typed = { email: "mario.rossi@example.com", cf: "RSSMRA80A01H501U" };
    const read = async () => {
      const run = await ask(v.token, v.conv, { content: "Leggi il modulo", clientTools });
      const asked = await event(run, "tool.input_required");
      await json(req("POST", `/v1/runs/${run}/tool-results`, { token: v.token, body: { callId: asked.callId, output: typed } }), 204);
      const content = (await event(run, "message.completed")).message.content as string;
      await event(run, "run.completed");
      return content;
    };
    const from = rec.seen.length;
    // The page runs in the visitor's browser: what it returns (here, what they typed) is visitor data.
    const masked = await read();
    expect(masked).toContain('"email":"[email]"');
    expect(masked).toContain('"cf":"[tax id]"');
    for (const r of rec.seen.slice(from)) expect(JSON.stringify(r.messages)).not.toMatch(PERSONAL);
    await admin("PATCH", `/assistants/${v.assistantId}`, { redactPii: false }, 200);
    expect(await read()).toContain(`"email":"${typed.email}"`);
  });

  it("refuses page tools with a placeholder when the page, a file or memory holds one, also with masking off", async () => {
    const clientTools = [{ name: "fill_form", description: "Fill in the form on the page", parameters: { type: "object", properties: { note: { type: "string" } } } }];
    const refused = async (run: string) => {
      expect((await event(run, "message.completed")).message.content).toMatch(/^Done: Not done: the arguments contain \[phone\]/);
      await event(run, "run.completed");
      expect((await sql`SELECT 1 FROM run_events WHERE run_id = ${run} AND type = 'tool.input_required'`).length).toBe(0);
    };
    const v = await visitor("Modulo pagina", { redactPii: false, clientTools: true, followUps: false });
    // The page title, as an earlier masking left it.
    await refused(await ask(v.token, v.conv, { content: "Compila il modulo", clientTools, context: { url: `${ORIGIN}/pratiche`, title: "Pratica di [email]" } }));
    // A file read while masking was on.
    const conv = await conversation(v.token);
    const file = await createAttachment(sql, { tenantId, conversationId: conv, mediaType: "text/plain", name: "pratica.txt", data: Buffer.from("x"), text: "Richiedente: [email]" });
    await refused(await ask(v.token, conv, { content: "Compila il modulo", clientTools, attachmentIds: [file.id] }));
    // A memory fact saved while masking was on.
    const m = await visitor("Modulo memoria", { redactPii: false, clientTools: true, followUps: false, memory: true }, "citizen-7");
    await addMemory(sql, { tenantId, subjectId: "user:citizen-7", content: "Email: [email]", conversationId: null });
    await refused(await ask(m.token, m.conv, { content: "Compila il modulo", clientTools }));
  });

  it("tells the model about placeholders in one-off answers when the history holds one, also with masking off", async () => {
    const a = await admin("POST", "/assistants", { name: "Anteprima", modelAlias: "rec", redactPii: false, followUps: false }, 201);
    const assistant = (await getAssistant(sql, tenantId, a.id))!;
    const system = async (history: { role: "user" | "assistant"; content: string }[]) => {
      const from = rec.seen.length;
      await answerOnce({ sql, models: s.models, log: s.log }, { tenantId, assistant, question: "E adesso?", access: ["public"], history });
      return rec.seen.slice(from).map((r) => r.system ?? "").join("\n");
    };
    expect(await system([{ role: "user", content: "La mia email è [email]" }])).toContain("placeholders such as [email]");
    expect(await system([{ role: "user", content: "Buongiorno" }])).not.toContain("placeholders such as [email]");
  });

  it("masks stored questions for topic analysis once masking is on", async () => {
    const v = await visitor("Domande", { redactPii: false, followUps: false });
    await event(await ask(v.token, v.conv, { content: "Sono mario.rossi@example.com, come rinnovo la carta d'identità?" }), "run.completed");
    await admin("PATCH", `/assistants/${v.assistantId}`, { redactPii: true }, 200);
    const report = { tenant_id: tenantId, assistant_id: v.assistantId, period_from: new Date(Date.now() - 3_600_000), period_to: new Date(Date.now() + 3_600_000) };
    const { questions } = await collectQuestions(sql, report as unknown as Parameters<typeof collectQuestions>[1], s.models);
    expect(questions.map((q) => q.text)).toEqual(["Sono [email], come rinnovo la carta d'identità?"]);
  });

  it("gives the evaluation judge the question masked", async () => {
    const v = await visitor("Valutazione", { redactPii: true, followUps: false });
    const suite = await admin("POST", "/evals", { name: "Privacy", assistantId: v.assistantId }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Sono mario.rossi@example.com: dove rinnovo la carta d'identità?", expectedAnswer: "All'anagrafe." }] }, 201);
    const from = rec.seen.length;
    await admin("POST", `/evals/${suite.id}/runs`, { judge: true }, 202);
    const worker = new JobWorker(sql, s.log, { run_eval: (job) => runEvalJob({ sql, models: s.models, log: s.log }, job) });
    while (await worker.tick(["run_eval"])) {}
    const judge = rec.seen.slice(from).map((r) => JSON.stringify(r)).filter((r) => r.includes("<reference>"));
    expect(judge).toHaveLength(1);
    expect(judge[0]).toContain("Sono [email]: dove rinnovo");
    expect(judge[0]).not.toMatch(PERSONAL);
  });

  it("gives search models the console's test query masked", async () => {
    const src = await admin("POST", "/sources", { name: "Anagrafe", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Residenza", content: "La residenza si chiede all'anagrafe." }, 200);
    const a = await admin("POST", "/assistants", { name: "Ricerca", modelAlias: "rec", sourceIds: [src.id], redactPii: true }, 201);
    const embedded: string[] = [];
    const embeddings: EmbeddingModel = {
      id: "emb",
      model: "emb",
      baseUrl: "http://127.0.0.1:9/v1",
      async embed(texts) {
        embedded.push(...texts);
        return texts.map(() => [0.1, 0.2, 0.3]);
      },
    };
    const before = s.models.embeddings;
    Object.assign(s.models, { embeddings });
    try {
      await admin("GET", `/assistants/${a.id}/search?q=${encodeURIComponent("residenza per mario.rossi@example.com")}`, undefined, 200);
    } finally {
      Object.assign(s.models, { embeddings: before });
    }
    expect(embedded).toEqual(["residenza per [email]"]);
  });
});
