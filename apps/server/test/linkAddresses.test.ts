/**
 * Link addresses in passages (`[text](https://…)`, as the page reader writes links) are not words a passage is
 * found by: neither in its search text nor in the check that a keyword match covers the question. And an answer
 * that only quotes passages never cuts a link in two.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { passageMatch } from "../src/knowledge/relevance.js";
import { asksFor, nearDuplicate, retrieve, shingles } from "../src/knowledge/retrieve.js";
import { queryTokens, toSearchText } from "../src/knowledge/tokenize.js";
import { createLogger } from "../src/lib/log.js";
import { ExtractiveChat } from "../src/models/extractive.js";
import type { ChatRequest } from "../src/models/types.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger("silent");

describe.skipIf(!DB)("link addresses in keyword search (postgres)", () => {
  let sql: Sql;

  beforeAll(async () => {
    sql = createSql(DB!, 3);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("does not let a link's address make a weak keyword match cover the question", async () => {
    const tenantId = await createTenant(sql, "Comune");
    const src = await createSource(sql, tenantId, { name: "Pagine", type: "manual", url: null, access: ["public"], maxPages: 100 });
    const deps = { sql, log, embeddings: null };
    const target = { id: src.id, tenant_id: tenantId, access: ["public"] };
    // One word of the question in the text, the others only in a link's address.
    await upsertDocument(deps, target, {
      externalId: "avviso",
      title: "Avviso",
      url: null,
      content: "Il modulo si scarica [qui](https://www.comune.example.it/tributi/rimborso-imposte-modulo).",
    });
    await upsertDocument(deps, target, {
      externalId: "rimborsi",
      title: "Rimborso delle imposte",
      url: null,
      content: "L'ufficio Tributi rimborsa le imposte pagate in più: si chiede con il modulo di rimborso.",
    });
    const found = await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds: [src.id], access: ["public"], query: "rimborso imposte tributi modulo" });
    expect(found.map((p) => p.title)).toEqual(["Rimborso delle imposte"]);
  });
});

describe("words of passages", () => {
  const passage = (content: string, title = "Ufficio Tributi") => ({ title, heading: `${title} › Contatti`, content, verified: false });

  it("leaves a link's web address out of every rule that compares words", () => {
    // Relevance (the quotes' floor): the address names the office asked about; the text does not.
    const link = "Per i certificati rivolgersi allo [sportello](https://www.comune.example.it/amministrazione/uffici/anagrafe/orari-di-apertura).";
    expect(passageMatch("orari ufficio anagrafe", passage(link), null).topic).toBe(passageMatch("orari ufficio anagrafe", passage("Per i certificati rivolgersi allo [sportello]."), null).topic);
    // Records told apart by a word of the question: not by a word only in a link's address.
    const office = (to: string) => ({ title: "Ufficio Anagrafe", heading: "Ufficio Anagrafe › Contatti", content: `Telefono 035 123. Scrivi all'ufficio con il [modulo online](https://www.comune.example.it/modulo?ufficio=${to}).` });
    expect(asksFor(["tributi"], office("tributi-e-tasse"), office("anagrafe"))).toBe(false);
    // Copies: a card that only adds a link to the page is still the page's text.
    const text = "Notizia del giorno: chiusura degli uffici comunali il 24 dicembre per la festività, riapertura il 27 dicembre alle 8:30.";
    expect(nearDuplicate(shingles(text), shingles(`[Chiusura uffici](https://www.comune.example.it/notizie/2026/12/chiusura-degli-uffici-comunali-il-24-dicembre-per-la-festivita) ${text}`))).toBe(true);
  });

  it("keeps an e-mail address as words, so a visitor who types it finds its passage", () => {
    const text = "Per i rimborsi scrivi all'[ufficio](mailto:rimborsi.tari@comune.example.it).";
    expect(toSearchText(text)).toBe("per i rimborsi scrivi all ufficio rimborsi tari comune example it");
    const other = { title: "Ufficio Tributi", heading: null, content: "Per i rimborsi scrivi all'[ufficio](mailto:anagrafe@comune.example.it)." };
    expect(asksFor(queryTokens("rimborsi.tari@comune.example.it"), { title: "Ufficio Tributi", heading: null, content: text }, other)).toBe(true);
  });
});

describe("answers that only quote passages", () => {
  const quote = async (content: string) => {
    let text = "";
    const passage = { index: 1, documentId: "d1", title: "Servizio", url: null, heading: null, content };
    const req = { system: "", messages: [], question: "", sources: [passage], maxOutputTokens: 100, signal: new AbortController().signal, language: "it" } as ChatRequest;
    for await (const c of new ExtractiveChat().stream(req)) if (c.type === "text") text += c.text;
    return text;
  };
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `parola${i}`).join(" ");
  const link = "[Prenota un appuntamento](https://www.comune.example.it/prenotazione-appuntamento?id_office=12&servizio=4)";

  it("keeps a link whole when its text fits in the excerpt", async () => {
    // The excerpt's limit falls inside the link's address.
    const text = await quote(`${filler(43)} ${link} ${filler(30)}`);
    expect(text).toContain(`${link} …`);
  });

  it("keeps only the text of a link whose text does not fit", async () => {
    // The limit falls inside the link's text.
    const text = await quote(`${filler(46)} ${link} ${filler(30)}`);
    expect(text).not.toContain("[Prenota");
    expect(text).not.toContain("](");
    expect(text).toMatch(/ Prenota( un)? …$/);
  });

  it("keeps a one-word link whose text fits, wherever the limit falls in it", async () => {
    const oneWord = "[Prenota](https://www.comune.example.it/prenotazione-appuntamento?id_office=12&servizio=4)";
    expect(oneWord.length).toBe(90);
    // 420 characters are quoted. "x ".repeat(180) is 360: the limit falls inside the address;
    // "x ".repeat(165) is 330: the link ends exactly at the limit, with or without a comma after it.
    for (const [before, after] of [["x ".repeat(180), " "], ["x ".repeat(165), " "], ["x ".repeat(165), ", "]]) {
      expect(await quote(`${before}${oneWord}${after}${filler(30)}`)).toContain(`${oneWord} …`);
    }
    // 414: the limit falls inside its text, so the half word goes and nothing of the link stays.
    const text = await quote(`${"x ".repeat(207)}${oneWord} ${filler(30)}`);
    expect(text).not.toContain("Prenota");
    expect(text).toMatch(/ x x …$/);
  });

  it("ends at a sentence when there is one, even before a link whose text would fit", async () => {
    // The sentence ends at 260, past half the limit; the link starts at 361 and the limit falls in its address.
    const text = await quote(`${filler(30)}. ${"x ".repeat(50)}${link} ${filler(30)}`);
    expect(text).toMatch(/parola29\. …$/);
    expect(text).not.toContain("Prenota");
  });
});
