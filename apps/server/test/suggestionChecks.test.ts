/**
 * The check of suggested questions against the sources when other work happens meanwhile (1.0.43, plan row 44): a
 * question added from Insights during a check, two checks of one assistant at once in either order (several workers),
 * and an item shown again after it was hidden. A gated embeddings model holds a check in the middle. Needs
 * TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey, updateAssistant } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { ingestSource } from "../src/knowledge/ingest.js";
import { enqueueJob, JobWorker, type JobRow } from "../src/knowledge/jobs.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, EmbeddingModel } from "../src/models/types.js";
import { checkSuggestions, checkSuggestionsJob } from "../src/suggestions/check.js";
import { loadChecks } from "../src/suggestions/lists.js";
import { requestSuggestionCheck } from "../src/suggestions/queue.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
/** The feed's server, on a port of this suite's range. */
const FEED_PORT = Number(process.env.SUGGESTION_CHECKS_TEST_PORT ?? 8933);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

describe.skipIf(!DB)("checks of suggested questions while other work goes on (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let tenantId = "";
  let feedServer: Server;
  /** The items of the news API (`/news`). */
  let news: Record<string, unknown>[] = [];
  /** While set, an embed call waits for it (after `gateAfter` calls let through): a check held in the middle. */
  let gate: Promise<void> | null = null;
  let gateAfter = 0;
  let entered: () => void = () => {};
  /** What the embeddings model was given. */
  const embedded: string[] = [];
  const embeddings: EmbeddingModel = {
    id: "emb",
    model: "emb",
    async embed(texts) {
      embedded.push(...texts);
      if (gate && gateAfter > 0) gateAfter--;
      else if (gate) {
        const g = gate;
        gate = null;
        entered();
        await g;
      }
      return texts.map(() => [0.1, 0.2, 0.3]);
    },
  };
  /** Checks held by hold(), let go and settled after each test, also one that failed. */
  const held: { release: () => void; running: Promise<unknown> }[] = [];
  /**
   * Holds the next check after `after` searches; returns when it is held, with the function that lets it go on.
   * A check that ends or fails before it is held fails here at once.
   */
  const hold = async (run: () => Promise<unknown>, after = 0) => {
    let release: () => void = () => {};
    gateAfter = after;
    gate = new Promise<void>((r) => (release = r));
    const inside = new Promise<void>((r) => (entered = r));
    const running = run();
    held.push({ release, running });
    const early = running.then(() => Promise.reject(new Error("the check ended before it was held")));
    early.catch(() => {});
    await Promise.race([inside, early]);
    return async () => {
      release();
      return running;
    };
  };
  afterEach(async () => {
    gate = null;
    gateAfter = 0;
    for (const h of held.splice(0)) {
      h.release();
      await h.running.catch(() => {});
    }
  });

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
  const widget = async (assistantId: string) => (await admin("POST", "/widgets", { assistantId, name: "Site", allowedOrigins: [SITE], defaultLocale: "it" }, 201)).widget;
  const queued = async (assistantId: string) =>
    (await sql`SELECT 1 FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' AND payload->>'assistantId' = ${assistantId}`).length;
  const drain = async () => {
    const jobs = await sql<JobRow[]>`SELECT * FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' ORDER BY created_at`;
    for (const j of jobs) {
      await checkSuggestionsJob({ sql, models: s.models, log: s.log }, j);
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${j.id}`;
    }
    return jobs.length;
  };
  const check = (assistantId: string) => checkSuggestions({ sql, models: s.models, log: s.log }, tenantId, assistantId);
  /** A worker that runs the checks, as the server's. */
  const worker = () => new JobWorker(sql, s.log, { check_suggestions: (job) => checkSuggestionsJob({ sql, models: s.models, log: s.log }, job) });
  /** Answers of the assistant citing the verified answer, for three visitors. */
  const cite = async (assistantId: string, widgetId: string, answerId: string) => {
    const [doc] = await sql<{ document_id: string }[]>`SELECT document_id FROM verified_answers WHERE id = ${answerId}`;
    for (const v of ["anon:c1", "anon:c2", "anon:c3"]) {
      const conv = newId("conv");
      await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conv}, ${tenantId}, ${assistantId}, ${widgetId}, ${v}, 'anonymous')`;
      await sql`
        INSERT INTO messages (id, tenant_id, conversation_id, role, content, status, citations)
        VALUES (${newId("msg")}, ${tenantId}, ${conv}, 'assistant', 'A', 'complete', ${sql.json([{ index: 1, documentId: doc!.document_id, title: "Q", url: null, snippet: "A", verified: true }])})`;
    }
  };

  beforeAll(async () => {
    feedServer = createServer((rq, rs) => {
      const items = rq.url === "/news" ? news : [{ id: "n/2", lang: "it", title: "Iscrizione asilo nido", data: { rank: 1 } }];
      rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items }));
    });
    await new Promise<void>((r) => feedServer.listen(FEED_PORT, "127.0.0.1", r));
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
    // `standard`: a language model answers; `quotes`: only the quoting mode.
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], quotes: ["extractive"] } }, { quotesMinRelevance: 0.5 });
    models.register(new Writer(), ["standard"]);
    Object.assign(models, { embeddings });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
  });

  afterAll(async () => {
    feedServer?.close();
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("keeps where a question came from when Insights adds it while a check runs", async () => {
    const src = (await admin("POST", "/sources", { name: "Sito", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${src}/documents`, { title: "Sportello imprese", content: "Lo sportello imprese riceve il martedì." });
    const a = await admin("POST", "/assistants", { name: "Insights", mainLanguage: "it", sourceIds: [src], suggestions: ["Orari sportello imprese"] }, 201);
    await drain();
    const go = await hold(() => check(a.id));
    const added = await admin("POST", `/assistants/${a.id}/suggestions`, { text: "quando apre lo sportello imprese", fromVisitor: true });
    expect(added.lists[0].items.map((x: { origin: string }) => x.origin)).toEqual(["typed", "top-question"]);
    await go();
    await drain();
    const v = await admin("GET", `/assistants/${a.id}/suggestions`);
    expect(v.lists[0].items.map((x: { origin: string }) => x.origin)).toEqual(["typed", "top-question"]);
  });

  it("never lets a check that started earlier overwrite a newer one (several workers)", async () => {
    const src = (await admin("POST", "/sources", { name: "Mensa", type: "manual" }, 201)).id;
    const a = await admin("POST", "/assistants", { name: "Workers", mainLanguage: "it", modelAlias: "quotes", sourceIds: [src], suggestions: ["Iscrizione mensa scolastica", "Pagamento della TARI"] }, 201);
    const w = await widget(a.id);
    await drain();
    // Check A searches the first question before the page exists, then waits on the second.
    const go = await hold(() => check(a.id), 1);
    // The page is published; check B (another worker) runs at once and finds it.
    await admin("PUT", `/sources/${src}/documents`, { title: "Iscrizione mensa scolastica", content: "L'iscrizione alla mensa scolastica si fa online entro settembre." });
    expect(await drain()).toBe(1);
    expect((await config(w.id)).assistant.suggestions).toEqual(["Iscrizione mensa scolastica"]);
    // A ends later with what it saw before the page: it does not replace B's results.
    await go();
    expect((await config(w.id)).assistant.suggestions).toEqual(["Iscrizione mensa scolastica"]);
  });

  it("lets a check that started later write when an earlier one ends first", async () => {
    const src = (await admin("POST", "/sources", { name: "Trasporto", type: "manual" }, 201)).id;
    const a = await admin("POST", "/assistants", { name: "Order", mainLanguage: "it", modelAlias: "quotes", sourceIds: [src], suggestions: ["Iscrizione trasporto scolastico", "Pagamento della TARI"] }, 201);
    const w = await widget(a.id);
    await drain();
    // Check A searches the first question before the page exists, then waits on the second.
    const goA = await hold(() => check(a.id), 1);
    await admin("PUT", `/sources/${src}/documents`, { title: "Iscrizione trasporto scolastico", content: "L'iscrizione al trasporto scolastico si fa online entro luglio." });
    // Check B starts once the page exists and waits before its first search.
    const goB = await hold(() => check(a.id));
    await goA();
    // B ends last with the newer results: they are written.
    expect(await goB()).toBeGreaterThan(0);
    expect((await config(w.id)).assistant.suggestions).toEqual(["Iscrizione trasporto scolastico"]);
    await drain();
  });

  it("checks an item again when it is shown again after a check ran while it was hidden, for every assistant that shows the feed", async () => {
    const src = (await admin("POST", "/sources", { name: "Nido", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${src}/documents`, { title: "Iscrizione asilo nido", content: "L'iscrizione all'asilo nido si fa online a maggio." });
    const feed = (await admin("POST", "/sources", { name: "Ricercati", type: "suggestions", url: `http://127.0.0.1:${FEED_PORT}/feed` }, 201)).id;
    await ingestSource(s.ingest, tenantId, feed);
    const both = { feedSourceId: feed, verifiedAnswers: false };
    const a = await admin("POST", "/assistants", { name: "Hide", mainLanguage: "it", sourceIds: [src], suggestions: ["Orari"], suggestionSources: both }, 201);
    const b = await admin("POST", "/assistants", { name: "Hide too", mainLanguage: "it", sourceIds: [src], suggestions: ["Tributi"], suggestionSources: both }, 201);
    const [wa, wb] = [await widget(a.id), await widget(b.id)];
    await drain();
    for (const w of [wa, wb]) expect((await config(w.id)).assistant.suggestions).toContain("Iscrizione asilo nido");
    const item = (await admin("GET", `/assistants/${a.id}/suggestions`)).lists[0].items.find((x: { text: string; itemId?: string }) => x.itemId);
    // Hidden for every assistant of the feed; hiding queues no check.
    await admin("PATCH", `/assistants/${a.id}/suggestions/${item.itemId}`, { hidden: true });
    expect((await config(wb.id)).assistant.suggestions).not.toContain("Iscrizione asilo nido");
    expect([await queued(a.id), await queued(b.id)]).toEqual([0, 0]);
    // A check of each while it is hidden leaves it unchecked.
    await admin("PATCH", `/assistants/${a.id}`, { suggestions: ["Orari", "Anagrafe"] });
    await admin("PATCH", `/assistants/${b.id}`, { suggestions: ["Tributi", "Anagrafe"] });
    await drain();
    await admin("PATCH", `/assistants/${a.id}/suggestions/${item.itemId}`, { hidden: false });
    expect([await queued(a.id), await queued(b.id)]).toEqual([1, 1]);
    await drain();
    for (const w of [wa, wb]) expect((await config(w.id)).assistant.suggestions).toContain("Iscrizione asilo nido");
  });

  it("publishes verified-answer items with the results of the check that counted them: an earlier check ending later leaves them", async () => {
    const src = (await admin("POST", "/sources", { name: "Risposte", type: "answers" }, 201)).id;
    const PASS = "Come si richiede il contrassegno disabili?";
    const BINS = "Dove si ritirano i sacchi della differenziata?";
    const pass = await admin("PUT", `/sources/${src}/answers`, { question: PASS, answer: "All'ufficio mobilità, con il certificato medico." });
    const bins = await admin("PUT", `/sources/${src}/answers`, { question: BINS, answer: "All'ecocentro comunale, con la tessera sanitaria." });
    const a = await admin("POST", "/assistants", { name: "Answers", mainLanguage: "it", sourceIds: [src], suggestions: ["Orari"] }, 201);
    const w = await widget(a.id);
    for (const v of [pass, bins]) await cite(a.id, w.id, v.id);
    await drain();
    // Check A reads the assistant with the option off and is held; the option is turned on and check B publishes.
    const go = await hold(() => check(a.id));
    await admin("PATCH", `/assistants/${a.id}`, { suggestionSources: { feedSourceId: null, verifiedAnswers: true } });
    expect(await drain()).toBe(1);
    expect([...(await config(w.id)).assistant.suggestions].sort()).toEqual(["Orari", BINS, PASS].sort());
    // A ends later with the option off: it removes none of B's items.
    expect(await go()).toBe(0);
    expect([...(await config(w.id)).assistant.suggestions].sort()).toEqual(["Orari", BINS, PASS].sort());
    // A current check with the option off removes the items that show and keeps the hidden ones.
    const item = (await admin("GET", `/assistants/${a.id}/suggestions`)).lists[0].items.find((x: { text: string }) => x.text === BINS);
    await admin("PATCH", `/assistants/${a.id}/suggestions/${item.itemId}`, { hidden: true });
    await admin("PATCH", `/assistants/${a.id}`, { suggestionSources: { feedSourceId: null, verifiedAnswers: false } });
    expect(await drain()).toBe(1);
    expect(await sql`SELECT text, hidden FROM suggestion_items WHERE assistant_id = ${a.id}`).toEqual([{ text: BINS, hidden: true }]);
  });

  it("writes the verified-answer items a check counts with its results: none while it runs, none when it writes nothing", async () => {
    const src = (await admin("POST", "/sources", { name: "Risposte contate", type: "answers" }, 201)).id;
    const ZTL = "Come si chiede il permesso per la ZTL?";
    const BULKY = "Come si prenota il ritiro degli ingombranti?";
    const ztl = await admin("PUT", `/sources/${src}/answers`, { question: ZTL, answer: "Online, con la targa del veicolo." });
    const bulky = await admin("PUT", `/sources/${src}/answers`, { question: BULKY, answer: "Chiamando il numero verde dell'azienda dei rifiuti." });
    const a = await admin("POST", "/assistants", { name: "Counted", mainLanguage: "it", sourceIds: [src], suggestionSources: { feedSourceId: null, verifiedAnswers: true } }, 201);
    const w = await widget(a.id);
    await cite(a.id, w.id, ztl.id);
    await drain();
    const items = async () => (await sql<{ text: string }[]>`SELECT text FROM suggestion_items WHERE assistant_id = ${a.id} ORDER BY text`).map((r) => r.text);
    expect(await items()).toEqual([ZTL]);
    // The second answer is cited too: a check counts both and is held in its search.
    await cite(a.id, w.id, bulky.id);
    const go = await hold(() => check(a.id));
    expect(await items()).toEqual([ZTL]);
    // A change sets its results aside: it writes nothing, its items neither.
    await admin("PATCH", `/assistants/${a.id}`, { guardrails: { blockedTerms: ["parcheggio"] } });
    expect(await go()).toBe(0);
    expect(await items()).toEqual([ZTL]);
    expect(await drain()).toBe(1);
    expect(await items()).toEqual([ZTL, BULKY]);
  });

  it("never shows a verified answer's earlier wording that a check running when its first line was rewritten writes", async () => {
    const src = (await admin("POST", "/sources", { name: "Risposte corrette", type: "answers" }, 201)).id;
    const OLD = "Dove si chiede la carta per i servizi?";
    const NEW = "Dove si richiede la tessera dei servizi comunali?";
    const card = await admin("PUT", `/sources/${src}/answers`, { question: OLD, answer: "All'ufficio relazioni con il pubblico." });
    const a = await admin("POST", "/assistants", { name: "Corrected", mainLanguage: "it", sourceIds: [src], suggestionSources: { feedSourceId: null, verifiedAnswers: true } }, 201);
    const w = await widget(a.id);
    await cite(a.id, w.id, card.id);
    await drain();
    expect((await config(w.id)).assistant.suggestions).toEqual([OLD]);
    // A check reads the first line and is held in its search; the line is rewritten meanwhile.
    const go = await hold(() => check(a.id));
    await admin("PUT", `/sources/${src}/answers`, { id: card.id, question: NEW, answer: "All'ufficio relazioni con il pubblico." });
    expect(await queued(a.id)).toBe(1);
    // It ends and writes the earlier line: not shown.
    expect(await go()).toBeGreaterThan(0);
    expect((await sql`SELECT text FROM suggestion_items WHERE assistant_id = ${a.id}`).map((r) => r.text)).toEqual([OLD]);
    expect((await config(w.id)).assistant.suggestions).toEqual([]);
    expect(await drain()).toBe(1);
    expect((await config(w.id)).assistant.suggestions).toEqual([NEW]);
  });

  it("forgets the results of earlier sources or blocked terms at once, also of a deleted source; a check of the earlier ones that ends later writes nothing", async () => {
    const before = (await admin("POST", "/sources", { name: "Vecchio sito", type: "manual" }, 201)).id;
    const after = (await admin("POST", "/sources", { name: "Nuovo sito", type: "manual" }, 201)).id;
    const CAMP = "Iscrizione al centro estivo";
    await admin("PUT", `/sources/${before}/documents`, { title: CAMP, content: "L'iscrizione al centro estivo si fa online entro maggio." });
    const a = await admin("POST", "/assistants", { name: "Sources", mainLanguage: "it", modelAlias: "quotes", sourceIds: [before], suggestions: [CAMP, "Pagamento della TARI"] }, 201);
    const w = await widget(a.id);
    await drain();
    expect((await config(w.id)).assistant.suggestions).toEqual([CAMP]);
    // A check of the earlier sources is held; the sources change meanwhile: their results no longer count.
    const go = await hold(() => check(a.id));
    await admin("PATCH", `/assistants/${a.id}`, { sourceIds: [after] });
    expect((await config(w.id)).assistant.suggestions).toEqual([]);
    // The held check ends with what the earlier sources answer: it writes nothing.
    expect(await go()).toBe(0);
    expect((await config(w.id)).assistant.suggestions).toEqual([]);
    expect(await drain()).toBe(1);
    expect((await config(w.id)).assistant.suggestions).toEqual([]);
    // Back on the earlier sources, then a blocked term: off before its check runs.
    await admin("PATCH", `/assistants/${a.id}`, { sourceIds: [before] });
    await drain();
    expect((await config(w.id)).assistant.suggestions).toEqual([CAMP]);
    await admin("PATCH", `/assistants/${a.id}`, { guardrails: { blockedTerms: ["centro estivo"] } });
    expect((await config(w.id)).assistant.suggestions).toEqual([]);
    expect(await drain()).toBe(1);
    expect((await config(w.id)).assistant.suggestions).toEqual([]);
    // The source deleted: the same.
    await admin("PATCH", `/assistants/${a.id}`, { guardrails: { blockedTerms: [] } });
    await drain();
    expect((await config(w.id)).assistant.suggestions).toEqual([CAMP]);
    expect((await req("DELETE", `/v1/admin/sources/${before}`)).status).toBe(204);
    expect((await config(w.id)).assistant.suggestions).toEqual([]);
    expect(await drain()).toBe(1);
  });

  it("forgets the results when the masking of personal data changes and checks again; a check with the earlier masking writes nothing", async () => {
    const src = (await admin("POST", "/sources", { name: "Tributi", type: "manual" }, 201)).id;
    const TARI = "Pagamento della TARI";
    await admin("PUT", `/sources/${src}/documents`, { title: TARI, content: "Il pagamento della TARI si fa con il modello F24." });
    const a = await admin("POST", "/assistants", { name: "Masking", mainLanguage: "it", modelAlias: "quotes", sourceIds: [src], suggestions: [TARI] }, 201);
    const w = await widget(a.id);
    await drain();
    expect((await config(w.id)).assistant.suggestions).toEqual([TARI]);
    // The search models get other words now: the results of the earlier ones no longer count.
    const go = await hold(() => check(a.id));
    await admin("PATCH", `/assistants/${a.id}`, { redactPii: true });
    expect(await queued(a.id)).toBe(1);
    expect((await config(w.id)).assistant.suggestions).toEqual([]);
    expect(await go()).toBe(0);
    expect(await drain()).toBe(1);
    expect((await config(w.id)).assistant.suggestions).toEqual([TARI]);
  });

  /**
   * Holds each write of `table` (by default where a check records its run, under the assistant's lock) inside its
   * transaction until open(); waiting(n): n writes wait there.
   */
  const writeGate = async (table = "suggestion_runs", event = "INSERT") => {
    await sql.unsafe("CREATE FUNCTION test_wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(4242); RETURN NEW; END $$");
    await sql.unsafe(`CREATE TRIGGER test_wait BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION test_wait()`);
    let open: () => void = () => {};
    let held: () => void = () => {};
    const closed = new Promise<void>((r) => (open = r));
    const holding = new Promise<void>((r) => (held = r));
    const gate = sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(4242)`;
      held();
      await closed;
    });
    await holding;
    const waiting = async () => (await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 4242 AND NOT granted`).length;
    return {
      waiting: (n: number) => expect.poll(waiting).toBe(n),
      open,
      end: async () => {
        open();
        await gate;
        await sql.unsafe(`DROP TRIGGER test_wait ON ${table}; DROP FUNCTION test_wait()`);
      },
    };
  };

  it("lets a new conversation of the assistant start while a check writes its results under the assistant's lock", async () => {
    const a = await admin("POST", "/assistants", { name: "Busy", mainLanguage: "it", suggestions: ["Orari dello sportello"] }, 201);
    const w = await widget(a.id);
    await drain();
    const g = await writeGate();
    try {
      const checking = check(a.id);
      await g.waiting(1);
      const conversation = sql`
        INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind)
        VALUES (${newId("conv")}, ${tenantId}, ${a.id}, ${w.id}, 'anon:busy', 'anonymous')`.then(() => "started");
      expect(await Promise.race([conversation, sleep(1000).then(() => "waiting")])).toBe("started");
      g.open();
      expect(await checking).toBe(1);
    } finally {
      await g.end();
    }
  });

  it("lets a new conversation of the assistant start while a change of it is saved: a PATCH, a question added from Insights, a source added", async () => {
    const src = (await admin("POST", "/sources", { name: "Aggiunta", type: "manual" }, 201)).id;
    const a = await admin("POST", "/assistants", { name: "Saving", mainLanguage: "it", suggestions: ["Orari dell'ufficio tributi"] }, 201);
    const w = await widget(a.id);
    await drain();
    const saves: [string, () => Promise<unknown>][] = [
      ["PATCH", () => admin("PATCH", `/assistants/${a.id}`, { greeting: "Buongiorno" })],
      ["Insights", () => admin("POST", `/assistants/${a.id}/suggestions`, { text: "Dove si paga la TARI?" })],
      ["source", () => admin("POST", `/assistants/${a.id}/sources`, { sourceId: src })],
    ];
    for (const [name, save] of saves) {
      // The save is held where it writes the assistant, with the row locked since it read it.
      const g = await writeGate("assistants", "UPDATE");
      try {
        const saving = save();
        await g.waiting(1);
        const conversation = sql`
          INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind)
          VALUES (${newId("conv")}, ${tenantId}, ${a.id}, ${w.id}, ${`anon:${name}`}, 'anonymous')`.then(() => "started");
        expect(await Promise.race([conversation, sleep(1000).then(() => "waiting")]), name).toBe("started");
        g.open();
        await saving;
      } finally {
        await g.end();
      }
    }
    expect((await admin("GET", `/assistants/${a.id}`)).sourceIds).toEqual([src]);
    await drain();
  });

  it("makes saves of one assistant take turns, none lost: a PATCH held, then another PATCH, a question added from Insights and a source added", async () => {
    const [src1, src2] = [(await admin("POST", "/sources", { name: "Turni 1", type: "manual" }, 201)).id, (await admin("POST", "/sources", { name: "Turni 2", type: "manual" }, 201)).id];
    const a = await admin("POST", "/assistants", { name: "Turni", mainLanguage: "it", suggestions: ["Orari"] }, 201);
    const v0 = (await admin("GET", `/assistants/${a.id}`)).version;
    // A reader holds the row FOR SHARE, so each save stops at its read; one that read under FOR SHARE too would
    // stop at its write instead, beside another such save, and the two would deadlock.
    const reader = createSql(DB!, 2);
    let release: () => void = () => {};
    try {
      let holding: () => void = () => {};
      const held = new Promise<void>((r) => (holding = r));
      const reading = reader.begin(async (tx) => {
        await tx`SELECT 1 FROM assistants WHERE id = ${a.id} FOR SHARE`;
        holding();
        await new Promise<void>((r) => (release = r));
      });
      await held;
      const waiting = async () => (await reader`SELECT 1 FROM pg_locks WHERE NOT granted AND locktype IN ('tuple', 'transactionid')`).length;
      const first = admin("PATCH", `/assistants/${a.id}`, { greeting: "Salve", suggestions: ["Orari", "Dove si ritira la carta d'identità?"], sourceIds: [src1] }, 200);
      await expect.poll(waiting).toBe(1);
      const others = [
        admin("PATCH", `/assistants/${a.id}`, { name: "Turni rinominato" }, 200),
        admin("POST", `/assistants/${a.id}/suggestions`, { text: "Dove si paga la TARI?" }, 200),
        admin("POST", `/assistants/${a.id}/sources`, { sourceId: src2 }, 200),
      ];
      await expect.poll(waiting, { timeout: 5000 }).toBe(4);
      release();
      await reading;
      await Promise.all([first, ...others]);
    } finally {
      release();
      await reader.end({ timeout: 5 });
    }
    const saved = await admin("GET", `/assistants/${a.id}`);
    expect(saved).toMatchObject({ greeting: "Salve", name: "Turni rinominato", sourceIds: [src1, src2], version: v0 + 4 });
    expect(saved.suggestions).toEqual(["Orari", "Dove si ritira la carta d'identità?", "Dove si paga la TARI?"]);
    await drain();
  });

  it("makes an earlier check that reaches its write while a later one writes wait for it, then write nothing", async () => {
    const src = (await admin("POST", "/sources", { name: "Biblioteca", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${src}/documents`, { title: "Orari della biblioteca", content: "La biblioteca apre dal lunedi al venerdi dalle 9 alle 18." });
    const a = await admin("POST", "/assistants", { name: "Turns", mainLanguage: "it", modelAlias: "quotes", sourceIds: [src], suggestions: ["Orari della biblioteca"] }, 201);
    await drain();
    // A starts and is held in its search; B starts later and reaches its write, where it is held.
    const goA = await hold(() => check(a.id));
    const g = await writeGate();
    try {
      const b = check(a.id);
      await g.waiting(1);
      // A ends its search: its write waits for B's, under the assistant's lock (not at the gate beside it).
      const endA = goA();
      await sleep(300);
      await g.waiting(1);
      g.open();
      expect(await b).toBe(1);
      expect(await endA).toBe(0);
    } finally {
      await g.end();
    }
  });

  it("starts a waiting check only once the change that found it waiting is saved, so the check reads that change", async () => {
    const src = (await admin("POST", "/sources", { name: "Tributi", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${src}/documents`, { title: "Pagamento IMU", content: "L'IMU si paga con il modello F24 entro giugno." });
    const a = await admin("POST", "/assistants", { name: "Reuse", mainLanguage: "it", sourceIds: [src], suggestions: ["Orari"] }, 201);
    await drain();
    // A check waits (another change asked for it).
    await requestSuggestionCheck(sql, tenantId, a.id);
    expect(await queued(a.id)).toBe(1);
    // An edit adds a question and finds that check waiting; before it is saved, a worker looks for work.
    let edited: () => void = () => {};
    let save: () => void = () => {};
    const editing = new Promise<void>((r) => (edited = r));
    const saving = new Promise<void>((r) => (save = r));
    const edit = sql.begin(async (tx) => {
      await updateAssistant(tx, tenantId, a.id, { suggestions: ["Orari", "Pagamento IMU"] });
      edited();
      await saving;
    });
    await editing;
    const w = worker();
    const running = async () => {
      for (let i = 0; i < 100; i++) {
        if ((await sql`SELECT 1 FROM jobs WHERE type = 'check_suggestions' AND status = 'running' AND payload->>'assistantId' = ${a.id}`).length) return;
        await sleep(20);
      }
    };
    const first = w.tick(["check_suggestions"]);
    // The worker passes the waiting check by (or, wrongly, starts it on the settings before the edit).
    await Promise.race([first, running()]);
    save();
    await edit;
    await first;
    while (await w.tick(["check_suggestions"]));
    expect((await loadChecks(sql, tenantId, a.id)).get("Pagamento IMU")).toBeDefined();
  });

  it("queues one check when two changes ask for one at the same time", async () => {
    const a = await admin("POST", "/assistants", { name: "Twice", mainLanguage: "it", suggestions: ["Orari"] }, 201);
    await drain();
    let asked: () => void = () => {};
    let done: () => void = () => {};
    const asking = new Promise<void>((r) => (asked = r));
    const finish = new Promise<void>((r) => (done = r));
    const one = sql.begin(async (tx) => {
      await requestSuggestionCheck(tx, tenantId, a.id);
      asked();
      await finish;
    });
    await asking;
    // The second waits for the first to be saved: it would otherwise find none waiting and queue another.
    const two = sql.begin((tx) => requestSuggestionCheck(tx, tenantId, a.id));
    await Promise.race([two, sleep(300)]);
    done();
    await Promise.all([one, two]);
    expect(await queued(a.id)).toBe(1);
    await drain();
  });

  it("lets only the attempt that holds a job say how it ended, once another took over a stale one", async () => {
    await drain();
    const a = await admin("POST", "/assistants", { name: "Stale", mainLanguage: "it" }, 201);
    const attempts: { attempt: number; end: (fail: boolean) => void }[] = [];
    const w = new JobWorker(sql, s.log, {
      check_suggestions: (job) => new Promise<void>((ok, ko) => attempts.push({ attempt: job.attempts, end: (fail) => (fail ? ko(new Error("search down")) : ok()) })),
    });
    const started = async (n: number) => {
      for (let i = 0; i < 200 && attempts.length < n; i++) await sleep(10);
      expect(attempts.map((x) => x.attempt)).toEqual([1, 2].slice(0, n));
    };
    const state = async (id: string) => (await sql<{ status: string; attempts: number }[]>`SELECT status, attempts FROM jobs WHERE id = ${id}`)[0];
    // The first attempt ends well, then badly, after the second took over.
    for (const fails of [false, true]) {
      attempts.length = 0;
      const id = await enqueueJob(sql, tenantId, "check_suggestions", { assistantId: a.id });
      const first = w.tick(["check_suggestions"]);
      await started(1);
      // It runs past the stale limit: another worker takes the job over.
      await sql`UPDATE jobs SET locked_at = now() - interval '16 minutes' WHERE id = ${id}`;
      const second = w.tick(["check_suggestions"]);
      await started(2);
      attempts[0]!.end(fails);
      await first;
      expect(await state(id)).toEqual({ status: "running", attempts: 2 });
      attempts[1]!.end(false);
      await second;
      expect(await state(id)).toEqual({ status: "succeeded", attempts: 2 });
    }
  });

  /** An `api` source reading the news API. */
  const newsSource = async (name: string) =>
    (await admin("POST", "/sources", { name, type: "api", url: `http://127.0.0.1:${FEED_PORT}/news`, config: { itemsPath: "items", fields: { id: "id", title: "title", body: "text", published: "published" } } }, 201)).id;

  it("checks again after a sync that changes only a document's publication date", async () => {
    news = [{ id: "a/1", title: "Nuovo orario della biblioteca", text: "La biblioteca comunale apre anche il sabato mattina.", published: null }];
    const src = await newsSource("Notizie");
    await ingestSource(s.ingest, tenantId, src);
    await admin("POST", "/assistants", { name: "News", mainLanguage: "it", sourceIds: [src], suggestions: ["Ultime notizie"] }, 201);
    await drain();
    await ingestSource(s.ingest, tenantId, src);
    expect(await drain()).toBe(0);
    // Dated now (the latest documents join a search for news): its text is the same.
    news = [{ ...news[0], published: "2026-12-01" }];
    await ingestSource(s.ingest, tenantId, src);
    expect(await sql`SELECT published_at IS NOT NULL AS dated FROM documents WHERE source_id = ${src}`).toEqual([{ dated: true }]);
    expect(await drain()).toBe(1);
  });

  it("checks again after a sync that stored documents and then failed", async () => {
    news = [{ id: "b/1", title: "Raccolta dei rifiuti ingombranti", text: "Gli ingombranti si ritirano su prenotazione.", published: null }];
    const src = await newsSource("Notizie che falliscono");
    await ingestSource(s.ingest, tenantId, src);
    await admin("POST", "/assistants", { name: "Failed sync", mainLanguage: "it", sourceIds: [src], suggestions: ["Ritiro ingombranti"] }, 201);
    await drain();
    // The new document is stored; the sync then fails on its last write.
    await sql.unsafe(`CREATE FUNCTION fail_sync() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
    await sql.unsafe(`CREATE TRIGGER fail_sync BEFORE UPDATE ON knowledge_sources FOR EACH ROW WHEN (NEW.id = '${src}' AND NEW.status = 'succeeded') EXECUTE FUNCTION fail_sync()`);
    try {
      news = [...news, { id: "b/2", title: "Isola ecologica", text: "L'isola ecologica è aperta il sabato.", published: null }];
      await expect(ingestSource(s.ingest, tenantId, src)).rejects.toThrow(/disk full/);
    } finally {
      await sql.unsafe("DROP TRIGGER fail_sync ON knowledge_sources; DROP FUNCTION fail_sync()");
    }
    expect((await sql`SELECT 1 FROM documents WHERE source_id = ${src}`).length).toBe(2);
    expect(await drain()).toBe(1);
  });

  it("masks personal data in the questions it sends to the search models when the assistant masks it", async () => {
    const src = (await admin("POST", "/sources", { name: "Contatti", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${src}/documents`, { title: "Ufficio tributi", content: "L'ufficio tributi risponde per posta elettronica." });
    const EMAIL = "mario.rossi@example.com";
    const typed = `Scrivere all'ufficio tributi da ${EMAIL}`;
    const a = await admin("POST", "/assistants", { name: "Masked", mainLanguage: "it", sourceIds: [src], suggestions: [typed], redactPii: true }, 201);
    embedded.length = 0;
    expect(await drain()).toBe(1);
    expect(embedded.some((t) => t.startsWith("Scrivere all'ufficio tributi da "))).toBe(true);
    expect(embedded.join("\n")).not.toContain(EMAIL);
    // Stored under the text as typed, as the lists read it.
    expect((await loadChecks(sql, tenantId, a.id)).get(typed)).toBeDefined();
  });

  it("searches and quotes for a question masked as a visitor's: one that only its personal data would answer is not answered", async () => {
    const src = (await admin("POST", "/sources", { name: "Protocollo", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${src}/documents`, { title: "Protocollo", content: "Le istanze si inviano via PEC a protocollo@comune.example.com entro trenta giorni." });
    const typed = "Scrivere a protocollo@comune.example.com";
    const answered = async (redactPii: boolean, text = typed, blockedTerms: string[] = []) => {
      const a = await admin("POST", "/assistants", { name: `PEC ${redactPii}`, mainLanguage: "it", modelAlias: "quotes", sourceIds: [src], suggestions: [text], redactPii, guardrails: { blockedTerms } }, 201);
      await drain();
      return (await loadChecks(sql, tenantId, a.id)).get(text)?.answered;
    };
    // A visitor asking it has "Scrivere a [email]" searched, and nothing to quote; unmasked, the address finds the page.
    expect(await answered(true)).toBe(false);
    expect(await answered(false)).toBe(true);
    // Blocked terms are matched on the question as typed, as in a run: a blocked address blocks it, masked or not.
    const pec = "Protocollo: istanze via PEC a protocollo@comune.example.com";
    expect(await answered(true, pec)).toBe(true);
    expect(await answered(true, pec, ["protocollo@comune.example.com"])).toBe(false);
  });

  it("searches with the words alone for the masked question too: a page only the masked one finds is ready for quotes", async () => {
    const src = (await admin("POST", "/sources", { name: "Posta", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${src}/documents`, { title: "Email del Comune", content: "L'email del Comune risponde entro due giorni lavorativi." });
    const typed = "Scrivere a mario.rossi@example.com";
    const checked = async (redactPii: boolean) => {
      const a = await admin("POST", "/assistants", { name: `Posta ${redactPii}`, mainLanguage: "it", modelAlias: "quotes", sourceIds: [src], suggestions: [typed], redactPii }, 201);
      await drain();
      return (await loadChecks(sql, tenantId, a.id)).get(typed);
    };
    // Masked, "Scrivere a [email]" finds the page by its word "email", also with the keyword search alone.
    expect(await checked(true)).toEqual({ answered: true, quotesReady: true });
    // As typed, nothing of the address is on the page.
    expect(await checked(false)).toEqual({ answered: false, quotesReady: false });
  });
});
