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
import { passageMatch, quotable, quotablePassages } from "../src/knowledge/relevance.js";
import { retrieve } from "../src/knowledge/retrieve.js";
import { createLogger } from "../src/lib/log.js";
import { ExtractiveChat } from "../src/models/extractive.js";
import { ModelRegistry } from "../src/models/registry.js";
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

async function quote(sources: SourcePassage[], quotesFloor: number, language = "it"): Promise<string> {
  let text = "";
  for await (const c of new ExtractiveChat().stream({ system: "", messages: [], question: "", sources, maxOutputTokens: 100, signal: new AbortController().signal, language, quotesFloor })) {
    if (c.type === "text") text += c.text;
  }
  return text;
}

describe("quotes-only relevance", () => {
  const sad = { title: PORTAL[0]!.title, heading: `${PORTAL[0]!.title} › Cosa serve`, content: "Domanda sottoscritta dal diretto interessato con copia della Carta d'Identità e della Tessera Sanitaria." };

  it("scores a passage by how many of the matched words its title or heading has", () => {
    // The question's words are only in the text: the passage is about something else.
    expect(passageMatch("carta d'identità", sad, false)).toEqual({ topic: 0, similar: false });
    expect(passageMatch("carta d'identità", { title: IDENTITY_CARD.title, heading: null, content: IDENTITY_CARD.content }, false).topic).toBe(1);
    // Without accents and with another ending, as visitors type.
    expect(passageMatch("carta d'identita", { title: IDENTITY_CARD.title, heading: null, content: "" }, false).topic).toBe(1);
    expect(passageMatch("certificato di residenza", { title: "Certificati anagrafici", heading: null, content: "Il certificato di residenza si chiede online." }, false).topic).toBe(0.5);
    expect(passageMatch("palestra scolastica", { title: "Concessione palestre scolastiche", heading: null, content: "" }, false).topic).toBe(1);
    // Any language the keyword search reads: Chinese as character pairs (one pair, 理居, spans two words).
    expect(passageMatch("如何办理居住证", { title: "居住证办理", heading: null, content: "携带身份证到窗口办理居住证。" }, false).topic).toBe(0.75);
    expect(passageMatch("如何办理居住证", { title: "社区活动", heading: null, content: "办理居住证请先预约。" }, false).topic).toBe(0);
    // No shared word (another language, other words): nothing to judge by the words.
    expect(passageMatch("home care for the elderly", sad, true)).toEqual({ topic: null, similar: true });
  });

  it("quotes a passage at or above the floor, needs a word in the title, and leaves passages without data alone", () => {
    expect(quotable({ topic: 0.5, similar: false }, 0.5, true)).toBe(true);
    expect(quotable({ topic: 0.5, similar: false }, 0.51, true)).toBe(false);
    expect(quotable({ topic: 0, similar: true }, 0.01, true)).toBe(false);
    expect(quotable({ topic: 0, similar: false }, 0, true)).toBe(true);
    // Words shared with no passage (another language): only a vector hit above its similarity floor.
    expect(quotable({ topic: null, similar: true }, 0.5, false)).toBe(true);
    expect(quotable({ topic: null, similar: false }, 0.5, false)).toBe(false);
    // When other passages share words with the question, the words decide.
    expect(quotable({ topic: null, similar: true }, 0.5, true)).toBe(false);
    expect(quotable(undefined, 1, true)).toBe(true);
    const near = { match: { topic: null, similar: true } };
    expect(quotablePassages([near], 0.5)).toEqual([near]);
    expect(quotablePassages([near, { match: { topic: 0, similar: false } }], 0.5)).toEqual([]);
    expect(quotablePassages([near, { match: { topic: 0, similar: false } }], 0)).toHaveLength(2);
  });

  it("answers with the no-answer text when no passage fits, and quotes as before with the floor off", async () => {
    const weak = passage(sad.title, sad.heading, sad.content, passageMatch("carta d'identità", sad, false));
    expect(await quote([weak], 0.5)).toBe(NOTHING_IT);
    expect(await quote([weak], 0.5, "en")).toBe(messages("en").extractiveNothing);
    expect(await quote([weak], 0)).toContain("Carta d'Identità");
    // A fitting passage after a weak one is quoted alone, with its own number.
    const good = { ...passage(IDENTITY_CARD.title, null, IDENTITY_CARD.content, passageMatch("carta d'identità", { ...IDENTITY_CARD, heading: null }, false)), index: 2 };
    const text = await quote([weak, good], 0.5);
    expect(text).toContain("[2]");
    expect(text).not.toContain("[1]");
    // A verified answer that does not fit is not quoted either.
    expect(await quote([{ ...weak, verified: true }], 0.5)).toBe(NOTHING_IT);
  });
});

/** Two topics, so a vector search can match an English question to the Italian home-care page. */
const homeCare = (t: string) => /domiciliare|home care/i.test(t);
const topics: EmbeddingModel = { id: "topics", model: "topics-2", embed: async (texts) => texts.map((t) => (homeCare(t) ? [1, 0] : [0, 1])) };

describe.skipIf(!DB)("quotes-only relevance on a municipal portal (postgres)", () => {
  let sql: Sql;
  let tenantId: string;
  let plain: string;
  let embedded: string;
  let cie: string;

  const ask = async (question: string, o: { sources: string[]; floor: number; embeddings?: EmbeddingModel; minSimilarity?: number }) => {
    const found = await retrieve(sql, { embeddings: o.embeddings ?? null, ...(o.minSimilarity ? { minSimilarity: o.minSimilarity } : {}) }, log, { tenantId, sourceIds: o.sources, access: ["public"], query: question });
    const text = await quote(found, o.floor);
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

  it("quotes the right page for related questions and nothing for unrelated ones (keyword search only)", async () => {
    for (const [q, page] of RELATED) {
      expect((await ask(q, { sources: [plain], floor: 0.5 })).quoted, q).toEqual([page]);
    }
    for (const q of UNRELATED) {
      const { found, text } = await ask(q, { sources: [plain], floor: 0.5 });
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

  it("with embeddings, quotes a page in another language only above the similarity floor", async () => {
    const q = "home care for my elderly father";
    // No similarity floor: the nearest vector hit could be anything, so it is not quoted.
    expect((await ask(q, { sources: [embedded], floor: 0.5, embeddings: topics })).text).toBe(NOTHING_IT);
    expect((await ask(q, { sources: [embedded], floor: 0.5, embeddings: topics, minSimilarity: 0.5 })).quoted).toEqual([PORTAL[0]!.title]);
    // Same-language questions are still judged by their words.
    expect((await ask("carta d'identità", { sources: [embedded], floor: 0.5, embeddings: topics, minSimilarity: 0.5 })).text).toBe(NOTHING_IT);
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
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    expect(cfg.QUOTES_MIN_RELEVANCE).toBe(0.5);
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }, { quotesMinRelevance: cfg.QUOTES_MIN_RELEVANCE });
    models.register(new Counter(), ["counter"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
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
