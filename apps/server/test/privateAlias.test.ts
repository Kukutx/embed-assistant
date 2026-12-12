/**
 * A private assistant end to end: its questions reach only models on this network (answers, helpers,
 * console previews and drafts, handoff summaries, the eval judge, search models, topic analysis), and
 * search queries reach the search models masked.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { analyzeTopicsJob } from "../src/insights/topics.js";
import { JobWorker, type JobRow } from "../src/knowledge/jobs.js";
import { FetchBlockedError } from "../src/knowledge/safeFetch.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { Reranker } from "../src/models/rerank.js";
import { type ChatChunk, type ChatModel, type ChatRequest, type EmbeddingModel, ModelError } from "../src/models/types.js";
import { auxAlias } from "../src/runs/assist.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.example.com";
const PII = /mario\.rossi@example\.com|RSSMRA80A01H501U/;

class Recorder implements ChatModel {
  seen: string[] = [];
  readonly model: string;
  constructor(
    readonly id: string,
    readonly provider: string,
    readonly baseUrl?: string,
  ) {
    this.model = id;
  }
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.seen.push(JSON.stringify({ system: req.system, messages: req.messages }));
    yield { type: "text", text: /JSON only/.test(req.system) ? '{"topics":[{"name":"Documents","questions":[1,2]}]}' : "Ok." };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("private assistant (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let worker: JobWorker;
  const local = new Recorder("local-gpu", "openai-compatible", "http://gpu:8000/v1");
  const cloud = new Recorder("cloud", "anthropic");
  const embedded: string[] = [];
  const reranked: string[] = [];
  const embeddings: EmbeddingModel = {
    id: "emb",
    model: "emb",
    baseUrl: "https://embeddings.example.com/v1",
    async embed(texts) {
      embedded.push(...texts);
      return texts.map(() => [0.1, 0.2, 0.3]);
    },
  };
  const reranker: Reranker = {
    id: "rr",
    model: "rr",
    baseUrl: "https://rerank.example.com",
    async rerank(query, documents) {
      reranked.push(query);
      return documents.map((_, i) => i);
    },
  };

  const req = (method: string, path: string, o: { token?: string; body?: unknown } = {}) =>
    app.request(path, {
      method,
      headers: { origin: ORIGIN, ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status = 200) => json(req(method, `/v1/admin${path}`, { token: adminKey, body }), status);
  const visitor = async (widgetId: string) => (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: `visitor-${Math.random().toString(36).slice(2)}-abcdefghijkl` } }), 201)).token as string;
  const ask = async (token: string, conv: string, content: string) => {
    const r = await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content } }), 202);
    for (let i = 0; i < 200; i++) {
      const run = await json(req("GET", `/v1/runs/${r.run.id}`, { token }));
      if (run.status !== "queued" && run.status !== "running") return run;
      await new Promise((ok) => setTimeout(ok, 20));
    }
    throw new Error("run did not finish");
  };
  let privateWidget: string;
  let maskedWidget: string;
  let privateId: string;
  let privateToken: string;
  let privateConv: string;
  // What the outside models got so far.
  const outside = () => ({ cloud: cloud.seen.length, embedded: embedded.length, reranked: reranked.length });

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"], private: ["extractive"] } });
    models.register(local, ["private"]);
    models.register(cloud, ["fast", "standard"]);
    Object.assign(models, { embeddings, reranker });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    worker = new JobWorker(sql, s.log, {
      analyze_topics: (job) => analyzeTopicsJob({ sql, models, log: s.log, publicBaseUrl: "https://assist.example" }, job),
      run_eval: (job) => runEvalJob({ sql, models, log: s.log, limits: { concurrency: 1, caseTimeoutMs: 15_000 } }, job),
    });
    const tenantId = await createTenant(sql, "Town");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ci", k.hash, k.prefix);
    adminKey = k.key;
    const src = await admin("POST", "/sources", { name: "Services", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Identity card", content: "# Identity card\n\nAsk for the identity card at the registry office, by appointment." });
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Passport", content: "# Passport\n\nThe identity card and the passport are issued by appointment." });
    const handoff = { enabled: true, message: "A person will reply here.", url: null, label: null };
    const priv = await admin("POST", "/assistants", { name: "Private", sourceIds: [src.id], modelAlias: "private", redactPii: true, queryRewrite: true, followUps: true, handoff }, 201);
    privateId = priv.id;
    const masked = await admin("POST", "/assistants", { name: "Public", sourceIds: [src.id], redactPii: true }, 201);
    privateWidget = (await admin("POST", "/widgets", { assistantId: priv.id, name: "Private", allowedOrigins: [ORIGIN], features: { helpCenter: true } }, 201)).widget.id;
    maskedWidget = (await admin("POST", "/widgets", { assistantId: masked.id, name: "Public", allowedOrigins: [ORIGIN], features: { helpCenter: true } }, 201)).widget.id;
    // The documents were embedded on the way in: only what visitors send counts below.
    embedded.length = 0;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("answers, rewrites and suggests with models on this network only, without outside search models", async () => {
    const token = (privateToken = await visitor(privateWidget));
    const conv = (privateConv = (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id);
    await ask(token, conv, "Hello, I am Mario, mario.rossi@example.com");
    const run = await ask(token, conv, "Does my tax code RSSMRA80A01H501U work to collect the identity card?");
    expect(run.status).toBe("completed");
    expect(local.seen.length).toBeGreaterThan(2);
    expect(cloud.seen).toEqual([]);
    expect(embedded).toEqual([]);
    expect(reranked).toEqual([]);
  });

  it("searches without outside search models for a private assistant, and with masked text for the others", async () => {
    const query = "identity card for mario.rossi@example.com RSSMRA80A01H501U";
    await json(req("POST", "/v1/search", { token: await visitor(privateWidget), body: { query } }), 200);
    await json(req("GET", `/v1/help/articles?q=${encodeURIComponent(query)}`, { token: await visitor(privateWidget) }), 200);
    expect(embedded).toEqual([]);
    expect(reranked).toEqual([]);

    const found = await json(req("POST", "/v1/search", { token: await visitor(maskedWidget), body: { query } }), 200);
    expect(found.results.length).toBeGreaterThan(0);
    await json(req("GET", `/v1/help/articles?q=${encodeURIComponent(query)}`, { token: await visitor(maskedWidget) }), 200);
    expect(embedded.length).toBe(2);
    expect(reranked.length).toBe(2);
    for (const t of [...embedded, ...reranked]) {
      expect(t).not.toMatch(PII);
      expect(t).toContain("[email]");
    }
  });

  it("shows where each search model sends the text, per alias", async () => {
    const list = (await admin("GET", "/models")) as { alias: string; search?: { embeddings: { used: boolean; location: string } | null } }[];
    expect(list.find((m) => m.alias === "private")!.search!.embeddings).toMatchObject({ location: "external", used: false });
    expect(list.find((m) => m.alias === "standard")!.search!.embeddings).toMatchObject({ location: "external", used: true });
  });

  it("analyses the private assistant's questions with its own model, masked", async () => {
    const before = outside();
    const started = await admin("POST", "/insights/topics", { days: 7 }, 202);
    for (let i = 0; i < 20 && (await worker.tick()); i++);
    const r = await admin("GET", `/insights/topics/${started.id}`);
    expect(r).toMatchObject({ status: "completed", method: "model" });
    expect(r.summary.leftOutQuestions).toBeUndefined();
    // Nothing to the outside models, the search for related documents included.
    expect(outside()).toEqual(before);
    const grouping = local.seen.filter((x) => x.includes("JSON only"));
    expect(grouping.length).toBeGreaterThan(0);
    for (const x of grouping) expect(x).not.toMatch(PII);
    expect(JSON.stringify(r.topics)).not.toMatch(PII);
    // The console shows them with their names; the flag keeps them out of the digest webhook.
    expect(r.topics.filter((t: { private?: boolean; name: string }) => t.private && t.name).length).toBeGreaterThan(0);
    // A model on this network named them: roles that cannot read conversations keep the names too.
    expect(r.topics.every((t: { namedBy?: string }) => t.namedBy === "model")).toBe(true);
  });

  it("previews, drafts and searches in the console with models on this network only", async () => {
    const before = outside();
    const first = local.seen.length;
    const history = [{ role: "user", content: "Identity card for mario.rossi@example.com" }, { role: "assistant", content: "At the registry office." }];
    await admin("POST", "/assistants/preview", { assistantId: privateId, question: "And the passport?", history });
    // The search query was rewritten from the conversation, here.
    expect(local.seen.slice(first).some((x) => x.includes("standalone search query"))).toBe(true);
    expect(outside(), "preview").toEqual(before);
    await admin("POST", `/conversations/${privateConv}/draft`);
    expect(outside(), "draft").toEqual(before);
    await admin("GET", `/assistants/${privateId}/search?q=${encodeURIComponent("identity card")}`);
    expect(outside(), "search").toEqual(before);
  });

  it("summarizes a handoff and grades answers with models on this network only", async () => {
    const before = outside();
    const first = local.seen.length;
    await json(req("POST", `/v1/conversations/${privateConv}/handoff`, { token: privateToken, body: {} }), 200);
    expect(local.seen.slice(first).some((x) => x.includes("Summarize a support conversation"))).toBe(true);
    const suite = await admin("POST", "/evals", { name: "Private", assistantId: privateId }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Where do I get the identity card?", expectedAnswer: "At the registry office, by appointment." }] }, 201);
    const run = await admin("POST", `/evals/${suite.id}/runs`, { judge: true }, 202);
    for (let i = 0; i < 20 && (await worker.tick()); i++);
    expect(await admin("GET", `/eval-runs/${run.id}`)).toMatchObject({ status: "completed", judge: true });
    expect(local.seen.slice(first).some((x) => x.includes("You grade answers"))).toBe(true);
    expect(outside()).toEqual(before);
  });

  it("groups the questions no model may see by shared words, here, with no suggestion", async () => {
    // Only outside models answer: the private questions stay here.
    const outsideOnly = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"], private: ["extractive"] } });
    outsideOnly.register(cloud, ["fast", "standard"]);
    Object.assign(outsideOnly, { embeddings, reranker });
    const before = outside();
    const started = await admin("POST", "/insights/topics", { days: 7 }, 202);
    const [job] = await sql<JobRow[]>`SELECT id, tenant_id, type, payload, attempts FROM jobs WHERE type = 'analyze_topics' AND payload->>'reportId' = ${started.id}`;
    await analyzeTopicsJob({ sql, models: outsideOnly, log: s.log, publicBaseUrl: "https://assist.example" }, job!);
    const r = await admin("GET", `/insights/topics/${started.id}`);
    expect(r).toMatchObject({ status: "completed", method: "keywords" });
    expect(r.summary.leftOutQuestions).toBeGreaterThan(0);
    expect(r.topics.length).toBeGreaterThan(0);
    for (const t of r.topics) expect(t.suggestion ?? null).toBeNull();
    expect(outside()).toEqual(before);
  });

  it("keeps questions asked under private private after the assistant moves to another alias", async () => {
    await admin("PATCH", `/assistants/${privateId}`, { modelAlias: "standard" });
    const before = outside();
    const started = await admin("POST", "/insights/topics", { days: 7 }, 202);
    for (let i = 0; i < 20 && (await worker.tick()); i++);
    expect(await admin("GET", `/insights/topics/${started.id}`)).toMatchObject({ status: "completed", method: "model" });
    expect(outside()).toEqual(before);
  });

  it("names an alias no model serves, and the assistants using it", async () => {
    // Saved while a connected model served it, which was disconnected since.
    const desk = await admin("POST", "/assistants", { name: "Desk", sourceIds: [] }, 201);
    await sql`UPDATE assistants SET model_alias = 'support' WHERE id = ${desk.id}`;
    const report = await admin("GET", "/capacity");
    expect(report.alerts.find((a: { code: string }) => a.code === "alias_missing")).toMatchObject({
      severity: "critical",
      params: { alias: "support", assistants: "Desk", count: 1 },
      target: { type: "alias", id: "support" },
    });
  });
});

describe.skipIf(!DB)("a private assistant's helper alias that can no longer be called (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  const cloud = new Recorder("cloud", "anthropic");
  // Answers `private` first: trusted with private data, so helpers may use trusted models.
  const trusted = Object.assign(new Recorder("dpa", "anthropic"), { privateOverride: true });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("never sends helper, judge or topic calls to the standard models an alias falls back to meanwhile", async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    // Private addresses may not be called (the default); the server defines no `fast`.
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], private: ["extractive"] } }, { circuit: { failures: 3, cooldownMs: 60_000 } });
    models.register(cloud, ["standard"]);
    models.register(trusted, ["private"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Town");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ci", k.hash, k.prefix);
    const call = async (method: string, path: string, o: { token?: string; body?: unknown; origin?: boolean } = {}) => {
      const r = await app.request(path, {
        method,
        headers: { ...(o.origin === false ? {} : { origin: ORIGIN }), authorization: `Bearer ${o.token ?? k.key}`, ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
        body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
      });
      const text = await r.text();
      return text ? JSON.parse(text) : null;
    };
    // `fast` and `judge`: trusted connections by a name that resolves to this machine, refused once resolved (nothing listens there).
    const gpu = await call("POST", "/v1/admin/model-connections", { origin: false, body: { name: "GPU helper", provider: "openai-compatible", baseUrl: "http://localhost:8869/v1", model: "m", aliases: ["fast"], trustedPrivate: true } });
    await call("POST", "/v1/admin/model-connections", { origin: false, body: { name: "GPU judge", provider: "openai-compatible", baseUrl: "http://localhost:8868/v1", model: "m", aliases: ["judge"], trustedPrivate: true } });
    // A page the first question finds, so that follow-up questions are asked for too.
    const src = await call("POST", "/v1/admin/sources", { origin: false, body: { name: "Registry", type: "manual" } });
    await call("PUT", `/v1/admin/sources/${src.id}/documents`, { origin: false, body: { title: "Divorce", content: "# Divorce\n\nFor a divorce, bring your tax code to the registry office." } });
    const a = await call("POST", "/v1/admin/assistants", { origin: false, body: { name: "Private", sourceIds: [src.id], modelAlias: "private", queryRewrite: true, followUps: true, guardrails: { blockedTopics: ["medical diagnosis"] } } });
    const w = await call("POST", "/v1/admin/widgets", { origin: false, body: { assistantId: a.id, name: "Site", allowedOrigins: [ORIGIN] } });
    const token = (await call("POST", "/v1/sessions", { body: { widgetId: w.widget.id, anonymousId: "visitor-abcdefghijklmnop" } })).token;
    const conv = (await call("POST", "/v1/conversations", { token, body: {} })).id;
    for (const content of ["I am Mario Rossi, tax code RSSMRA80A01H501U, about my divorce", "And the custody of the children?"]) {
      const run = await call("POST", `/v1/conversations/${conv}/runs`, { token, body: { content } });
      let status = "queued";
      for (let i = 0; i < 300 && (status === "queued" || status === "running"); i++) {
        await new Promise((ok) => setTimeout(ok, 20));
        status = (await call("GET", `/v1/runs/${run.run.id}`, { token })).status;
      }
      expect(status).toBe("completed");
    }
    // The helper calls that found `standard` behind `fast` were skipped, the follow-up questions after the answer
    // from the divorce page among them; the trusted model got the rest.
    const [first] = await sql<{ source_count: number }[]>`SELECT source_count FROM runs WHERE conversation_id = ${conv} ORDER BY created_at LIMIT 1`;
    expect(first!.source_count).toBeGreaterThan(0);
    expect(cloud.seen).toEqual([]);
    expect(trusted.seen.length).toBeGreaterThan(1);
    const problems = async (alias: string) =>
      ((await call("GET", "/v1/admin/models", { origin: false })) as { alias: string; problems?: { code: string; fix?: string }[] }[]).find((m) => m.alias === alias)?.problems ?? [];
    expect(await problems("fast")).toContainEqual(expect.objectContaining({ code: "model_unreachable", fix: "outbound" }));

    // A test run's judge, chosen once: refused at the first grade, the next grades do not reach `standard`.
    const worker = new JobWorker(sql, s.log, {
      run_eval: (job) => runEvalJob({ sql, models, log: s.log, limits: { concurrency: 1, caseTimeoutMs: 15_000 } }, job),
      analyze_topics: (job) => analyzeTopicsJob({ sql, models, log: s.log, publicBaseUrl: "https://assist.example" }, job),
    });
    const suite = await call("POST", "/v1/admin/evals", { origin: false, body: { name: "Private", assistantId: a.id } });
    const cases = [{ question: "Where are the divorce papers?", expectedAnswer: "At the registry office." }, { question: "Where are the custody papers?", expectedAnswer: "At the court." }];
    await call("POST", `/v1/admin/evals/${suite.id}/cases`, { origin: false, body: { cases } });
    const evalRun = await call("POST", `/v1/admin/evals/${suite.id}/runs`, { origin: false, body: { judge: true } });
    for (let i = 0; i < 20 && (await worker.tick()); i++);
    expect(await call("GET", `/v1/admin/eval-runs/${evalRun.id}`, { origin: false })).toMatchObject({ status: "completed" });
    expect(await problems("judge")).toContainEqual(expect.objectContaining({ code: "model_unreachable" }));
    expect(cloud.seen).toEqual([]);

    // Topic analysis on `fast`, saved with another address (so tried again): refused while grouping, no suggestion reaches `standard`.
    await call("PATCH", `/v1/admin/model-connections/${gpu.id}`, { origin: false, body: { baseUrl: "http://localhost:8867/v1" } });
    expect(await problems("fast")).toEqual([]);
    const report = await call("POST", "/v1/admin/insights/topics", { origin: false, body: { days: 7 } });
    for (let i = 0; i < 20 && (await worker.tick()); i++);
    expect(await call("GET", `/v1/admin/insights/topics/${report.id}`, { origin: false })).toMatchObject({ status: "completed", method: "keywords" });
    expect(await problems("fast")).toContainEqual(expect.objectContaining({ code: "model_unreachable" }));
    expect(cloud.seen).toEqual([]);
  });
});

describe.skipIf(!DB)("a private assistant whose helper alias holds an outside model refused by name (postgres)", () => {
  let sql: Sql;
  let s: Services;

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("never sends its helper calls to that model once it is tried again", async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    // `standard` and `private` on this network; `fast` only an outside model by name, refused once resolved.
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], private: ["extractive"] } }, { circuit: { failures: 3, cooldownMs: 50 } });
    const std = new Recorder("local-std", "openai-compatible", "http://10.0.0.5/v1");
    const own = new Recorder("local-priv", "openai-compatible", "http://10.0.0.6/v1");
    const refused = { now: true };
    const outsider = Object.assign(new Recorder("mdl_x", "openai-compatible", "http://gpu.example/v1"), { outside: true });
    const answer = outsider.stream.bind(outsider);
    outsider.stream = (r: ChatRequest) => {
      if (!refused.now) return answer(r);
      const blocked = new FetchBlockedError("blocked address: a name resolves to a private or reserved network");
      throw Object.assign(new ModelError("connection failed: fetch failed", true), { cause: new TypeError("fetch failed", { cause: blocked }) });
    };
    models.register(std, ["standard"]);
    models.register(own, ["private"]);
    models.register(outsider, ["fast"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    const app = createApp(s);
    const tenantId = await createTenant(sql, "Town");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ci", k.hash, k.prefix);
    const call = async (method: string, path: string, o: { token?: string; body?: unknown; origin?: boolean } = {}) => {
      const r = await app.request(path, {
        method,
        headers: { ...(o.origin === false ? {} : { origin: ORIGIN }), authorization: `Bearer ${o.token ?? k.key}`, ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
        body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
      });
      const text = await r.text();
      return text ? JSON.parse(text) : null;
    };
    const src = await call("POST", "/v1/admin/sources", { origin: false, body: { name: "Services", type: "manual" } });
    await call("PUT", `/v1/admin/sources/${src.id}/documents`, { origin: false, body: { title: "Divorce", content: "# Divorce\n\nThe divorce papers are filed at the registry office, by appointment." } });
    const handoff = { enabled: true, message: "A person will reply here.", url: null, label: null };
    const a = await call("POST", "/v1/admin/assistants", { origin: false, body: { name: "Private", modelAlias: "private", sourceIds: [src.id], queryRewrite: true, followUps: true, guardrails: { blockedTopics: ["medical diagnosis"] }, handoff } });

    // Refused once (marked), then its name resolves to an outside address: a call trying it again gets through.
    expect(await models.complete("fast", { system: "s", prompt: "a public question" }).catch(() => null)).toBeNull();
    await new Promise((ok) => setTimeout(ok, 80));
    refused.now = false;
    outsider.seen.length = 0;

    // Two questions: safety check, query rewrite and follow-ups.
    const w = await call("POST", "/v1/admin/widgets", { origin: false, body: { assistantId: a.id, name: "Site", allowedOrigins: [ORIGIN] } });
    const token = (await call("POST", "/v1/sessions", { body: { widgetId: w.widget.id, anonymousId: "visitor-abcdefghijklmnop" } })).token;
    const conv = (await call("POST", "/v1/conversations", { token, body: {} })).id;
    for (const content of ["I am Mario Rossi, tax code RSSMRA80A01H501U, about my divorce papers", "And the custody of the children?"]) {
      const run = await call("POST", `/v1/conversations/${conv}/runs`, { token, body: { content } });
      let status = "queued";
      for (let i = 0; i < 300 && (status === "queued" || status === "running"); i++) {
        await new Promise((ok) => setTimeout(ok, 20));
        status = (await call("GET", `/v1/runs/${run.run.id}`, { token })).status;
      }
      expect(status).toBe("completed");
    }
    expect(outsider.seen, "runs").toEqual([]);
    // The console preview: safety check and query rewrite.
    const history = [{ role: "user", content: "Divorce papers for Mario Rossi" }, { role: "assistant", content: "At the registry office." }];
    await call("POST", "/v1/admin/assistants/preview", { origin: false, body: { assistantId: a.id, question: "And the custody papers?", history } });
    expect(outsider.seen, "preview").toEqual([]);
    // The handoff summary.
    await call("POST", `/v1/conversations/${conv}/handoff`, { token, body: {} });
    expect(outsider.seen, "handoff").toEqual([]);
    const helpersOnStandard = [...std.seen];
    // Topic analysis: grouped by a model on this network.
    const worker = new JobWorker(sql, s.log, { analyze_topics: (job) => analyzeTopicsJob({ sql, models, log: s.log, publicBaseUrl: "https://assist.example" }, job) });
    const report = await call("POST", "/v1/admin/insights/topics", { origin: false, body: { days: 7 } });
    for (let i = 0; i < 20 && (await worker.tick()); i++);
    expect(await call("GET", `/v1/admin/insights/topics/${report.id}`, { origin: false })).toMatchObject({ status: "completed", method: "model" });
    expect(outsider.seen, "topics").toEqual([]);

    // `fast` may reach the outside model, so the helpers used `private` itself, never what `fast` falls back to.
    expect(auxAlias(models.forTenant(tenantId), "private")).toBe("private");
    expect(helpersOnStandard).toEqual([]);
    for (const task of ["classify", "standalone search query", "Summarize a support conversation"]) expect(own.seen.some((x) => x.includes(task)), task).toBe(true);

    // Topics analysed by `private` itself (the other aliases go outside): its model on this network fails,
    // and the trusted one after it may not get questions held to this network.
    const dpa = Object.assign(new Recorder("dpa", "anthropic"), { privateOverride: true });
    const down = new Recorder("local-down", "openai-compatible", "http://10.0.0.7/v1");
    down.stream = () => {
      throw new ModelError("connection refused", true);
    };
    const elsewhere = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], private: ["extractive"] } });
    elsewhere.register(new Recorder("cloud", "anthropic"), ["standard"]);
    elsewhere.register(dpa, ["private"]);
    elsewhere.register(down, ["private"]);
    const again = await call("POST", "/v1/admin/insights/topics", { origin: false, body: { days: 7 } });
    const [job] = await sql<JobRow[]>`SELECT id, tenant_id, type, payload, attempts FROM jobs WHERE type = 'analyze_topics' AND payload->>'reportId' = ${again.id}`;
    await analyzeTopicsJob({ sql, models: elsewhere, log: s.log, publicBaseUrl: "https://assist.example" }, job!);
    expect(await call("GET", `/v1/admin/insights/topics/${again.id}`, { origin: false })).toMatchObject({ status: "completed", method: "keywords" });
    expect(dpa.seen).toEqual([]);
  });
});
