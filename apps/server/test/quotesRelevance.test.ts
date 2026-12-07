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

const passage = (title: string, heading: string | null, content: string, match?: SourcePassage["match"]): SourcePassage => ({
  index: 1,
  documentId: "doc",
  title,
  url: null,
  heading,
  content,
  ...(match ? { match } : {}),
});

async function quote(sources: SourcePassage[], quotesFloor: number, language = "it", quotesMinSimilarity = 0): Promise<string> {
  let text = "";
  const req = { system: "", messages: [], question: "", sources, maxOutputTokens: 100, signal: new AbortController().signal, language, quotesFloor, quotesMinSimilarity };
  for await (const c of new ExtractiveChat().stream(req)) {
    if (c.type === "text") text += c.text;
  }
  return text;
}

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
    const p = { verified: true, match: passageMatch("come segnalo una buca in strada?", va, null) };
    expect(p.match.topic).toBe(1);
    expect(quotablePassages([p], 0.5)).toEqual([p]);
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
    const near = { match: { topic: 0, similarity: 0.8 } };
    expect(quotablePassages([near], 0.5, 0.6)).toEqual([near]);
    expect(quotablePassages([near, { match: { topic: 0, similarity: null } }], 0.5)).toEqual([]);
    expect(quotablePassages([near, { match: { topic: 0, similarity: null } }], 0)).toHaveLength(2);
  });

  it("keeps a close vector hit in another language when an unrelated passage shares one word (SPID)", () => {
    const en = { title: "Parking permits", match: passageMatch("permesso di parcheggio con SPID", { title: "Parking permits", heading: null, content: "Apply online." }, 0.8) };
    const spid = { title: "Accesso con SPID", match: passageMatch("permesso di parcheggio con SPID", { title: "Accesso con SPID", heading: null, content: "Accedi con SPID o CIE." }, null) };
    expect(quotablePassages([en, spid], 0.5, 0.6).map((p) => p.title)).toEqual(["Parking permits"]);
  });

  it("answers with the no-answer text when no passage fits, and quotes as before with the floor off", async () => {
    const weak = passage(sad.title, sad.heading, sad.content, passageMatch("carta d'identità", sad, null));
    expect(await quote([weak], 0.5)).toBe(NOTHING_IT);
    expect(await quote([weak], 0.5, "en")).toBe(messages("en").extractiveNothing);
    expect(await quote([weak], 0)).toContain("Carta d'Identità");
    // A fitting passage after a weak one is quoted alone, with its own number.
    const good = { ...passage(IDENTITY_CARD.title, null, IDENTITY_CARD.content, passageMatch("carta d'identità", { ...IDENTITY_CARD, heading: null }, null)), index: 2 };
    const text = await quote([weak, good], 0.5);
    expect(text).toContain("[2]");
    expect(text).not.toContain("[1]");
    // A verified answer that does not fit is not quoted either.
    expect(await quote([{ ...weak, verified: true }], 0.5)).toBe(NOTHING_IT);
    // A close vector hit is, once QUOTES_MIN_SIMILARITY is set.
    const close = passage(sad.title, sad.heading, sad.content, passageMatch("home care for the elderly", sad, 0.8));
    expect(await quote([close], 0.5)).toBe(NOTHING_IT);
    expect(await quote([close], 0.5, "it", 0.6)).toContain("Carta d'Identità");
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

  const ask = async (question: string, o: { sources: string[]; floor: number; embeddings?: EmbeddingModel; quotesMinSimilarity?: number }) => {
    const found = await retrieve(sql, { embeddings: o.embeddings ?? null }, log, { tenantId, sourceIds: o.sources, access: ["public"], query: question });
    const text = await quote(found, o.floor, "it", o.quotesMinSimilarity);
    // The pages the answer quotes, by its [n] markers.
    const quoted = [...new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => found[Number(m[1]) - 1]!.title))];
    return { found, text, quoted };
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Comune");
    const source = async (name: string) => (await createSource(sql, tenantId, { name, type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
    [plain, embedded, cie] = [await source("Portale"), await source("Portale con vettori"), await source("Anagrafe")];
    const keywords = { sql, log, embeddings: null, allowPrivate: true };
    const vectors = { ...keywords, embeddings: topics };
    for (const [i, p] of PORTAL.entries()) {
      await upsertDocument(keywords, { id: plain, tenant_id: tenantId, access: ["public"] }, { externalId: `p${i}`, title: p.title, url: null, content: p.content });
      await upsertDocument(vectors, { id: embedded, tenant_id: tenantId, access: ["public"] }, { externalId: `v${i}`, title: p.title, url: null, content: p.content });
    }
    await upsertDocument(keywords, { id: cie, tenant_id: tenantId, access: ["public"] }, { externalId: "cie", title: IDENTITY_CARD.title, url: null, content: IDENTITY_CARD.content });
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
      expect(await quote(found, 0), q).not.toBe(NOTHING_IT);
    }
  });

  it("quotes the identity card page once the portal has one", async () => {
    expect((await ask("carta d'identità", { sources: [plain, cie], floor: 0.5 })).quoted).toEqual([IDENTITY_CARD.title]);
  });

  it("with embeddings, quotes a page in another language only once QUOTES_MIN_SIMILARITY is set", async () => {
    const q = "home care for my elderly father";
    // Off (the default): the nearest vector hit could be anything, so it is not quoted.
    expect((await ask(q, { sources: [embedded], floor: 0.25, embeddings: topics })).text).toBe(NOTHING_IT);
    expect((await ask(q, { sources: [embedded], floor: 0.25, embeddings: topics, quotesMinSimilarity: 0.6 })).quoted).toEqual([PORTAL[0]!.title]);
    // A question no page is close to is still judged by its words.
    const { found, text } = await ask("carta d'identità", { sources: [embedded], floor: 0.25, embeddings: topics, quotesMinSimilarity: 0.6 });
    expect(found.some((p) => p.match?.similarity === 0)).toBe(true);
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

describe.skipIf(!DB)("quotes-only relevance in runs (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let sourceId: string;
  const ORIGIN = "https://comune.example";

  const req = (method: string, path: string, o: { token?: string; body?: unknown } = {}) =>
    app.request(path, {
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
  const admin = (method: string, path: string, body: unknown, status: number) => json(req(method, `/v1/admin${path}`, { token: adminKey, body }), status);

  /** Asks through a widget and returns the answer and the run's stored passage count. */
  const run = async (assistantId: string, question: string) => {
    const widgetId = (await admin("POST", "/widgets", { assistantId, name: `w${Math.random()}`, allowedOrigins: [ORIGIN] }, 201)).widget.id;
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: `quotes-visitor-${Date.now()}-abcdefgh`, locale: "it" } }), 201)).token as string;
    const conv = (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
    const id = (await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: question } }), 202)).run.id as string;
    for (const end = Date.now() + 8000; Date.now() < end; ) {
      const [r] = await sql<{ status: string; source_count: number; content: string | null }[]>`
        SELECT r.status, r.source_count, m.content FROM runs r LEFT JOIN messages m ON m.id = r.assistant_message_id WHERE r.id = ${id}`;
      if (r?.status === "completed") return r;
      await new Promise((ok) => setTimeout(ok, 30));
    }
    throw new Error("the run did not end");
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const env = { SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" };
    const defaults = loadConfig(env);
    expect(defaults.QUOTES_MIN_RELEVANCE).toBe(0.25);
    expect(defaults.QUOTES_MIN_SIMILARITY).toBe(0);
    // QUOTES_MIN_SIMILARITY set, with embeddings: a close vector hit in another language is quoted. The
    // models are the ones the server builds from its configuration (quotes only), with the toy
    // embeddings model for searches and documents, and a counting language model for one test.
    const cfg = loadConfig({ ...env, QUOTES_MIN_SIMILARITY: "0.6" });
    s = createServices(cfg, { sql, log: createLogger("silent") });
    (s.models as { embeddings: EmbeddingModel | null }).embeddings = topics;
    s.ingest.embeddings = topics;
    s.models.register(new Counter(), ["counter"]);
    await s.bus.listen();
    app = createApp(s);
    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    sourceId = (await admin("POST", "/sources", { name: "Portale", type: "manual" }, 201)).id;
    for (const p of PORTAL) await admin("PUT", `/sources/${sourceId}/documents`, { title: p.title, content: p.content }, 200);
  });

  afterAll(async () => {
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("says nothing was found for an unrelated question, counted as unanswered; quotes a related one", async () => {
    const a = await admin("POST", "/assistants", { name: "Comune", sourceIds: [sourceId], followUps: false, queryRewrite: false }, 201);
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
    const a = await admin("POST", "/assistants", { name: "Comune (vettori)", sourceIds: [sourceId], followUps: false, queryRewrite: false }, 201);
    expect((await run(a.id, "home care for my elderly father")).content).toContain("assistenza domiciliare offre aiuto");
    expect((await admin("POST", "/assistants/preview", { assistantId: a.id, question: "home care for my elderly father" }, 200)).answer).toContain("assistenza domiciliare offre aiuto");
  });

  it("quotes a verified answer asked in the words of one of its other questions", async () => {
    const answers = (await admin("POST", "/sources", { name: "Risposte verificate", type: "answers" }, 201)).id;
    await admin("PUT", `/sources/${answers}/answers`, {
      question: "Come faccio una segnalazione?\nCome segnalo un lampione spento o una buca in strada?",
      answer: "Usa il servizio online «Segnalazioni» o chiama l'Ufficio Tecnico.",
    }, 200);
    const a = await admin("POST", "/assistants", { name: "Segnalazioni", sourceIds: [answers, sourceId], followUps: false, queryRewrite: false }, 201);
    const r = await run(a.id, "c'è un lampione spento in via Roma");
    expect(r.content, r.content ?? "").toContain("servizio online «Segnalazioni»");
  });

  it("follows the assistant's own floor over the server's", async () => {
    const off = await admin("POST", "/assistants", { name: "Senza soglia", sourceIds: [sourceId], followUps: false, queryRewrite: false, style: { quotesMinRelevance: 0 } }, 201);
    expect(off.style.quotesMinRelevance).toBe(0);
    expect((await run(off.id, "ho perso la carta d'identità")).content).toContain("Carta d'Identità");
    await admin("POST", "/assistants", { name: "Fuori scala", sourceIds: [sourceId], style: { quotesMinRelevance: 1.5 } }, 400);
  });

  it("leaves answers with a language model as they were: the model gets the passages", async () => {
    const a = await admin("POST", "/assistants", { name: "Con modello", modelAlias: "counter", sourceIds: [sourceId], followUps: false, queryRewrite: false }, 201);
    const r = await run(a.id, "ho perso la carta d'identità");
    expect(r.content).toMatch(/^[1-9]\d* passages$/);
    expect(r.source_count).toBeGreaterThan(0);
  });
});
