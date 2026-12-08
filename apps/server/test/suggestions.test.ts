/**
 * Suggested questions by what the sources answer (1.0.43, plan row 44): the choice per language and mode, the
 * check job (the quoting mode's own selection at the run's floor, with the search a run gets now and with the
 * keyword search alone), the public config's lists and flags, Insights' "Add to suggested questions", and the
 * visitor's-words mark of verified answers. The API part needs TEST_DATABASE_URL (the schema is dropped and
 * recreated); it is skipped otherwise.
 */
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, getAssistant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { visitorWords } from "../src/knowledge/answers.js";
import { ingestSource } from "../src/knowledge/ingest.js";
import type { JobRow } from "../src/knowledge/jobs.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, EmbeddingModel } from "../src/models/types.js";
import { answerOnce } from "../src/runs/answer.js";
import { checkSuggestionsJob, checkText } from "../src/suggestions/check.js";
import { chooseSuggestions, suggestionKey, type Candidate, type Checked } from "../src/suggestions/choose.js";
import { chosenLists } from "../src/suggestions/lists.js";
import { scheduleSuggestionChecks } from "../src/suggestions/queue.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
/** A page server for the sync case, on a port of this suite's range. */
const PAGES_PORT = Number(process.env.SUGGESTIONS_TEST_PORT ?? 8930);

const typed = (...texts: string[]): Candidate[] => texts.map((text) => ({ text, origin: "typed" }));
const feed = (...texts: string[]): Candidate[] => texts.map((text) => ({ text, origin: "feed" }));
const answers = (...texts: string[]): Candidate[] => texts.map((text) => ({ text, origin: "answers" }));
const checked = (m: Record<string, Checked>) => (t: string) => m[t];
const READY: Checked = { answered: true, quotesReady: true };
const ANSWERED: Checked = { answered: true, quotesReady: false };
const NONE: Checked = { answered: false, quotesReady: false };
const texts = (r: { item: Candidate }[]) => r.map((x) => x.item.text);

describe("choosing the suggested questions", () => {
  it("keeps typed questions first, then feed items, then verified answers, without duplicates, up to six", () => {
    const all = checked({ A: READY, B: READY, "Café opening": READY, F1: READY, F2: READY, V1: READY, V2: READY, V3: READY });
    const r = chooseSuggestions({ typed: typed("A", "B", "Café opening"), feed: feed("F1", " cafe  OPENING ", "F2"), answers: answers("V1", "a", "V2", "V3") }, all, "model");
    expect(texts(r)).toEqual(["A", "B", "Café opening", "F1", "F2", "V1"]);
    expect(chooseSuggestions({ typed: typed("A", "B") }, all, "model", 1).map((x) => x.item.text)).toEqual(["A"]);
    // Accents are dropped only on Latin letters: two different Japanese words stay apart.
    expect(suggestionKey("Città")).toBe(suggestionKey("citta"));
    expect(suggestionKey("がく")).not.toBe(suggestionKey("かく"));
  });

  it("leaves out hidden items, and with a model the feed and answers the sources do not answer", () => {
    const r = chooseSuggestions(
      { typed: typed("Typed, no answer", "Typed, unchecked"), feed: [{ text: "Hidden", origin: "feed", hidden: true }, ...feed("Feed, no answer", "Feed, answered")], answers: answers("Answer, unchecked") },
      checked({ "Typed, no answer": NONE, Hidden: READY, "Feed, no answer": NONE, "Feed, answered": ANSWERED }),
      "model",
    );
    // Typed questions always show while a model answers (the console flags those without an answer).
    expect(texts(r)).toEqual(["Typed, no answer", "Typed, unchecked", "Feed, answered"]);
    expect(r.map((x) => x.quotesReady)).toEqual([false, false, false]);
  });

  it("shows only questions ready for quotes while answers are only quotes; one not checked yet is hidden", () => {
    const check = checked({ Ready: READY, "Vector only": ANSWERED, None: NONE, "Feed ready": READY });
    const r = chooseSuggestions({ typed: typed("Unchecked", "Ready", "Vector only", "None"), feed: feed("Feed ready") }, check, "quotes");
    expect(texts(r)).toEqual(["Ready", "Feed ready"]);
    expect(r.every((x) => x.quotesReady)).toBe(true);
    expect(chooseSuggestions({ typed: typed("Unchecked") }, () => undefined, "quotes")).toEqual([]);
  });

  it("chooses each language from its own list, never another's, with flags in list order", () => {
    const check = { get: checked({ Orari: READY, Costi: ANSWERED, Hours: NONE }) };
    const versions = { en: { greeting: "Hello", suggestions: ["Hours"] }, fr: { greeting: "Bonjour" } };
    const model = chosenLists("it", ["Orari", "Costi"], versions, check, "model");
    expect(model.main).toEqual({ suggestions: ["Orari", "Costi"], suggestionsQuotesReady: [true, false] });
    expect(model.texts.en).toEqual({ greeting: "Hello", suggestions: ["Hours"], suggestionsQuotesReady: [false] });
    const quotes = chosenLists("it", ["Orari", "Costi"], versions, check, "quotes");
    expect(quotes.main).toEqual({ suggestions: ["Orari"], suggestionsQuotesReady: [true] });
    // English has nothing ready: none, not the Italian list. A language with no list of its own gets none.
    expect(quotes.texts.en).toEqual({ greeting: "Hello", suggestions: [], suggestionsQuotesReady: [] });
    expect(quotes.texts.fr).toEqual({ greeting: "Bonjour" });
  });

  it("marks a verified answer's first question line as a visitor's words until it is rewritten", () => {
    const saved = { question: "When does the registry open?\nRegistry hours", question_from_visitor: true };
    expect(visitorWords(undefined, "When does it open?", { fromVisitor: true })).toBe(true);
    expect(visitorWords(undefined, "When does it open?", {})).toBe(false);
    // Rewritten before the first save.
    expect(visitorWords(undefined, "Registry office opening hours", { fromVisitor: true, questionFromVisitor: false })).toBe(false);
    // Kept while the first line stays; gone when it changes.
    expect(visitorWords(saved, "When does the registry open?", {})).toBe(true);
    expect(visitorWords(saved, "Registry office opening hours", {})).toBe(false);
    // A visitor's wording added to a team's answer as another line leaves the team's first line as it was.
    expect(visitorWords({ ...saved, question_from_visitor: false }, "When does the registry open?", { fromVisitor: true })).toBe(false);
  });
});

/** A language model that writes one sentence. */
class Writer implements ChatModel {
  readonly provider = "test";
  readonly model = "writer";
  readonly id = "writer";
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    yield { type: "text", text: "Written by a model." };
  }
}

describe.skipIf(!DB)("checks of suggested questions (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let models: ModelRegistry;
  let key = "";
  let tenantId = "";
  let pages: Server;
  /** The pages the llms.txt of the page server lists. */
  let listed = ["/passport.md", "/parking.md"];
  /** The embeddings provider fails (a run then searches by keywords only). */
  let embeddingsDown = false;
  const embeddings: EmbeddingModel = {
    id: "emb",
    model: "emb",
    async embed(texts) {
      if (embeddingsDown) throw new Error("embeddings provider down");
      // Every text alike: the vector search finds every passage, and only the quoting mode's floor tells them apart.
      return texts.map(() => [0.1, 0.2, 0.3]);
    },
  };

  const req = (method: string, path: string, body?: unknown, admin = true) =>
    app.request(path, {
      method,
      headers: { origin: SITE, ...(admin ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (r: Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status = 200) => json(req(method, `/v1/admin${path}`, body), status);
  const config = (widgetId: string) => json(req("GET", `/v1/widgets/${widgetId}/config`, undefined, false), 200);
  const widget = async (assistantId: string, extra: Record<string, unknown> = {}) =>
    (await admin("POST", "/widgets", { assistantId, name: "Site", allowedOrigins: [SITE], ...extra }, 201)).widget;
  /** Runs the waiting checks, as the worker would; returns how many there were. */
  const drain = async () => {
    const jobs = await sql<JobRow[]>`SELECT * FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' ORDER BY created_at`;
    for (const j of jobs) {
      await checkSuggestionsJob({ sql, models: s.models, log: s.log }, j);
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${j.id}`;
    }
    return jobs.length;
  };
  const view = (assistantId: string) => admin("GET", `/assistants/${assistantId}/suggestions`);
  const item = (v: { lists: { language: string | null; items: { text: string }[] }[] }, text: string) => v.lists.flatMap((l) => l.items).find((x) => x.text === text);
  /** Whether a run of the assistant in quotes would quote something for the text (anonymous visitor). */
  const quotes = async (assistantId: string, question: string) => {
    const a = (await getAssistant(sql, tenantId, assistantId))!;
    const r = await answerOnce({ sql, models: s.models, log: s.log }, { tenantId, assistant: a, question, access: [] });
    expect(r.deploymentId).toBe("extractive");
    return r.citations.length > 0;
  };

  let manual = "";
  let answersSrc = "";
  let verifiedId = "";
  const VERIFIED_Q = "Come rinnovo la carta d'identità?";
  const FLOOR_Q = "Orari sportello imprese";
  const VECTOR_Q = "Documento per viaggiare all'estero";
  const UNRELATED_Q = "Quanto costa il parcheggio allo stadio?";

  beforeAll(async () => {
    pages = createServer((rq, rs) => {
      const send = (type: string, body: string) => rs.writeHead(200, { "content-type": type }).end(body);
      if (rq.url === "/llms.txt") return send("text/plain", `# Comune\n\n${listed.map((p) => `- [${p}](${p})`).join("\n")}\n`);
      if (rq.url === "/passport.md") return send("text/markdown", "# Passaporto\n\nIl passaporto si richiede in questura su appuntamento.");
      if (rq.url === "/parking.md") return send("text/markdown", "# Parcheggi in centro\n\nI parcheggi a pagamento costano due euro l'ora.");
      rs.writeHead(404).end();
    });
    await new Promise<void>((r) => pages.listen(PAGES_PORT, "127.0.0.1", r));
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      INGEST_ALLOW_PRIVATE_NETWORKS: "true",
      DEFAULT_DAILY_TOKEN_BUDGET: "0",
    });
    // `standard`: a language model answers; `quotes`: only the quoting mode. The installation's floor is 0.5.
    models = new ModelRegistry(
      { deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], quotes: ["extractive"] } },
      { quotesMinRelevance: 0.5 },
    );
    models.register(new Writer(), ["standard"]);
    Object.assign(models, { embeddings });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
    manual = (await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${manual}/documents`, { title: "Sportello per le imprese", content: "Lo sportello riceve il martedì. Gli orari estivi cambiano a luglio." });
    answersSrc = (await admin("POST", "/sources", { name: "Risposte verificate", type: "answers" }, 201)).id;
    verifiedId = (await admin("PUT", `/sources/${answersSrc}/answers`, { question: VERIFIED_Q, answer: "Su appuntamento all'ufficio anagrafe, con una fototessera." })).id;
  });

  afterAll(async () => {
    pages?.close();
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("checks each suggestion with the quoting mode's own selection, at the assistant's floor, with both searches", async () => {
    const own = { sourceIds: [manual, answersSrc], modelAlias: "quotes", mainLanguage: "it" };
    const a = await admin("POST", "/assistants", { name: "Comune", ...own, suggestions: [VERIFIED_Q, FLOOR_Q, UNRELATED_Q] }, 201);
    // At floor 1 the business desk's page covers the question too little; at 0 every passage found is quoted.
    const strict = await admin("POST", "/assistants", { name: "Strict", ...own, suggestions: [FLOOR_Q], style: { quotesMinRelevance: 1 } }, 201);
    const open = await admin("POST", "/assistants", { name: "Open", ...own, suggestions: [VECTOR_Q], style: { quotesMinRelevance: 0 } }, 201);
    // Saving an assistant with suggestions asks for its check.
    expect(await drain()).toBe(3);
    const v = await view(a.id);
    expect(item(v, VERIFIED_Q)).toMatchObject({ origin: "typed", answered: true, quotesReady: true, shown: { model: true, quotes: true } });
    expect(item(v, FLOOR_Q)).toMatchObject({ answered: true, quotesReady: true });
    expect(item(v, UNRELATED_Q)).toMatchObject({ answered: false, quotesReady: false, shown: { model: true, quotes: false } });
    expect(v.checking).toBe(false);
    expect(v.checkedAt).toEqual(expect.any(String));
    const [stored] = await sql<{ verified_answer_id: string | null }[]>`SELECT verified_answer_id FROM suggestion_checks WHERE assistant_id = ${a.id} AND verified_answer_id IS NOT NULL`;
    expect(stored?.verified_answer_id).toBe(verifiedId);
    // Passages only below the floor: neither answered nor ready.
    expect(item(await view(strict.id), FLOOR_Q)).toMatchObject({ answered: false, quotesReady: false });
    // Found only by the vector search (no word in common): answered, but not with the keyword search alone.
    expect(item(await view(open.id), VECTOR_Q)).toMatchObject({ answered: true, quotesReady: false });
  });

  it("agrees with the quoting mode on the same fixtures: answered as a run now, ready as a run without the vector search", async () => {
    const own = { sourceIds: [manual, answersSrc], modelAlias: "quotes" };
    const cases = [
      { style: {}, text: VERIFIED_Q },
      { style: {}, text: FLOOR_Q },
      { style: {}, text: UNRELATED_Q },
      { style: { quotesMinRelevance: 1 }, text: FLOOR_Q },
      { style: { quotesMinRelevance: 0 }, text: VECTOR_Q },
      { style: { quotesMinRelevance: 0.75 }, text: FLOOR_Q },
    ];
    for (const c of cases) {
      const a = await admin("POST", "/assistants", { name: "Agree", ...own, style: c.style }, 201);
      const row = (await getAssistant(sql, tenantId, a.id))!;
      const r = await checkText({ sql, models: s.models, log: s.log }, row, c.text);
      expect(r.answered, `${c.text} at ${JSON.stringify(c.style)}`).toBe(await quotes(a.id, c.text));
      embeddingsDown = true;
      try {
        expect(r.quotesReady, `${c.text} at ${JSON.stringify(c.style)}, keywords only`).toBe(await quotes(a.id, c.text));
      } finally {
        embeddingsDown = false;
      }
    }
  });

  it("checks again after a verified answer is deleted, and after a sync removes the page", async () => {
    const pagesSrc = (await admin("POST", "/sources", { name: "Pagine", type: "sitemap", url: `http://127.0.0.1:${PAGES_PORT}/llms.txt` }, 201)).id;
    await ingestSource(s.ingest, tenantId, pagesSrc);
    const own = { sourceIds: [manual, answersSrc, pagesSrc], modelAlias: "quotes" };
    const a = await admin("POST", "/assistants", { name: "Later", ...own, suggestions: [VERIFIED_Q, "Parcheggi in centro: quanto costano?"] }, 201);
    await drain();
    expect(item(await view(a.id), VERIFIED_Q)).toMatchObject({ quotesReady: true });
    expect(item(await view(a.id), "Parcheggi in centro: quanto costano?")).toMatchObject({ answered: true });
    // A sync that changes nothing asks for nothing.
    await ingestSource(s.ingest, tenantId, pagesSrc);
    expect(await drain()).toBe(0);

    await admin("DELETE", `/sources/${answersSrc}/answers/${verifiedId}`, undefined, 204);
    expect(await drain()).toBeGreaterThan(0);
    expect(item(await view(a.id), VERIFIED_Q)).toMatchObject({ answered: false, quotesReady: false });

    listed = ["/passport.md"];
    await ingestSource(s.ingest, tenantId, pagesSrc);
    expect(await drain()).toBeGreaterThan(0);
    expect(item(await view(a.id), "Parcheggi in centro: quanto costano?")).toMatchObject({ answered: false, quotesReady: false });
    // Put back for the next cases.
    verifiedId = (await admin("PUT", `/sources/${answersSrc}/answers`, { question: VERIFIED_Q, answer: "Su appuntamento all'ufficio anagrafe, con una fototessera." })).id;
    await drain();
  });

  it("sends the lists of the mode answers are given in now, per language, with flags in list order", async () => {
    const own = { sourceIds: [manual, answersSrc], mainLanguage: "it" };
    const lists = { suggestions: [UNRELATED_Q, VERIFIED_Q], texts: { en: { greeting: "Hello", suggestions: ["Parking at the stadium?"] } } };
    const withModel = await admin("POST", "/assistants", { name: "Model", ...own, ...lists }, 201);
    const onlyQuotes = await admin("POST", "/assistants", { name: "Quotes", ...own, ...lists, modelAlias: "quotes" }, 201);
    const wm = await widget(withModel.id, { defaultLocale: "it" });
    const wq = await widget(onlyQuotes.id, { defaultLocale: "it" });
    // Not checked yet: typed questions show while a model answers, none while answers are only quotes.
    let m = await config(wm.id);
    expect(m.answerMode).toBeUndefined();
    expect(m.assistant).toMatchObject({ suggestions: [UNRELATED_Q, VERIFIED_Q], suggestionsQuotesReady: [false, false] });
    let q = await config(wq.id);
    expect(q.answerMode).toBe("quotes");
    expect(q.assistant).toMatchObject({ suggestions: [], suggestionsQuotesReady: [] });

    await drain();
    m = await config(wm.id);
    expect(m.assistant).toMatchObject({ suggestions: [UNRELATED_Q, VERIFIED_Q], suggestionsQuotesReady: [false, true] });
    expect(m.texts.en).toMatchObject({ suggestions: ["Parking at the stadium?"], suggestionsQuotesReady: [false] });
    q = await config(wq.id);
    expect(q.assistant).toMatchObject({ suggestions: [VERIFIED_Q], suggestionsQuotesReady: [true] });
    // English has nothing ready: no suggestions, not the Italian ones; the language stays offered.
    expect(q.texts.en).toMatchObject({ greeting: "Hello", suggestions: [], suggestionsQuotesReady: [] });
  });

  it("does not show visitors' top questions until a person adds one from Insights, masked, with where it came from", async () => {
    const a = await admin("POST", "/assistants", { name: "Insights", sourceIds: [manual, answersSrc], mainLanguage: "it", suggestions: [VERIFIED_Q], texts: { en: { greeting: "Hello" } } }, 201);
    const w = await widget(a.id, { defaultLocale: "it" });
    const asked = "Sportello imprese orari, scrivete a mario.rossi@example.com";
    const conv = newId("cnv");
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conv}, ${tenantId}, ${a.id}, ${w.id}, 'anon:v', 'anonymous')`;
    for (let i = 0; i < 5; i++) await sql`INSERT INTO messages (id, tenant_id, conversation_id, role, content, status) VALUES (${newId("msg")}, ${tenantId}, ${conv}, 'user', ${asked}, 'complete')`;
    await drain();
    const shown = async () => (await config(w.id)).assistant.suggestions as string[];
    expect(await shown()).toEqual([VERIFIED_Q]);

    const added = await admin("POST", `/assistants/${a.id}/suggestions`, { text: asked, fromVisitor: true });
    const masked = added.lists[0].items[1];
    expect(masked.text).not.toContain("mario.rossi@example.com");
    expect(masked).toMatchObject({ origin: "top-question", answered: null, quotesReady: null });
    expect(await shown()).toEqual([VERIFIED_Q, masked.text]);
    // The same question again changes nothing; a language without a version is refused.
    expect((await admin("POST", `/assistants/${a.id}/suggestions`, { text: asked, fromVisitor: true })).lists[0].items).toHaveLength(2);
    expect((await admin("POST", `/assistants/${a.id}/suggestions`, { text: "Hours?", language: "fr" }, 400)).error.details.reason).toBe("language_no_version");
    // Into the English version, rewritten by the person: no origin kept.
    const en = await admin("POST", `/assistants/${a.id}/suggestions`, { text: "Business desk hours", language: "en" });
    expect(en.lists.find((l: { language: string }) => l.language === "en").items).toEqual([expect.objectContaining({ text: "Business desk hours", origin: "typed" })]);

    // The mark goes once the text is edited.
    await drain();
    await admin("PATCH", `/assistants/${a.id}`, { suggestions: [VERIFIED_Q, "Orari dello sportello per le imprese"] });
    await drain();
    expect((await view(a.id)).lists[0].items.map((x: { origin: string }) => x.origin)).toEqual(["typed", "typed"]);
    expect(await sql`SELECT 1 FROM suggestion_origins WHERE assistant_id = ${a.id}`).toHaveLength(0);
    // A full list is refused.
    await admin("PATCH", `/assistants/${a.id}`, { suggestions: ["1?", "2?", "3?", "4?", "5?", "6?"] });
    expect((await admin("POST", `/assistants/${a.id}/suggestions`, { text: "7?" }, 400)).error.details.reason).toBe("suggestions_full");
  });

  it("keeps a verified answer's question marked as a visitor's words until its first line is rewritten", async () => {
    const put = (body: Record<string, unknown>) => admin("PUT", `/sources/${answersSrc}/answers`, { answer: "In Comune.", ...body });
    const copied = await put({ question: "dove si paga la tari? tel 333 1234567", fromVisitor: true });
    expect(copied.questionFromVisitor).toBe(true);
    expect(copied.question).not.toContain("333 1234567");
    // Another way of asking added under it: still the visitor's first line.
    expect((await put({ id: copied.id, question: `${copied.question}\nPagamento TARI` })).questionFromVisitor).toBe(true);
    expect((await put({ id: copied.id, question: "Dove si paga la TARI?" })).questionFromVisitor).toBe(false);
    // Rewritten in the dialog before the first save.
    expect((await put({ question: "Come si paga l'IMU?", fromVisitor: true, questionFromVisitor: false })).questionFromVisitor).toBe(false);
    expect((await admin("GET", `/sources/${answersSrc}/answers`)).every((x: { questionFromVisitor: unknown }) => typeof x.questionFromVisitor === "boolean")).toBe(true);
  });

  it("checks once a day the assistants that suggest something, and those never checked, each queued once", async () => {
    await drain();
    const a = await admin("POST", "/assistants", { name: "Daily", sourceIds: [manual], suggestions: [FLOOR_Q] }, 201);
    expect(await drain()).toBe(1);
    expect(await scheduleSuggestionChecks(sql)).toBe(0);
    await sql`UPDATE suggestion_runs SET checked_at = now() - interval '25 hours' WHERE assistant_id = ${a.id}`;
    expect(await scheduleSuggestionChecks(sql)).toBe(1);
    // Asked again while it waits: not queued twice.
    expect(await scheduleSuggestionChecks(sql)).toBe(0);
    expect(await drain()).toBe(1);
    const waiting = async (id: string) => (await sql`SELECT 1 FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' AND payload->>'assistantId' = ${id}`).length;
    // Saved before the upgrade: no result and no check waiting.
    const b = await admin("POST", "/assistants", { name: "Upgraded", sourceIds: [manual], suggestions: [FLOOR_Q] }, 201);
    await sql`DELETE FROM jobs WHERE type = 'check_suggestions' AND payload->>'assistantId' = ${b.id}`;
    expect((await sql`SELECT 1 FROM suggestion_runs WHERE assistant_id = ${b.id}`).length).toBe(0);
    expect(await scheduleSuggestionChecks(sql)).toBe(1);
    expect(await waiting(b.id)).toBe(1);
    expect(await drain()).toBe(1);
    // A check already waiting does not take the place of another assistant that is due (one per sweep here).
    const [first, second] = [a.id, b.id].sort();
    await sql`UPDATE suggestion_runs SET checked_at = now() - interval '25 hours' WHERE assistant_id = ANY(${[first!, second!]})`;
    expect(await scheduleSuggestionChecks(sql, 1)).toBe(1);
    expect([await waiting(first!), await waiting(second!)]).toEqual([1, 0]);
    expect(await scheduleSuggestionChecks(sql, 1)).toBe(1);
    expect([await waiting(first!), await waiting(second!)]).toEqual([1, 1]);
    expect(await drain()).toBe(2);
  });

  it("forgets when an assistant was checked with its results: the console shows it not checked, and the daily round takes it if the check asked for fails", async () => {
    await drain();
    const a = await admin("POST", "/assistants", { name: "Forgotten", sourceIds: [manual], suggestions: [FLOOR_Q] }, 201);
    expect(await drain()).toBe(1);
    expect((await view(a.id)).checkedAt).toEqual(expect.any(String));
    await admin("PATCH", `/assistants/${a.id}`, { guardrails: { blockedTerms: ["parcheggio"] } });
    expect(await view(a.id)).toMatchObject({ checkedAt: null, checking: true });
    // The check it asked for fails for good: the next daily round takes the assistant again.
    const waiting = sql`SELECT 1 FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' AND payload->>'assistantId' = ${a.id}`;
    await sql`UPDATE jobs SET status = 'failed' WHERE type = 'check_suggestions' AND status = 'queued' AND payload->>'assistantId' = ${a.id}`;
    await scheduleSuggestionChecks(sql);
    expect((await waiting).length).toBe(1);
    await drain();
  });
});
