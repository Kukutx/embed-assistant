/**
 * Quotes-only mode known before a question (1.0.43, plan row 44): whether a language model answers an alias now
 * (answersNow), the public config's `answerMode` and the notice per language, and what a text-only client shows
 * from them. The API part needs TEST_DATABASE_URL (the schema is dropped and recreated); it is skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { LANGUAGE_FILES, LANGUAGES } from "../src/i18n/languages/index.js";
import { publicTexts } from "../src/i18n/versions.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { type ChatChunk, type ChatModel, type ChatRequest, ModelError } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";

/** A language model that fails until told otherwise. */
class Switchable implements ChatModel {
  readonly provider = "test";
  readonly model = "switchable";
  healthy = false;
  constructor(
    readonly id: string,
    readonly baseUrl?: string,
  ) {}
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    if (!this.healthy) throw new ModelError("connection refused", true);
    yield { type: "text", text: "fine" };
  }
}

const quotesOnlyFile = () => ({ deployments: [{ id: "extractive", provider: "builtin-extractive" as const }], aliases: { standard: ["extractive"], private: ["extractive"] } });
const req = (): ChatRequest => ({ system: "", messages: [{ role: "user", content: "hi" }], question: "hi", sources: [], maxOutputTokens: 10, signal: new AbortController().signal });
async function call(r: ModelRegistry, alias = "standard") {
  for await (const _ of r.stream(alias, req()));
}
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

describe("whether a language model answers now", () => {
  it("is false while every model is failing (circuit open), and true again after one good call", async () => {
    const r = new ModelRegistry(quotesOnlyFile(), { circuit: { failures: 2, cooldownMs: 10 } });
    const gpu = new Switchable("gpu");
    r.register(gpu, ["standard"]);
    expect(r.answersNow("standard")).toBe(true);
    await call(r); // fails over to quotes: one failure, the circuit still closed
    expect(r.answersNow("standard")).toBe(true);
    await call(r);
    // Down: the quoting mode answers. hasLanguageModel() does not look at the circuit.
    expect(r.answersNow("standard")).toBe(false);
    expect(r.hasLanguageModel("standard")).toBe(true);
    // The cool-down passing is not enough: down until one of its calls succeeds.
    await sleep(20);
    expect(r.answersNow("standard")).toBe(false);
    gpu.healthy = true;
    await call(r);
    expect(r.answersNow("standard")).toBe(true);
  });

  it("is false with only the quoting deployment, in an extractive-only view, and for an alias nobody defines without standard models", () => {
    const r = new ModelRegistry(quotesOnlyFile());
    expect(r.answersNow("standard")).toBe(false);
    expect(r.answersNow("support")).toBe(false);
    r.register(new Switchable("cloud"), ["standard"]);
    expect(r.answersNow("standard")).toBe(true);
    // Another alias without models of its own answers with standard's.
    expect(r.answersNow("support")).toBe(true);
    expect(r.extractiveOnly().answersNow("standard")).toBe(false);
  });

  it("is false while the quoting mode comes before the alias's language model, as answers never get past it", async () => {
    const r = new ModelRegistry(quotesOnlyFile());
    const cloud = new Switchable("cloud");
    cloud.healthy = true;
    r.register(cloud, ["standard"]);
    expect(r.answersNow("standard")).toBe(true);
    // A quoting deployment listed first: standard is now [quoting, cloud, extractive].
    const quoting: ChatModel = {
      provider: "builtin",
      model: "quoting",
      id: "quoting",
      available: () => true,
      async *stream() {
        yield { type: "text", text: "A quote." };
      },
    };
    r.register(quoting, ["standard"]);
    expect(r.answersNow("standard")).toBe(false);
    const routed: string[] = [];
    for await (const c of r.stream("standard", req())) routed.push(c.deploymentId);
    expect([...new Set(routed)]).toEqual(["quoting"]);
    // The language model listed before it again: counted.
    r.register(cloud, ["standard"]);
    expect(r.answersNow("standard")).toBe(true);
  });

  it("is false for private without a model of its own on this network, true with one", () => {
    const r = new ModelRegistry(quotesOnlyFile());
    r.register(new Switchable("cloud"), ["standard", "private"]);
    // An outside model is never used for private: quotes only.
    expect(r.answersNow("private")).toBe(false);
    r.register(new Switchable("gpu", "http://10.0.0.5:8000/v1"), ["private"]);
    expect(r.answersNow("private")).toBe(true);
  });
});

describe("the quotes notice in the public config", () => {
  const main = { name: "Sportello", greeting: "Buongiorno", suggestions: [], placeholder: null, disclaimer: null, handoffLabel: null };
  it("goes with every language offered, in that language", () => {
    const t = publicTexts({ assistant: { main, texts: { en: { greeting: "Hello" }, ja: { greeting: "こんにちは" } }, mainLanguage: "it" }, widget: { defaultLocale: "it", texts: {} }, defaultLanguage: "en" });
    expect(t.languages).toEqual({
      it: { name: "Italiano", quotesNotice: LANGUAGE_FILES.it.messages.quotesModeNotice },
      en: { name: "English", quotesNotice: LANGUAGE_FILES.en.messages.quotesModeNotice },
      ja: { name: "日本語", quotesNotice: LANGUAGE_FILES.ja.messages.quotesModeNotice },
    });
    // A widget language the server has no file for: the installation's.
    const ar = publicTexts({ assistant: { main, texts: {}, mainLanguage: null }, widget: { defaultLocale: "ar", texts: {} }, defaultLanguage: "it" });
    expect(ar.languages.ar!.quotesNotice).toBe(LANGUAGE_FILES.it.messages.quotesModeNotice);
  });

  it("is written in all eight languages, each its own", () => {
    const notices = LANGUAGES.map((l) => LANGUAGE_FILES[l].messages.quotesModeNotice);
    expect(new Set(notices).size).toBe(LANGUAGES.length);
    for (const n of notices) expect(n.trim().length).toBeGreaterThan(20);
  });
});

/**
 * What a text-only client (a messaging channel, a phone menu) shows before the first question, as docs/api.md
 * describes it: the notice while answers are only quotes, and the suggested questions of its language.
 */
function textOnlyStart(cfg: { answerMode?: string; mainLocale?: string; languages?: Record<string, { quotesNotice?: string }>; assistant: { suggestions: string[] }; texts?: Record<string, { suggestions?: string[] }> }, lang: string) {
  const own = lang !== cfg.mainLocale && cfg.texts?.[lang];
  const shown = own ? lang : (cfg.mainLocale ?? lang);
  return {
    notice: cfg.answerMode === "quotes" ? (cfg.languages?.[shown]?.quotesNotice ?? null) : null,
    suggestions: own ? (own.suggestions ?? []) : cfg.assistant.suggestions,
  };
}

describe.skipIf(!DB)("answerMode in the public config (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let tenantId = "";
  const gpu = new Switchable("gpu");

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

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry(quotesOnlyFile(), { circuit: { failures: 1, cooldownMs: 20 } });
    models.register(gpu, ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Org");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("is absent while a model answers, and quotes with every model failing; a text-only client shows the notice in its language", async () => {
    const a = await admin("POST", "/assistants", { name: "Sportello", mainLanguage: "it", suggestions: ["Orari?"], texts: { en: { greeting: "Hello", suggestions: ["Opening hours?"] } } }, 201);
    const w = await widget(a.id, { defaultLocale: "it" });
    gpu.healthy = true;
    const before = await config(w.id);
    expect(before.answerMode).toBeUndefined();
    expect(textOnlyStart(before, "en")).toEqual({ notice: null, suggestions: ["Opening hours?"] });

    gpu.healthy = false;
    await call(s.models);
    const now = await config(w.id);
    expect(now.answerMode).toBe("quotes");
    expect(now.languages.it.quotesNotice).toBe(LANGUAGE_FILES.it.messages.quotesModeNotice);
    expect(now.languages.en.quotesNotice).toBe(LANGUAGE_FILES.en.messages.quotesModeNotice);
    expect(textOnlyStart(now, "en").notice).toBe(LANGUAGE_FILES.en.messages.quotesModeNotice);
    expect(textOnlyStart(now, "it").notice).toBe(LANGUAGE_FILES.it.messages.quotesModeNotice);
    // Back after its first good answer (once its cool-down is over).
    gpu.healthy = true;
    await sleep(30);
    await call(s.models);
    expect((await config(w.id)).answerMode).toBeUndefined();
  });

  it("is quotes for a widget whose daily token budget is used up, and only for that widget", async () => {
    gpu.healthy = true;
    await sleep(30);
    await call(s.models);
    const a = await admin("POST", "/assistants", { name: "Shared" }, 201);
    const spent = await widget(a.id, { dailyTokenBudget: 100 });
    const other = await widget(a.id, { dailyTokenBudget: 100 });
    // 150 tokens today on each widget's runs.
    const spend = async (widgetId: string) => {
      const conv = newId("cnv");
      await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conv}, ${tenantId}, ${a.id}, ${widgetId}, 'anon:x', 'anonymous')`;
      await sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, input_tokens, output_tokens)
                VALUES (${newId("run")}, ${tenantId}, ${conv}, ${widgetId}, 'msg_x', 'completed', 'standard', 1, 100, 50)`;
    };
    await spend(spent.id);
    expect((await config(spent.id)).answerMode).toBe("quotes");
    expect((await config(other.id)).answerMode).toBeUndefined();
    // The check is reused for 30 seconds per widget: the other one's budget used up now shows later.
    await spend(other.id);
    expect((await config(other.id)).answerMode).toBeUndefined();
  });

  it("tells the client how each answer was written: by a model, as quotes (a request for a person too), or not at all (a refusal)", async () => {
    const a = await admin(
      "POST",
      "/assistants",
      { name: "Modi", mainLanguage: "it", followUps: false, queryRewrite: false, handoff: { enabled: true, message: "Un operatore arriva.", url: null, label: null }, guardrails: { blockedTerms: ["parolaccia"] } },
      201,
    );
    const w = await widget(a.id, { defaultLocale: "it" });
    const session = async (widgetId: string, anonymousId: string) => (await json(req("POST", "/v1/sessions", { widgetId, anonymousId }, false), 201)).token as string;
    let token = await session(w.id, "anon-modes-abcdefghijklmnop");
    const visitor = (method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { origin: SITE, authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const completed = async (content: string) => {
      const conv = (await json(visitor("POST", "/v1/conversations", {}), 201)).id;
      const run = (await json(visitor("POST", `/v1/conversations/${conv}/runs`, { content }), 202)).run.id;
      const text = await (await visitor("GET", `/v1/runs/${run}/events`)).text();
      const events = text
        .split("\n\n")
        .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
        .filter((l): l is string => !!l)
        .map((l) => JSON.parse(l.slice(6)) as { type: string; data: { message: { mode: string | null }; answerMode?: string | null } });
      const done = events.find((e) => e.type === "message.completed")!.data;
      // run.completed says the same, for a client that did not get message.completed.
      expect(events.find((e) => e.type === "run.completed")!.data.answerMode, "run.completed").toBe(done.answerMode);
      // The message's own mode (absent when none) and how answers are written now.
      return [done.message.mode ?? null, done.answerMode];
    };
    gpu.healthy = true;
    await sleep(30);
    await call(s.models);
    expect(await completed("Quali sono gli orari dello sportello?")).toEqual([null, "model"]);
    gpu.healthy = false;
    expect(await completed("Quali sono gli orari dello sportello?")).toEqual(["quotes_fallback", "quotes"]);
    // Handed to a person by the quoting mode: the message has no mode of its own, answers are still quotes.
    expect(await completed("Voglio parlare con un operatore per il passaporto")).toEqual([null, "quotes"]);
    // A request alone is handed over before any model is picked: like a refusal, it says nothing of how answers are written now.
    expect(await completed("Voglio parlare con un operatore")).toEqual([null, null]);
    // Refused before any model was asked: it says nothing of how answers are written now.
    expect(await completed("Posso scrivere una parolaccia nella domanda?")).toEqual([null, null]);
    gpu.healthy = true;
    // The same on a widget whose daily budget is used up (its answers are quotes): a refusal, stored with why its
    // answers are quotes, still says nothing of how answers are written now.
    const spent = await widget(a.id, { defaultLocale: "it", dailyTokenBudget: 100 });
    const conv = newId("cnv");
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conv}, ${tenantId}, ${a.id}, ${spent.id}, 'anon:y', 'anonymous')`;
    await sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, input_tokens, output_tokens)
              VALUES (${newId("run")}, ${tenantId}, ${conv}, ${spent.id}, 'msg_y', 'completed', 'standard', 1, 100, 50)`;
    token = await session(spent.id, "anon-modes-spent-abcdefghijk");
    expect(await completed("Quali sono gli orari dello sportello?")).toEqual(["quotes_budget", "quotes"]);
    expect(await completed("Posso scrivere una parolaccia nella domanda?")).toEqual(["quotes_budget", null]);
  });

  it("is quotes for a private assistant without a private model", async () => {
    gpu.healthy = true;
    await sleep(30);
    await call(s.models);
    const a = await admin("POST", "/assistants", { name: "Private", modelAlias: "private" }, 201);
    expect((await config((await widget(a.id)).id)).answerMode).toBe("quotes");
  });
});
