/**
 * Answers that only quote passages (no language model): a passage is quoted only when it fits the
 * question (QUOTES_MIN_RELEVANCE, or the assistant's own floor). Pure checks, then a municipal
 * portal's passages searched in Postgres (keyword only, and with embeddings across languages), then
 * whole runs: an unrelated question gets the "nothing found" text and counts as unanswered, while
 * an assistant with a language model gets the same passages as before.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { messages } from "../src/i18n/messages.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { indexedText, questionLines } from "../src/knowledge/answerText.js";
import { passageMatch, quotable, quotablePassages } from "../src/knowledge/relevance.js";
import { retrieve } from "../src/knowledge/retrieve.js";
import { queryParts, queryTokens } from "../src/knowledge/tokenize.js";
import { createLogger } from "../src/lib/log.js";
import { ExtractiveChat } from "../src/models/extractive.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { Reranker } from "../src/models/rerank.js";
import { knowledgeSearch } from "../src/runs/answer.js";
import type { ChatChunk, ChatModel, ChatRequest, EmbeddingModel, SourcePassage } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");
const NOTHING_IT = messages("it").extractiveNothing;

/** Pages of a municipal portal, as a site source stores them: a title and sections. */
const PORTAL: { title: string; content: string }[] = [
  {
    title: "Richiesta Servizio Assistenza Domiciliare (SAD)",
    content:
      "## Cosa si ottiene\n\nIl servizio di assistenza domiciliare offre aiuto nella cura della persona e della casa alle persone anziane o con disabilità che vivono sole.\n\n" +
      "## Cosa serve\n\nDomanda sottoscritta dal diretto interessato o da una persona di riferimento con allegata documentazione integrativa: eventuale verbale di invalidità, copia della Carta d'Identità e della Tessera Sanitaria, attestazione ISEE in corso di validità.",
  },
  {
    title: "Concessione palestre scolastiche",
    content:
      "## A chi è rivolto\n\nAlle associazioni sportive che vogliono usare una palestra scolastica per la stagione.\n\n" +
      "## Cosa serve\n\nCredenziali SPID di livello 2 o in alternativa la Carta d'identità elettronica (CIE).",
  },
  {
    title: "Richiesta di cambio residenza",
    content: "## Come fare\n\nCompila la dichiarazione di cambio di residenza entro 20 giorni dal trasloco, allegando la copia di un documento d'identità di chi si trasferisce.",
  },
  {
    title: "Richiedere iscrizione alla mensa scolastica",
    content: "## A chi è rivolto\n\nAlle famiglie degli alunni delle scuole dell'infanzia e primarie che vogliono iscrivere i figli al servizio di mensa.",
  },
  {
    title: "Pagare tributi TARI",
    content: "## Cosa si ottiene\n\nPuoi pagare la tassa sui rifiuti (TARI) con pagoPA, online o presso gli sportelli abilitati.",
  },
  {
    title: "Disinfestazione dalle zanzare",
    content: "Dal 20 al 25 giugno disinfestazione adulticida, suddivisa a zone, dalla 1 di notte alle 5 del mattino.",
  },
];

/** A page the portal above does not have: only with it does a question about the identity card fit a page. */
const IDENTITY_CARD = {
  title: "Carta d'identità elettronica (CIE)",
  content: "## Come fare\n\nPer richiedere o rinnovare la carta d'identità elettronica prendi appuntamento all'ufficio anagrafe e porta una fototessera.",
};

/**
 * The same text on two pages: the page about it, and a fuller copy (one more sentence) on a page about
 * something else, which retrieval keeps as the fuller copy.
 */
const RENEWAL = "Per rinnovare la carta d'identità prenota un appuntamento allo sportello anagrafe e porta la carta scaduta, una fototessera recente e il codice fiscale. Il rinnovo si chiede fino a sei mesi prima della scadenza.";
const COPIES = [
  { title: "Rinnovo della carta d'identità", content: RENEWAL },
  { title: "Servizi al cittadino", content: `${RENEWAL} Lo sportello è aperto dal lunedì al venerdì dalle 9 alle 12.` },
];

/**
 * The renewal text on four pages, in the order a reranker puts them: news that shares its words, an
 * office page with it and more, the page about it, and a home page with it and the news. The home page
 * replaces the news (it carries the news' text and more), freeing a slot; the round that fills it reads
 * the renewal page again.
 */
const NEWS = "Dal 2 dicembre l'anagrafe rilascia la carta d'identità elettronica anche il sabato mattina, dalle 9 alle 12, su appuntamento online.";
const DOUBLES = [
  { title: "Notizie: anagrafe aperta il sabato", content: NEWS },
  {
    title: "Servizi demografici",
    content: `${RENEWAL} L'ufficio rilascia anche certificati anagrafici, lo stato di famiglia e la residenza, e raccoglie le dichiarazioni di cambio di abitazione. Per le pratiche di stato civile, come matrimoni e unioni civili, serve un appuntamento separato.`,
  },
  { title: "Rinnovo carta d'identità: come fare", content: RENEWAL },
  { title: "Home", content: `${RENEWAL} ${NEWS}` },
];

/** Questions the portal answers, with the page each must quote. */
const RELATED: [string, string][] = [
  ["assistenza domiciliare per anziani", "Richiesta Servizio Assistenza Domiciliare (SAD)"],
  ["come faccio il cambio di residenza?", "Richiesta di cambio residenza"],
  ["iscrizione mensa scolastica", "Richiedere iscrizione alla mensa scolastica"],
  ["come si paga la TARI?", "Pagare tributi TARI"],
  ["palestra scolastica per la mia associazione", "Concessione palestre scolastiche"],
];
/** Questions it does not answer, though their words appear in its pages. */
const UNRELATED = ["carta d'identità", "carta d'identità scaduta", "tessera sanitaria smarrita", "documento d'identità per il passaporto"];

const passage = (title: string, heading: string | null, content: string, extra: Partial<SourcePassage> = {}): SourcePassage => ({
  index: 1,
  documentId: "doc",
  title,
  url: null,
  heading,
  content,
  ...extra,
});

/** The extractive answer to `query` from these passages, and the passages it says it cites. */
async function answer(sources: SourcePassage[], query: string, quotesFloor: number, language = "it", quotesMinSimilarity = 0): Promise<{ text: string; cited: SourcePassage[] | null }> {
  let text = "";
  let cited: SourcePassage[] | null = null;
  const req = { system: "", messages: [], question: query, sources, maxOutputTokens: 100, signal: new AbortController().signal, language, quotesFloor, quotesMinSimilarity };
  for await (const c of new ExtractiveChat().stream(req)) {
    if (c.type === "text") text += c.text;
    else if (c.type === "sources") cited = c.sources;
  }
  return { text, cited };
}
const quote = async (sources: SourcePassage[], query: string, quotesFloor: number, language = "it", quotesMinSimilarity = 0) =>
  (await answer(sources, query, quotesFloor, language, quotesMinSimilarity)).text;

describe("quotes-only relevance", () => {
  const sad = { title: PORTAL[0]!.title, heading: `${PORTAL[0]!.title} › Cosa serve`, content: "Domanda sottoscritta dal diretto interessato con copia della Carta d'Identità e della Tessera Sanitaria." };

  it("scores a passage by how much of the question it covers, in its title or heading first", () => {
    // The question's words are only in the text: the passage is about something else.
    expect(passageMatch("carta d'identità", sad, null)).toEqual({ topic: 0, similarity: null });
    expect(passageMatch("carta d'identità", { title: IDENTITY_CARD.title, heading: null, content: IDENTITY_CARD.content }, null).topic).toBe(1);
    // Without accents and with another ending, as visitors type.
    expect(passageMatch("carta d'identita", { title: IDENTITY_CARD.title, heading: null, content: "" }, null).topic).toBe(1);
    expect(passageMatch("palestra scolastica", { title: "Concessione palestre scolastiche", heading: null, content: "" }, null).topic).toBe(1);
    // A word only in the text counts half: (1 + 0.5) / 2.
    expect(passageMatch("certificato di residenza", { title: "Certificati anagrafici", heading: null, content: "Il certificato di residenza si chiede online." }, null).topic).toBe(0.75);
    // Chinese by character, matched in pairs: 如何 is a stop word, the five others are in the title.
    expect(passageMatch("如何办理居住证", { title: "居住证办理", heading: null, content: "携带身份证到窗口办理居住证。" }, null).topic).toBe(1);
    expect(passageMatch("如何办理居住证", { title: "社区活动", heading: null, content: "办理居住证请先预约。" }, null).topic).toBe(0);
    // Japanese too: 住民票 in the title, 取れ nowhere (はどこで…ますか are stop words): 1.5 of 2.5.
    expect(passageMatch("住民票はどこで取れますか", { title: "住民票の写しの交付", heading: null, content: "窓口で申請してください。" }, null).topic).toBe(0.6);
    // Another language than the passage: none of its words, whatever the vector search says.
    expect(passageMatch("home care for the elderly", sad, 0.8)).toEqual({ topic: 0, similarity: 0.8 });
    // Only stop words: nothing to judge by.
    expect(passageMatch("come si fa?", sad, null).topic).toBeNull();
  });

  it("scores a verified answer by every way its question is asked", () => {
    // As retrieve() hands a verified answer over: heading = title (first question), content = all question lines + answer.
    const q = "Come faccio una segnalazione?\nCome segnalo un disservizio, un lampione spento, una buca in strada o un problema con i rifiuti?";
    const va = { title: "Come faccio una segnalazione?", heading: "Come faccio una segnalazione?", content: indexedText(questionLines(q), "Puoi segnalare un disservizio con il servizio online."), verified: true };
    expect(passageMatch("come segnalo una buca in strada?", va, null).topic).toBe(1);
    const p = passage(va.title, va.heading, va.content, { verified: true });
    expect(quotablePassages([p], { query: "come segnalo una buca in strada?", floor: 0.5 })).toEqual([p]);
    // The question lines count as its heading only for a verified answer: a page that starts the same way is judged by its title.
    expect(passageMatch("come segnalo una buca in strada?", { ...va, verified: false }, null).topic).toBe(0);
  });

  it("counts every content word of the question, so Strict means all of them", () => {
    // "anagrafe" is nowhere in it; "orari" is in its heading.
    const police = { title: "Ufficio Polizia locale", heading: "Ufficio Polizia locale › Orari di apertura", content: "Lunedì-venerdì 9-12." };
    expect(passageMatch("orari anagrafe", police, null).topic).toBe(0.5);
    expect(quotable(passageMatch("orari anagrafe", police, null), 1)).toBe(false);
    expect(passageMatch("orari anagrafe", { title: "Servizi Demografici", heading: "Ufficio Anagrafe › Orari di apertura", content: "" }, null).topic).toBe(1);
  });

  it("leaves out the stop words of each language", () => {
    // The same question about paying the waste tax: only its content words count.
    const questions: [string, string[]][] = [
      ["come posso pagare la tassa sui rifiuti?", ["pagare", "tassa", "rifiuti"]],
      ["how can I pay the waste tax?", ["pay", "waste", "tax"]],
      ["¿cómo puedo pagar la tasa de basura?", ["pagar", "tasa", "basura"]],
      ["comment puis-je payer la taxe sur les déchets ?", ["payer", "taxe", "déchet"]],
      ["wie kann ich die Müllgebühr bezahlen?", ["müllgebühr", "bezahlen"]],
      ["como posso pagar a taxa do lixo?", ["pagar", "taxa", "lixo"]],
    ];
    for (const [q, words] of questions) expect(queryParts(q), q).toEqual({ words, cjk: [] });
    expect(queryParts("我想给孩子报名学校食堂，怎么办？")).toEqual({ words: [], cjk: ["给孩子报名学校食堂"] });
    expect(queryParts("住民票はどこで取れますか")).toEqual({ words: [], cjk: ["住民票", "取れ"] });
    // The keyword search keeps its own, shorter list: "tempo" is not a stop word there.
    expect(queryTokens("che tempo fa domani?")).toContain("tempo");
  });

  it("leaves out the stop words of every language, also those that are topic words in another", () => {
    // Short Italian and German questions: "fare", "bin" and "hat" are stop words there, and the floor
    // must not count them (with them, the canteen page fell to 0.2, under the default floor).
    const short: [string, string[]][] = [
      ["Devo fare domanda a scuola o in comune per la mensa?", ["domanda", "scuola", "comune", "mensa"]],
      ["fare domanda a scuola", ["domanda", "scuola"]],
      ["fare la CIE a Roma", ["cie", "roma"]],
      ["fare i documenti", ["documenti"]],
      ["fare passaporto online", ["passaporto", "online"]],
      ["Bin in Rente, Ermäßigung?", ["rente", "ermäßigung"]],
      ["Bin neu in Berlin", ["neu", "berlin"]],
      ["Hat Rathaus so spät offen?", ["rathau", "spät", "offen"]],
      ["Bürgerbüro hat offen?", ["bürgerbüro", "offen"]],
      ["Ich bin umgezogen", ["umgezogen"]],
      ["carta d'identità scaduta, cosa devo fare?", ["carta", "identità", "scaduta"]],
    ];
    for (const [q, words] of short) expect(queryParts(q).words, q).toEqual(words);
    const canteen = { title: "Mensa", heading: null, content: "Il pranzo è servito dalle 12 alle 14." };
    expect(quotable(passageMatch("Devo fare domanda a scuola o in comune per la mensa?", canteen, null), 0.25)).toBe(true);
    expect(quotable(passageMatch("fare domanda a scuola", { title: "Domanda di iscrizione", heading: null, content: "Si presenta online." }, null), 0.5)).toBe(true);
    expect(quotable(passageMatch("Bin in Rente, Ermäßigung?", { title: "Ermäßigung", heading: null, content: "Für Menschen über 65 Jahre." }, null), 0.5)).toBe(true);
    // Known limit: the same words are left out of English questions, where they are the topic. Guessing
    // the question's language from its stop words proved fragile (the lists overlap); the fix is to
    // choose the stop list by the conversation's language (to-do in the plan).
    const english: [string, string[]][] = [
      ["Where can I get a bin?", []],
      ["How do I get an extra bin?", ["extra"]],
      ["Will I get a bin?", []],
      ["Can you tell me the bus fare?", ["bus"]],
    ];
    for (const [q, words] of english) expect(queryParts(q).words, q).toEqual(words);
  });

  it("bounds the work: words of the question at most 32, and a long word in linear time", () => {
    // Only the first 32 distinct words count: a passage about the 33rd covers none of them.
    const many = Array.from({ length: 40 }, (_, i) => `t${i}z${i}`).join(" ");
    expect(passageMatch(many, { title: "t0z0", heading: null, content: "" }, null).topic).toBe(Math.round((1 / 32) * 1e4) / 1e4);
    expect(passageMatch(many, { title: "t35z35", heading: null, content: "" }, null).topic).toBe(0);
    // A long run of vowels before a consonant: a backtracking expression took seconds here.
    const long = `${"a".repeat(40_000)}b`;
    const started = performance.now();
    expect(passageMatch(`${long} carta`, { title: "Carta d'identità", heading: null, content: long }, null).topic).toBe(0.75);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("quotes a passage at or above the floor, needs a word in the title, and leaves passages without data alone", () => {
    expect(quotable({ topic: 0.5, similarity: null }, 0.5)).toBe(true);
    expect(quotable({ topic: 0.5, similarity: null }, 0.51)).toBe(false);
    expect(quotable({ topic: 0, similarity: null }, 0.01)).toBe(false);
    expect(quotable({ topic: 0, similarity: null }, 0)).toBe(true);
    expect(quotable({ topic: null, similarity: null }, 0.5)).toBe(false);
    expect(quotable(undefined, 1)).toBe(true);
    // A vector hit at least QUOTES_MIN_SIMILARITY similar passes whatever its words; off (0), only words decide.
    expect(quotable({ topic: 0, similarity: 0.8 }, 0.5, 0.6)).toBe(true);
    expect(quotable({ topic: 0, similarity: 0.6 }, 1, 0.6)).toBe(true);
    expect(quotable({ topic: 0, similarity: 0.59 }, 0.5, 0.6)).toBe(false);
    expect(quotable({ topic: 0, similarity: 0.99 }, 0.5, 0)).toBe(false);
    const near = passage(sad.title, sad.heading, sad.content, { similarity: 0.8 });
    const far = passage(sad.title, sad.heading, sad.content);
    expect(quotablePassages([near, far], { query: "home care for the elderly", floor: 0.5, minSimilarity: 0.6 })).toEqual([near]);
    expect(quotablePassages([near, far], { query: "home care for the elderly", floor: 0.5 })).toEqual([]);
    expect(quotablePassages([near, far], { query: "home care for the elderly", floor: 0 })).toHaveLength(2);
  });

  it("keeps a close vector hit in another language when an unrelated passage shares one word (SPID)", () => {
    const en = passage("Parking permits", null, "Apply online.", { similarity: 0.8 });
    const spid = passage("Accesso con SPID", null, "Accedi con SPID o CIE.");
    expect(quotablePassages([en, spid], { query: "permesso di parcheggio con SPID", floor: 0.5, minSimilarity: 0.6 }).map((p) => p.title)).toEqual(["Parking permits"]);
  });

  it("quotes a copy of a passage, under its number, when the copy fits the question and the passage does not", async () => {
    const q = "rinnovo carta d'identità";
    const page = passage(COPIES[0]!.title, null, COPIES[0]!.content, { documentId: "renewal", index: 1 });
    const fuller = passage(COPIES[1]!.title, null, COPIES[1]!.content, { documentId: "services", index: 1, copies: [page] });
    const { text, cited } = await answer([fuller], q, 0.25);
    expect(text).toContain("fototessera");
    expect(text).toContain(`**${COPIES[0]!.title}** [1]`);
    expect(cited).toEqual([page]);
    // With the floor off, or when the passage fits, it is quoted itself.
    expect((await answer([fuller], q, 0)).text).toContain(`**${COPIES[1]!.title}** [1]`);
    expect((await answer([fuller], "servizi al cittadino", 0.25)).cited).toEqual([fuller]);
  });

  it("quotes the same text of the same page once, also when it is a copy of two passages", async () => {
    const q = "rinnovo carta d'identità";
    const page = passage(COPIES[0]!.title, null, COPIES[0]!.content, { documentId: "renewal", index: 1 });
    const home = passage("Home", null, `${RENEWAL} Mercato di Natale in piazza.`, { documentId: "home", index: 1, copies: [page] });
    const office = passage("Servizi demografici", null, `${RENEWAL} Certificati e cambi di residenza.`, { documentId: "office", index: 2, copies: [{ ...page, index: 2 }] });
    const { text, cited } = await answer([home, office], q, 0.25);
    expect(text.split(COPIES[0]!.title)).toHaveLength(2);
    expect(cited).toEqual([page]);
    // A passage found twice is quoted once too.
    expect((await answer([page, { ...page, index: 2 }], q, 0.25)).cited).toEqual([page]);
  });

  it("quotes a copy under the number of the passage it stands in for, also after a later search renumbered that passage", async () => {
    const q = "rinnovo carta d'identità";
    const canteen = passage(PORTAL[3]!.title, null, PORTAL[3]!.content, { documentId: "canteen", index: 1 });
    // Retrieval numbered the passage and its copy 1; a search the model ran then added the passage as 2.
    const page = passage(COPIES[0]!.title, null, COPIES[0]!.content, { documentId: "renewal", index: 1 });
    const fuller = passage(COPIES[1]!.title, null, COPIES[1]!.content, { documentId: "services", index: 1, copies: [page] });
    const sources = [canteen];
    await knowledgeSearch(sources, async () => [fuller])(q);
    expect(sources.map((p) => [p.title, p.index])).toEqual([[canteen.title, 1], [fuller.title, 2]]);
    // The model failed after its search; the quotes that answer instead cite 2.
    const { text, cited } = await answer(sources, q, 0.25);
    expect(text).toContain(`**${COPIES[0]!.title}** [2]`);
    expect(cited).toEqual([{ ...page, index: 2 }]);
  });

  it("answers with the no-answer text when no passage fits, and quotes as before with the floor off", async () => {
    const q = "carta d'identità";
    const weak = passage(sad.title, sad.heading, sad.content);
    expect(await quote([weak], q, 0.5)).toBe(NOTHING_IT);
    expect(await quote([weak], q, 0.5, "en")).toBe(messages("en").extractiveNothing);
    expect(await quote([weak], q, 0)).toContain("Carta d'Identità");
    // A fitting passage after a weak one is quoted alone, with its own number.
    const good = passage(IDENTITY_CARD.title, null, IDENTITY_CARD.content, { index: 2 });
    const text = await quote([weak, good], q, 0.5);
    expect(text).toContain("[2]");
    expect(text).not.toContain("[1]");
    // A verified answer that does not fit is not quoted either.
    expect(await quote([{ ...weak, verified: true }], q, 0.5)).toBe(NOTHING_IT);
    // A close vector hit is, once QUOTES_MIN_SIMILARITY is set.
    const close = passage(sad.title, sad.heading, sad.content, { similarity: 0.8 });
    expect(await quote([close], "home care for the elderly", 0.5)).toBe(NOTHING_IT);
    expect(await quote([close], "home care for the elderly", 0.5, "it", 0.6)).toContain("Carta d'Identità");
  });
});

/**
 * Vectors by topic, so a vector search can match an English question to the Italian home-care page:
 * home care; any other page (a passage: heading, line break, text); any other question, unlike every page.
 */
const homeCare = (t: string) => /domiciliare|home care/i.test(t);
const topics: EmbeddingModel = { id: "topics", model: "topics-3", embed: async (texts) => texts.map((t) => (homeCare(t) ? [1, 0, 0] : t.includes("\n") ? [0, 1, 0] : [0, 0, 1])) };

describe.skipIf(!DB)("quotes-only relevance on a municipal portal (postgres)", () => {
  let sql: Sql;
  let tenantId: string;
  let plain: string;
  let embedded: string;
  let cie: string;
  let copies: string;
  let doubles: string;

  const ask = async (question: string, o: { sources: string[]; floor: number; embeddings?: EmbeddingModel; quotesMinSimilarity?: number }) => {
    const found = await retrieve(sql, { embeddings: o.embeddings ?? null }, log, { tenantId, sourceIds: o.sources, access: ["public"], query: question });
    const { text, cited } = await answer(found, question, o.floor, "it", o.quotesMinSimilarity);
    // The pages the answer quotes, by its [n] markers and the passages it says it cites.
    const quoted = [...new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => cited!.find((p) => p.index === Number(m[1]))!.title))];
    return { found, text, quoted };
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Comune");
    const source = async (name: string) => (await createSource(sql, tenantId, { name, type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
    [plain, embedded, cie, copies, doubles] = [await source("Portale"), await source("Portale con vettori"), await source("Anagrafe"), await source("Copie"), await source("Doppioni")];
    const keywords = { sql, log, embeddings: null, allowPrivate: true };
    const vectors = { ...keywords, embeddings: topics };
    for (const [i, p] of PORTAL.entries()) {
      await upsertDocument(keywords, { id: plain, tenant_id: tenantId, access: ["public"] }, { externalId: `p${i}`, title: p.title, url: null, content: p.content });
      await upsertDocument(vectors, { id: embedded, tenant_id: tenantId, access: ["public"] }, { externalId: `v${i}`, title: p.title, url: null, content: p.content });
    }
    await upsertDocument(keywords, { id: cie, tenant_id: tenantId, access: ["public"] }, { externalId: "cie", title: IDENTITY_CARD.title, url: null, content: IDENTITY_CARD.content });
    for (const [i, p] of COPIES.entries()) {
      await upsertDocument(keywords, { id: copies, tenant_id: tenantId, access: ["public"] }, { externalId: `c${i}`, title: p.title, url: `https://comune.example.com/c${i}`, content: p.content });
    }
    for (const [i, p] of DOUBLES.entries()) {
      await upsertDocument(keywords, { id: doubles, tenant_id: tenantId, access: ["public"] }, { externalId: `d${i}`, title: p.title, url: `https://comune.example.com/d${i}`, content: p.content });
    }
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it.each([0.25, 0.5])("quotes the right page for related questions and nothing for unrelated ones (keyword search only, floor %s)", async (floor) => {
    for (const [q, page] of RELATED) {
      expect((await ask(q, { sources: [plain], floor })).quoted, q).toEqual([page]);
    }
    for (const q of UNRELATED) {
      const { found, text } = await ask(q, { sources: [plain], floor });
      // The search finds passages with these words; none of them is about the question.
      expect(found.length, q).toBeGreaterThan(0);
      expect(text, q).toBe(NOTHING_IT);
      // Before the floor, the same question got those passages quoted.
      expect(await quote(found, q, 0), q).not.toBe(NOTHING_IT);
    }
  });

  it("quotes the identity card page once the portal has one", async () => {
    expect((await ask("carta d'identità", { sources: [plain, cie], floor: 0.5 })).quoted).toEqual([IDENTITY_CARD.title]);
  });

  it("quotes the page about the question when retrieval kept a fuller copy of its text from another page", async () => {
    const { found, quoted, text } = await ask("rinnovo carta d'identità", { sources: [copies], floor: 0.25 });
    // One copy of the text is kept, the fuller one, on a page about something else; the other goes with it.
    expect(found.map((p) => p.title)).toEqual([COPIES[1]!.title]);
    expect(found[0]!.copies?.map((p) => [p.title, p.url])).toEqual([[COPIES[0]!.title, "https://comune.example.com/c0"]]);
    expect(quoted).toEqual([COPIES[0]!.title]);
    expect(text).toContain("fototessera");
    // Retrieval scores nothing itself: only an answer that quotes does, with the floor on.
    expect(found[0]).not.toHaveProperty("match");
  });

  it("keeps a copy with one passage only, so it is quoted once, also when the round that fills freed slots reads it again", async () => {
    const order = DOUBLES.map((d) => d.title);
    const reranker: Reranker = {
      id: "order",
      model: "order",
      rerank: async (_query, docs) => docs.map((d, i) => [order.indexOf(d.split("\n")[0]!), i] as const).sort((a, b) => a[0] - b[0]).map(([, i]) => i),
    };
    const q = "rinnovo carta d'identità";
    const found = await retrieve(sql, { embeddings: null, reranker }, log, { tenantId, sourceIds: [doubles], access: ["public"], query: q });
    expect(found.map((p) => [p.title, p.copies?.map((c) => c.title)])).toEqual([
      ["Home", [DOUBLES[0]!.title]],
      ["Servizi demografici", [DOUBLES[2]!.title]],
    ]);
    const { text, cited } = await answer(found, q, 0.25);
    expect(cited!.map((p) => [p.title, p.index])).toEqual([[DOUBLES[2]!.title, 2]]);
    expect(text.split(DOUBLES[2]!.title)).toHaveLength(2);
  });

  it("with embeddings, quotes a page in another language only once QUOTES_MIN_SIMILARITY is set", async () => {
    const q = "home care for my elderly father";
    // Off (the default): the nearest vector hit could be anything, so it is not quoted.
    expect((await ask(q, { sources: [embedded], floor: 0.25, embeddings: topics })).text).toBe(NOTHING_IT);
    expect((await ask(q, { sources: [embedded], floor: 0.25, embeddings: topics, quotesMinSimilarity: 0.6 })).quoted).toEqual([PORTAL[0]!.title]);
    // A question no page is close to is still judged by its words.
    const { found, text } = await ask("carta d'identità", { sources: [embedded], floor: 0.25, embeddings: topics, quotesMinSimilarity: 0.6 });
    expect(found.some((p) => p.similarity === 0)).toBe(true);
    expect(text).toBe(NOTHING_IT);
  });
});

/** A language model stand-in that writes how many passages it got. */
class Counter implements ChatModel {
  readonly id = "counter";
  readonly provider = "test";
  readonly model = "counter";
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    yield { type: "text", text: `${req.sources.length} passages` };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

/** Quotes nothing, like the built-in mode; once its text is sent, another instance ends the run (its executor looked lost). */
class ReapedQuotes implements ChatModel {
  readonly id = "reaped-quotes";
  readonly provider = "builtin";
  readonly model = "extractive";
  constructor(private readonly reap: () => Promise<unknown>) {}
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    yield { type: "sources", sources: [] };
    yield { type: "text", text: NOTHING_IT };
    await this.reap();
    yield { type: "usage", inputTokens: 0, outputTokens: 0 };
  }
}

const ENV = { SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" };
const ORIGIN = "https://comune.example";

/** A server on the test database (its services from `build`), with an admin key, the portal as a source, and a way to ask through a widget. */
function runsHarness(build: (sql: Sql) => Services) {
  const h = {} as { sql: Sql; s: Services; app: ReturnType<typeof createApp>; adminKey: string; sourceId: string };
  const req = (method: string, path: string, o: { token?: string; body?: unknown } = {}) =>
    h.app.request(path, {
      method,
      headers: { origin: ORIGIN, ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status: number) => {
    const r = await res;
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body: unknown, status: number) => json(req(method, `/v1/admin${path}`, { token: h.adminKey, body }), status);

  /** A run, once it has ended and no executor holds it: the answer, its citations and mode, and the run's stored passage count. */
  const ended = async (id: string) => {
    for (const end = Date.now() + 8000; Date.now() < end; ) {
      const [r] = await h.sql<{ status: string; source_count: number; content: string | null; citations: { title: string; url: string | null }[] | null; mode: string | null; ended: boolean }[]>`
        SELECT r.status, r.source_count, m.content, m.citations, m.answer_mode AS mode, r.finished_at IS NOT NULL AS ended
        FROM runs r LEFT JOIN messages m ON m.id = r.assistant_message_id WHERE r.id = ${id}`;
      if (r?.ended && h.s.executor.activeCount === 0) return r;
      await new Promise((ok) => setTimeout(ok, 30));
    }
    throw new Error("the run did not end");
  };
  /** Asks through a widget, in one conversation, and returns the last run (see ended). */
  const run = async (assistantId: string, questions: string | string[]) => {
    const widgetId = (await admin("POST", "/widgets", { assistantId, name: `w${Math.random()}`, allowedOrigins: [ORIGIN] }, 201)).widget.id;
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: `quotes-visitor-${Date.now()}-abcdefgh`, locale: "it" } }), 201)).token as string;
    const conv = (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
    let last: Awaited<ReturnType<typeof ended>> | null = null;
    for (const question of [questions].flat()) {
      const id = (await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: question } }), 202)).run.id as string;
      last = await ended(id);
    }
    return last!;
  };

  beforeAll(async () => {
    h.sql = createSql(DB!, 5);
    await h.sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(h.sql);
    h.s = build(h.sql);
    await h.s.bus.listen();
    h.app = createApp(h.s);
    const tenantId = await createTenant(h.sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(h.sql, tenantId, "test", k.hash, k.prefix);
    h.adminKey = k.key;
    h.sourceId = (await admin("POST", "/sources", { name: "Portale", type: "manual" }, 201)).id;
    for (const p of PORTAL) await admin("PUT", `/sources/${h.sourceId}/documents`, { title: p.title, content: p.content }, 200);
  });

  afterAll(async () => {
    if (!h.sql) return;
    try {
      await h.s?.executor.shutdown(1000);
    } finally {
      await h.sql.end({ timeout: 5 });
    }
  });

  return { h, admin, run };
}

describe.skipIf(!DB)("quotes-only relevance in runs (postgres)", () => {
  const { h, admin, run } = runsHarness((sql) => {
    const defaults = loadConfig(ENV);
    expect(defaults.QUOTES_MIN_RELEVANCE).toBe(0.25);
    expect(defaults.QUOTES_MIN_SIMILARITY).toBe(0);
    // QUOTES_MIN_SIMILARITY set, with embeddings: a close vector hit in another language is quoted. The
    // models are the ones the server builds from its configuration (quotes only), with the toy
    // embeddings model for searches and documents, and stand-ins for a language model and for a run
    // another instance ends.
    const s = createServices(loadConfig({ ...ENV, QUOTES_MIN_SIMILARITY: "0.6" }), { sql, log: createLogger("silent") });
    (s.models as { embeddings: EmbeddingModel | null }).embeddings = topics;
    s.ingest.embeddings = topics;
    s.models.register(new Counter(), ["counter"]);
    s.models.register(new ReapedQuotes(() => s.executor.reapStale(0)), ["reaped"]);
    return s;
  });

  it("says nothing was found for an unrelated question, counted as unanswered; quotes a related one", async () => {
    const a = await admin("POST", "/assistants", { name: "Comune", sourceIds: [h.sourceId], followUps: false, queryRewrite: false }, 201);
    const unrelated = await run(a.id, "ho perso la carta d'identità");
    expect(unrelated.content, unrelated.content ?? "").toBe(NOTHING_IT);
    expect(unrelated.source_count).toBe(0);
    const related = await run(a.id, "assistenza domiciliare per anziani");
    expect(related.content).toContain("assistenza domiciliare offre aiuto");
    expect(related.source_count).toBeGreaterThan(0);
    // The preview (and the evaluations) answer the same way.
    expect((await admin("POST", "/assistants/preview", { assistantId: a.id, question: "ho perso la carta d'identità" }, 200)).answer).toBe(NOTHING_IT);
  });

  it("quotes a close vector hit in another language once QUOTES_MIN_SIMILARITY is set, in runs and in the preview", async () => {
    const a = await admin("POST", "/assistants", { name: "Comune (vettori)", sourceIds: [h.sourceId], followUps: false, queryRewrite: false }, 201);
    expect((await run(a.id, "home care for my elderly father")).content).toContain("assistenza domiciliare offre aiuto");
    expect((await admin("POST", "/assistants/preview", { assistantId: a.id, question: "home care for my elderly father" }, 200)).answer).toContain("assistenza domiciliare offre aiuto");
  });

  it("quotes a verified answer asked in the words of one of its other questions", async () => {
    const answers = (await admin("POST", "/sources", { name: "Risposte verificate", type: "answers" }, 201)).id;
    await admin("PUT", `/sources/${answers}/answers`, {
      question: "Come faccio una segnalazione?\nCome segnalo un lampione spento o una buca in strada?",
      answer: "Usa il servizio online «Segnalazioni» o chiama l'Ufficio Tecnico.",
    }, 200);
    const a = await admin("POST", "/assistants", { name: "Segnalazioni", sourceIds: [answers, h.sourceId], followUps: false, queryRewrite: false }, 201);
    const r = await run(a.id, "c'è un lampione spento in via Roma");
    expect(r.content, r.content ?? "").toContain("servizio online «Segnalazioni»");
  });

  it("follows the assistant's own floor over the server's", async () => {
    const off = await admin("POST", "/assistants", { name: "Senza soglia", sourceIds: [h.sourceId], followUps: false, queryRewrite: false, style: { quotesMinRelevance: 0 } }, 201);
    expect(off.style.quotesMinRelevance).toBe(0);
    expect((await run(off.id, "ho perso la carta d'identità")).content).toContain("Carta d'Identità");
    await admin("POST", "/assistants", { name: "Fuori scala", sourceIds: [h.sourceId], style: { quotesMinRelevance: 1.5 } }, 400);
  });

  it("keeps the saved floor when an update sends a style without it (older clients); null sets the server's", async () => {
    const older = { tone: "formal", length: "short", timeZone: "Europe/Rome" };
    const strict = await admin("POST", "/assistants", { name: "Rigoroso", sourceIds: [h.sourceId], style: { quotesMinRelevance: 0.5 } }, 201);
    expect((await admin("PATCH", `/assistants/${strict.id}`, { style: older }, 200)).style).toEqual({ ...older, quotesMinRelevance: 0.5 });
    expect((await admin("GET", `/assistants/${strict.id}`, undefined, 200)).style.quotesMinRelevance).toBe(0.5);
    expect((await admin("PATCH", `/assistants/${strict.id}`, { style: { ...older, quotesMinRelevance: null } }, 200)).style.quotesMinRelevance).toBeNull();
    expect((await admin("GET", `/assistants/${strict.id}`, undefined, 200)).style.quotesMinRelevance).toBeNull();

    // The preview takes its draft as an update: the saved floor (off) still quotes, null refuses.
    const off = await admin("POST", "/assistants", { name: "Senza soglia (anteprima)", sourceIds: [h.sourceId], followUps: false, queryRewrite: false, style: { quotesMinRelevance: 0 } }, 201);
    const preview = (style: object) => admin("POST", "/assistants/preview", { assistantId: off.id, draft: { style }, question: "ho perso la carta d'identità" }, 200);
    expect((await preview(older)).answer).toContain("Carta d'Identità");
    expect((await preview({ ...older, quotesMinRelevance: null })).answer).toBe(NOTHING_IT);
  });

  it("leaves answers with a language model as they were: the model gets the passages", async () => {
    const a = await admin("POST", "/assistants", { name: "Con modello", modelAlias: "counter", sourceIds: [h.sourceId], followUps: false, queryRewrite: false }, 201);
    const r = await run(a.id, "ho perso la carta d'identità");
    expect(r.content).toMatch(/^[1-9]\d* passages$/);
    expect(r.source_count).toBeGreaterThan(0);
  });

  it("judges a short follow-up with the question before it, as the search found its passages", async () => {
    const a = await admin("POST", "/assistants", { name: "Seguito", sourceIds: [h.sourceId], followUps: false, queryRewrite: false }, 201);
    // "chiederla" alone is in no page (and the toy vectors find none close): with the question before it,
    // the school canteen page covers most of the search.
    const r = await run(a.id, ["iscrizione mensa scolastica", "e chi può chiederla?"]);
    expect(r.content, r.content ?? "").toContain("iscrivere i figli al servizio di mensa");
    const history = [{ role: "user", content: "iscrizione mensa scolastica" }, { role: "assistant", content: "Ecco cosa ho trovato." }];
    expect((await admin("POST", "/assistants/preview", { assistantId: a.id, question: "e chi può chiederla?", history }, 200)).answer).toContain("iscrivere i figli al servizio di mensa");
  });

  it("cites the page it quotes when a copy of the passage stands in for it", async () => {
    const copies = (await admin("POST", "/sources", { name: "Copie", type: "manual" }, 201)).id;
    for (const [i, p] of COPIES.entries()) await admin("PUT", `/sources/${copies}/documents`, { title: p.title, url: `https://comune.example.com/c${i}`, content: p.content }, 200);
    const a = await admin("POST", "/assistants", { name: "Copie", sourceIds: [copies], followUps: false, queryRewrite: false }, 201);
    const r = await run(a.id, "rinnovo carta d'identità");
    expect(r.content).toContain("fototessera");
    expect(r.citations?.map((c) => [c.title, c.url])).toEqual([[COPIES[0]!.title, "https://comune.example.com/c0"]]);
    expect(r.source_count).toBeGreaterThan(0);
    // The preview (and the evaluations) too.
    const preview = await admin("POST", "/assistants/preview", { assistantId: a.id, question: "rinnovo carta d'identità" }, 200);
    expect(preview.citations.map((c: { title: string }) => c.title)).toEqual([COPIES[0]!.title]);
  });

  it("does not count a run another instance ended as unanswered", async () => {
    const a = await admin("POST", "/assistants", { name: "Interrotto", modelAlias: "reaped", sourceIds: [h.sourceId], followUps: false, queryRewrite: false }, 201);
    // It found passages and quoted none (the no-answer text), but its executor no longer owned the run.
    const r = await run(a.id, "assistenza domiciliare per anziani");
    expect(r.status).toBe("failed");
    expect(r.source_count).toBeGreaterThan(0);
  });
});

describe.skipIf(!DB)("quotes-only relevance in runs, with no quotes-only model listed (postgres)", () => {
  const { h, admin, run } = runsHarness((sql) => {
    const cfg = loadConfig(ENV);
    // `private` lists only a model outside this network: it answers in the built-in quotes-only mode, which no alias lists.
    const models = new ModelRegistry(
      {
        deployments: [{ id: "cloud", provider: "openai-compatible", model: "m", baseUrl: "https://api.example.com/v1", apiKey: "k", requiresKey: true, vision: false }],
        aliases: { standard: ["cloud"], private: ["cloud"] },
      },
      { quotesMinRelevance: cfg.QUOTES_MIN_RELEVANCE },
    );
    return createServices(cfg, { sql, log: createLogger("silent"), models });
  });

  it("marks the answer as quotes only and counts an unrelated question as unanswered", async () => {
    const a = await admin("POST", "/assistants", { name: "Privato", modelAlias: "private", sourceIds: [h.sourceId], followUps: false, queryRewrite: false }, 201);
    const r = await run(a.id, "ho perso la carta d'identità");
    expect(r.content).toBe(NOTHING_IT);
    expect(r.mode).toBe("quotes_fallback");
    expect(r.source_count).toBe(0);
  });
});

/** A helper model that rewrites a follow-up as `rewrites` says (a rewrite's prompt ends with the latest message). */
class Rewriter implements ChatModel {
  readonly id = "rewriter";
  readonly provider = "test";
  readonly model = "rewriter";
  constructor(private readonly rewrites: Record<string, string>) {}
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const latest = /Latest message: (.*)$/u.exec(req.question)?.[1] ?? "";
    yield { type: "text", text: this.rewrites[latest] ?? latest };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

/** A library's pages next to the registry office's. */
const LIBRARY = [
  { title: "Biblioteca comunale", content: "La biblioteca comunale è aperta dal martedì al sabato, dalle 9 alle 18; il lunedì è chiusa." },
  { title: "Biblioteca: iscrizione", content: "L'iscrizione alla biblioteca comunale è gratuita: basta un documento d'identità allo sportello della biblioteca." },
  { title: "Biblioteca: prestito", content: "La biblioteca comunale presta fino a tre libri per volta, per trenta giorni, rinnovabili una volta." },
  { title: "Ufficio Anagrafe", content: "L'Ufficio Anagrafe apre alle 8:30 dal lunedì al venerdì; domani apre alle 8:30 e chiude alle 12:30." },
];

describe.skipIf(!DB)("quotes-only answers to a rewritten short follow-up (postgres)", () => {
  const { h, admin, run } = runsHarness((sql) => {
    const s = createServices(loadConfig(ENV), { sql, log: createLogger("silent") });
    s.models.register(new Rewriter({ "e la biblioteca?": "biblioteca comunale" }), ["fast"]);
    return s;
  });

  it("judges the passages against the rewrite, which names the new topic, not with the previous question", async () => {
    const library = (await admin("POST", "/sources", { name: "Biblioteca", type: "manual" }, 201)).id;
    for (const p of LIBRARY) await admin("PUT", `/sources/${library}/documents`, p, 200);
    const a = await admin("POST", "/assistants", { name: "Riscritto", sourceIds: [library], followUps: false, queryRewrite: true, guardrails: { moderation: false, promptInjection: false } }, 201);
    const r = await run(a.id, ["a che ora apre l'anagrafe domani?", "e la biblioteca?"]);
    const [row] = await h.sql<{ retrieval_query: string }[]>`SELECT retrieval_query FROM runs ORDER BY created_at DESC LIMIT 1`;
    expect(row!.retrieval_query).toBe("biblioteca comunale | a che ora apre l'anagrafe domani? e la biblioteca?");
    const pages = ["Biblioteca comunale", "Biblioteca: iscrizione", "Biblioteca: prestito"];
    expect(r.citations?.map((c) => c.title)).toEqual(pages);
    // The preview (and the evaluations) too.
    const history = [{ role: "user", content: "a che ora apre l'anagrafe domani?" }, { role: "assistant", content: "Ecco cosa ho trovato." }];
    const preview = await admin("POST", "/assistants/preview", { assistantId: a.id, question: "e la biblioteca?", history }, 200);
    expect(preview.citations.map((c: { title: string }) => c.title)).toEqual(pages);
  });
});
