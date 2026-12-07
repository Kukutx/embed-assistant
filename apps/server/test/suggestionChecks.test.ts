/**
 * The check of suggested questions against the sources when other work happens meanwhile (1.0.43, plan row 44): a
 * question added from Insights during a check, two checks of one assistant at once in either order (several workers),
 * and an item shown again after it was hidden. A gated embeddings model holds a check in the middle. Needs
 * TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { ingestSource } from "../src/knowledge/ingest.js";
import type { JobRow } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, EmbeddingModel } from "../src/models/types.js";
import { checkSuggestions, checkSuggestionsJob } from "../src/suggestions/check.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
/** The feed's server, on a port of this suite's range. */
const FEED_PORT = Number(process.env.SUGGESTION_CHECKS_TEST_PORT ?? 8933);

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
  /** While set, an embed call waits for it (after `gateAfter` calls let through): a check held in the middle. */
  let gate: Promise<void> | null = null;
  let gateAfter = 0;
  let entered: () => void = () => {};
  const embeddings: EmbeddingModel = {
    id: "emb",
    model: "emb",
    async embed(texts) {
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
  /** Holds the next check after `after` searches; returns when it is held, with the function that lets it go on. */
  const hold = async (run: () => Promise<unknown>, after = 0) => {
    let release: () => void = () => {};
    gateAfter = after;
    gate = new Promise<void>((r) => (release = r));
    const inside = new Promise<void>((r) => (entered = r));
    const running = run();
    await inside;
    return async () => {
      release();
      return running;
    };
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

  beforeAll(async () => {
    feedServer = createServer((_rq, rs) => {
      rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [{ id: "n/2", lang: "it", title: "Iscrizione asilo nido", data: { rank: 1 } }] }));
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
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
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
});
