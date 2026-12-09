/** Capacity and forecast: who answered, budgets and their projection, storage, cost and alerts. */
import { readFileSync } from "node:fs";
import { CapacityAlertCode, type CapacityBudget, type CapacityPeriod } from "@m-ai-a/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { routePermission } from "../src/auth/permissions.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { budgetForecast, capacity, capacityAlerts, capacityThresholds, daysToReach, failoverCause, isLocalModelUrl, type AlertInput } from "../src/insights/capacity.js";
import { overview, periodBounds } from "../src/insights/overview.js";
import { retrieve } from "../src/knowledge/retrieve.js";
import { keywordOnlySearches, noteKeywordOnlySearch } from "../src/knowledge/searchHealth.js";
import { createLogger } from "../src/lib/log.js";
import { newId } from "../src/lib/ids.js";
import { ModelRegistry } from "../src/models/registry.js";
import { OpenAICompatibleChat } from "../src/models/openaiCompatible.js";
import { createServices } from "../src/services.js";

const SECRET = "test-secret-key-0123456789abcdefghijkl";
const thresholds = capacityThresholds(loadConfig({ SECRET_KEY: SECRET }));

const period = (o: Partial<CapacityPeriod> = {}): CapacityPeriod => ({
  from: "2026-12-01T00:00:00.000Z",
  to: "2026-12-07T12:00:00.000Z",
  answers: 0,
  failed: 0,
  inputTokens: 0,
  outputTokens: 0,
  failovers: 0,
  extractiveNoModel: 0,
  extractiveBudget: 0,
  byKind: { cloud: 0, local: 0, extractive: 0, other: 0 },
  p50FirstTokenMs: null,
  p95FirstTokenMs: null,
  cost: null,
  ...o,
});

const budget = (o: Partial<CapacityBudget> = {}): CapacityBudget => ({
  widgetId: "wgt_1",
  widgetName: "Site",
  budget: 1000,
  budgetFrom: "server",
  usedToday: 0,
  usedUp: false,
  resetsAt: "2026-12-08T00:00:00.000Z",
  runsOutAt: null,
  averageDaily: 0,
  averageShare: 0,
  daysToBudget: null,
  ...o,
});

const input = (o: Partial<AlertInput> = {}): AlertInput => ({
  current: period(),
  previous: period(),
  fallbacks: 0,
  topFailure: null,
  budgets: [],
  storage: { attachmentBytes: 0, attachmentCap: null, sources: 0, documents: 0, chunks: 0 },
  failedSources: [],
  ...o,
});

describe("capacity (unit)", () => {
  it("tells model servers on a private network from cloud services", () => {
    for (const u of ["http://localhost:11434/v1", "http://127.0.0.1:8000/v1", "http://[::1]:8000/v1", "http://10.1.2.3/v1", "http://192.168.1.20:11434/v1", "http://ollama:11434/v1", "http://gpu.local/v1"]) {
      expect(isLocalModelUrl(u), u).toBe(true);
    }
    for (const u of ["https://api.openai.com/v1", "https://llm.example.com/v1", "http://8.8.8.8/v1", "http://gpu.internal/v1", "http://llm.lan/v1", null, undefined, "not a url"]) expect(isLocalModelUrl(u), String(u)).toBe(false);
  });

  it("turns failover reasons into plain causes", () => {
    expect(["HTTP 401", "HTTP 403", "HTTP 402", "HTTP 429", "HTTP 404", "HTTP 408", "timeout", "HTTP 503", "HTTP 400", "error", null].map(failoverCause)).toEqual([
      "key", "key", "credit", "rate_limit", "not_found", "timeout", "timeout", "server", "other", "other", "other",
    ]);
  });

  it("projects when growing daily use reaches a limit", () => {
    expect(daysToReach([1000, 2000, 3000, 4000, 5000, 6000, 7000], 10_000)).toBe(2);
    expect(daysToReach([5000, 5000, 5000, 5000, 5000, 5000, 5000], 10_000)).toBeNull();
    expect(daysToReach([7000, 6000, 5000, 4000, 3000, 2000, 1000], 10_000)).toBeNull();
    // Already past the limit on the trend: from tomorrow.
    expect(daysToReach([1000, 3000, 5000, 7000, 9000, 11_000, 13_000], 10_000)).toBe(1);
    // Barely growing: too far away to matter.
    expect(daysToReach([0, 0, 0, 0, 0, 0, 1], 10_000)).toBeNull();
  });

  it("forecasts a daily budget at today's pace", () => {
    const now = new Date("2026-12-07T06:00:00Z");
    // 300 tokens in 6 hours: 1000 are reached 14 hours later, before midnight UTC.
    const f = budgetForecast({ budget: 1000, usedToday: 300, lastDays: [100, 100, 100, 100, 100, 100, 100], now });
    expect(f).toMatchObject({ usedUp: false, averageDaily: 100, averageShare: 0.1, daysToBudget: null });
    expect(f.resetsAt.toISOString()).toBe("2026-12-08T00:00:00.000Z");
    expect(f.runsOutAt?.toISOString()).toBe("2026-12-07T20:00:00.000Z");
    // At a slower pace it lasts the day.
    expect(budgetForecast({ budget: 1000, usedToday: 100, lastDays: [], now }).runsOutAt).toBeNull();
    // Early in the day the pace is measured over at least an hour.
    const early = budgetForecast({ budget: 1000, usedToday: 200, lastDays: [], now: new Date("2026-12-07T00:06:00Z") });
    expect(early.runsOutAt?.toISOString()).toBe("2026-12-07T04:06:00.000Z");
    expect(budgetForecast({ budget: 1000, usedToday: 1000, lastDays: [], now })).toMatchObject({ usedUp: true, runsOutAt: null });
    expect(budgetForecast({ budget: null, usedToday: 5000, lastDays: [10, 20], now })).toMatchObject({ usedUp: false, runsOutAt: null, averageDaily: 15, averageShare: null });
  });

  it("raises each alert above its threshold, most urgent first", () => {
    const busy = period({ answers: 100, failed: 6, p95FirstTokenMs: 12_000 });
    const alerts = capacityAlerts(
      input({
        current: busy,
        previous: period({ answers: 50, failed: 1 }),
        fallbacks: 10,
        topFailure: { id: "mdl_1", name: "Cloud", cause: "key" },
        budgets: [
          budget({ widgetId: "w1", widgetName: "A", usedToday: 1000, usedUp: true }),
          budget({ widgetId: "w2", widgetName: "B", usedToday: 500, runsOutAt: "2026-12-07T20:00:00.000Z" }),
          budget({ widgetId: "w3", widgetName: "C", averageDaily: 850, averageShare: 0.85 }),
          budget({ widgetId: "w4", widgetName: "D", averageDaily: 400, averageShare: 0.4, daysToBudget: 3 }),
          budget({ widgetId: "w5", widgetName: "E", averageDaily: 400, averageShare: 0.4, daysToBudget: 30 }),
          budget({ widgetId: "w6", widgetName: "F", budget: null, usedToday: 10 ** 9, averageShare: null }),
        ],
        storage: { attachmentBytes: 850, attachmentCap: 1000, sources: 1, documents: 0, chunks: 0 },
        failedSources: [{ id: "src_1", name: "Website", error: "HTTP 500", documents: 0 }],
      }),
      thresholds,
    );
    expect(alerts.map((a) => [a.code, a.severity, a.target?.name ?? null])).toEqual([
      ["budget_used_up", "critical", "A"],
      ["storage_high", "warning", null],
      ["model_fallbacks", "warning", "Cloud"],
      ["failed_answers", "warning", null],
      ["budget_runs_out_today", "warning", "B"],
      ["source_sync_failed", "warning", "Website"],
      ["slow_first_token", "warning", null],
      ["budget_average_high", "warning", "C"],
      ["budget_trend", "warning", "D"],
    ]);
    expect(alerts.find((a) => a.code === "model_fallbacks")!.params).toEqual({ percent: 10, count: 10, total: 100, deployment: "Cloud", cause: "key" });
    expect(alerts.find((a) => a.code === "failed_answers")!.params).toEqual({ percent: 6, count: 6, total: 100, previousPercent: 2 });
    expect(alerts.find((a) => a.code === "budget_trend")!.params).toMatchObject({ widget: "D", days: 3, average: 400 });
    expect(alerts.find((a) => a.code === "storage_high")!.params).toEqual({ percent: 85, used: 850, cap: 1000 });
    expect(alerts.find((a) => a.code === "source_sync_failed")!.params).toEqual({ source: "Website", error: "HTTP 500", documents: 0 });
  });

  it("stays quiet below the thresholds and with too few answers", () => {
    expect(capacityAlerts(input({ current: period({ answers: 100, failed: 4, p95FirstTokenMs: 9000 }), fallbacks: 9 }), thresholds)).toEqual([]);
    // Every answer failed, but there are too few of them to tell.
    expect(capacityAlerts(input({ current: period({ answers: 9, failed: 9, p95FirstTokenMs: 60_000 }), fallbacks: 9 }), thresholds)).toEqual([]);
    expect(capacityAlerts(input({ storage: { attachmentBytes: 790, attachmentCap: 1000, sources: 0, documents: 0, chunks: 0 } }), thresholds)).toEqual([]);
    const full = capacityAlerts(input({ storage: { attachmentBytes: 1000, attachmentCap: 1000, sources: 0, documents: 0, chunks: 0 } }), thresholds);
    expect(full.map((a) => [a.code, a.severity])).toEqual([["storage_high", "critical"]]);
  });

  it("counts searches that used keyword matches only over the last hour, per tenant", () => {
    const t0 = Date.parse("2026-12-07T09:00:30Z");
    const none = { failures: 0, lastAt: null, deploymentId: null };
    noteKeywordOnlySearch("ten_a", "embeddings", t0);
    noteKeywordOnlySearch("ten_a", "mdl_emb", t0 + 20 * 60_000);
    expect(keywordOnlySearches("ten_a", t0 + 30 * 60_000)).toEqual({ failures: 2, lastAt: "2026-12-07T09:20:30.000Z", deploymentId: "mdl_emb" });
    expect(keywordOnlySearches("ten_b", t0 + 30 * 60_000)).toEqual(none);
    // Each one leaves the count an hour later.
    expect(keywordOnlySearches("ten_a", t0 + 61 * 60_000).failures).toBe(1);
    expect(keywordOnlySearches("ten_a", t0 + 81 * 60_000)).toEqual(none);

    const keywordOnly = { failures: 2, lastAt: "2026-12-07T09:20:30.000Z", target: { id: "mdl_emb", name: "Embeddings" } };
    expect(capacityAlerts(input({ keywordOnly }), thresholds)).toEqual([
      { code: "search_keyword_only", severity: "warning", params: { failures: 2, lastAt: "2026-12-07T09:20:30.000Z" }, target: { type: "deployment", id: "mdl_emb", name: "Embeddings" } },
    ]);
    // Shown even with few answers; nothing without failures.
    expect(capacityAlerts(input({ current: period({ answers: 1 }), keywordOnly }), thresholds)).toHaveLength(1);
    expect(capacityAlerts(input({ keywordOnly: { failures: 0, lastAt: null, target: null } }), thresholds)).toEqual([]);
  });

  it("warns about a vector index left invalid, whatever the answers", () => {
    expect(capacityAlerts(input({ current: period({ answers: 1 }), invalidVectorIndexes: [768, 1024] }), thresholds)).toEqual([
      { code: "vector_index_invalid", severity: "warning", params: { count: 2, indexes: "chunks_embedding_768, chunks_embedding_1024" }, target: null },
    ]);
    expect(capacityAlerts(input({ invalidVectorIndexes: [] }), thresholds)).toEqual([]);
  });

  it("has every alert put into words by the console", () => {
    const overview = readFileSync(new URL("../static/admin/views/overview.js", import.meta.url), "utf8");
    const words = overview.slice(overview.indexOf("function alertText("), overview.indexOf("function alertList("));
    // Without its case an alert shows its bare code as the title.
    for (const code of CapacityAlertCode.options) expect(words, code).toContain(`case "${code}":`);
  });

  it("reads the thresholds from the configuration", () => {
    expect(thresholds).toEqual({ minAnswers: 10, fallbackPercent: 10, failedPercent: 5, firstTokenMs: 10_000, budgetPercent: 80, budgetDays: 7, storagePercent: 80 });
    const t = capacityThresholds(loadConfig({ SECRET_KEY: SECRET, CAPACITY_ALERT_FAILED_PERCENT: "20", CAPACITY_ALERT_MIN_ANSWERS: "50" }));
    expect(t).toMatchObject({ failedPercent: 20, minAnswers: 50 });
    expect(() => loadConfig({ SECRET_KEY: SECRET, CAPACITY_ALERT_STORAGE_PERCENT: "120" })).toThrow(/CAPACITY_ALERT_STORAGE_PERCENT/);
    expect(routePermission("GET", "/v1/admin/capacity")).toBe("analytics:read");
  });
});

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://shop.example";

describe.skipIf(!DB)("capacity (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  const keys: Record<"a" | "b", string> = { a: "", b: "" };
  const tenants: Record<"a" | "b", string> = { a: "", b: "" };

  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (t: "a" | "b", method: string, path: string, body?: unknown, status?: number) =>
    json(
      app.request(`/v1/admin${path}`, {
        method,
        headers: { authorization: `Bearer ${keys[t]}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      status,
    );
  /** A widget with its own conversation to hang runs on. */
  const widget = async (t: "a" | "b", name: string, dailyTokenBudget: number | null) => {
    const a = await admin(t, "POST", "/assistants", { name: `${name} assistant` }, 201);
    const w = (await admin(t, "POST", "/widgets", { assistantId: a.id, name, allowedOrigins: [ORIGIN], dailyTokenBudget }, 201)).widget;
    const conversationId = newId("cnv");
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conversationId}, ${tenants[t]}, ${a.id}, ${w.id}, 'anon:test', 'anonymous')`;
    return { id: w.id as string, conversationId };
  };
  type W = Awaited<ReturnType<typeof widget>>;
  const run = (
    t: "a" | "b",
    w: W,
    o: { dep: string | null; status?: string; inp?: number; out?: number; ttft?: number | null; failovers?: { deployment: string; error: string }[]; extractive?: string; alias?: string; at?: Date },
  ) => sql`
    INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, deployment_id,
      input_tokens, output_tokens, first_token_ms, timings, created_at, finished_at)
    VALUES (${newId("run")}, ${tenants[t]}, ${w.conversationId}, ${w.id}, 'msg_none', ${o.status ?? "completed"}, ${o.alias ?? "standard"}, 1, ${o.dep},
      ${o.inp ?? 0}, ${o.out ?? 0}, ${o.ttft ?? null},
      ${sql.json({ failovers: o.failovers ?? [], extractive: o.extractive ?? "none" } as never)}, coalesce(${o.at ?? null}::timestamptz, now()), now())`;

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({
      SECRET_KEY: SECRET,
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      DEFAULT_DAILY_TOKEN_BUDGET: "0",
      UPLOAD_STORAGE_PER_TENANT: "1000",
      CAPACITY_ALERT_MIN_ANSWERS: "5",
      CAPACITY_ALERT_FIRST_TOKEN_MS: "5000",
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], quotes: ["extractive"] } });
    models.register(new OpenAICompatibleChat({ id: "cloud", model: "cloud-model", baseUrl: "https://api.example.com/v1", requiresKey: false }), ["standard"]);
    models.register(new OpenAICompatibleChat({ id: "ollama", model: "llama", baseUrl: "http://ollama:11434/v1", requiresKey: false }));
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    for (const t of ["a", "b"] as const) {
      tenants[t] = await createTenant(sql, `Capacity ${t}`);
      const k = generateAdminKey();
      await insertAdminKey(sql, tenants[t], "ci", k.hash, k.prefix);
      keys[t] = k.key;
    }
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("stores optional prices on a connected model", async () => {
    const m = await admin("a", "POST", "/model-connections", { name: "Cloud key", provider: "openai-compatible", baseUrl: "https://llm.example.com/v1", model: "m1", inputPricePerMillion: 1, outputPricePerMillion: 2 }, 201);
    expect(m).toMatchObject({ inputPricePerMillion: 1, outputPricePerMillion: 2 });
    expect(await admin("a", "PATCH", `/model-connections/${m.id}`, { outputPricePerMillion: null }, 200)).toMatchObject({ inputPricePerMillion: 1, outputPricePerMillion: null });
    await admin("a", "PATCH", `/model-connections/${m.id}`, { outputPricePerMillion: 2 }, 200);
    await admin("a", "PATCH", `/model-connections/${m.id}`, { inputPricePerMillion: -1 }, 400);
    const plain = await admin("a", "POST", "/model-connections", { name: "Local", provider: "openai-compatible", baseUrl: "http://10.0.0.5:8000/v1", model: "m2" }, 201);
    expect(plain).toMatchObject({ inputPricePerMillion: null, outputPricePerMillion: null });
  });

  it("reports who answered, speed, budgets, storage, cost and alerts", async () => {
    const [conn] = await sql<{ id: string }[]>`SELECT id FROM model_connections WHERE tenant_id = ${tenants.a} AND name = 'Cloud key'`;
    const mdl = conn!.id;
    const site = await widget("a", "Site", 1000);
    const other = await widget("a", "Other", null);
    for (let i = 0; i < 6; i++) await run("a", site, { dep: mdl, inp: 100, out: 50, ttft: 1000 });
    await run("a", site, { dep: mdl, status: "failed", inp: 100 });
    await run("a", other, { dep: "cloud", inp: 10, out: 10, ttft: 2000, failovers: [{ deployment: mdl, error: "HTTP 401" }] });
    await run("a", other, { dep: "cloud", inp: 10, out: 10, ttft: 2000, failovers: [{ deployment: mdl, error: "HTTP 401" }] });
    await run("a", other, { dep: "extractive", extractive: "model", failovers: [{ deployment: "cloud", error: "timeout" }] });
    await run("a", other, { dep: "extractive", extractive: "budget" });
    await run("a", other, { dep: "ollama", ttft: 30_000 });
    // The period before: same model, eight days ago.
    for (let i = 0; i < 4; i++) await run("a", site, { dep: mdl, inp: 100, out: 50, at: new Date(Date.now() - 8 * 86_400_000) });
    const src = await admin("a", "POST", "/sources", { name: "Website", type: "manual" }, 201);
    await admin("a", "PUT", `/sources/${src.id}/documents`, { title: "Hours", content: "Open from 9 to 5." }, 200);
    await sql`UPDATE knowledge_sources SET status = 'failed', last_error = 'HTTP 500' WHERE id = ${src.id}`;
    await sql`INSERT INTO attachments (id, tenant_id, conversation_id, media_type, size, data) VALUES (${newId("att")}, ${tenants.a}, ${site.conversationId}, 'image/png', 900, '\\x00')`;

    // A UTC offset is refused (the database would split days with the opposite sign).
    await admin("a", "GET", "/capacity?days=7&tz=%2B02:00", undefined, 400);
    const r = await admin("a", "GET", "/capacity?days=7&tz=UTC", undefined, 200);
    expect(r.current).toMatchObject({
      answers: 12,
      failed: 1,
      inputTokens: 720,
      outputTokens: 320,
      failovers: 3,
      extractiveNoModel: 1,
      extractiveBudget: 1,
      byKind: { cloud: 8, local: 1, extractive: 2, other: 0 },
      p50FirstTokenMs: 1000,
    });
    expect(r.current.p95FirstTokenMs).toBeCloseTo(18_800);
    expect(r.previous).toMatchObject({ answers: 4, failed: 0, inputTokens: 400 });
    expect(r.daily).toHaveLength(7);
    expect(r.daily.at(-1)).toMatchObject({ answers: 12, failed: 1, failovers: 3, extractive: 2 });
    expect(r.daily.at(-1).cost).toBeCloseTo(0.0013);

    const byId = Object.fromEntries(r.deployments.map((x: { id: string }) => [x.id, x]));
    expect(r.deployments[0].id).toBe(mdl);
    expect(byId[mdl]).toMatchObject({ name: "Cloud key", model: "m1", kind: "cloud", connected: true, answers: 6, failed: 1, failedOver: 2, p95FirstTokenMs: 1000 });
    expect(byId[mdl].cost).toBeCloseTo(0.0013);
    expect(byId.cloud).toMatchObject({ name: "cloud", kind: "cloud", connected: false, answers: 2, failedOver: 1, cost: null });
    expect(byId.ollama).toMatchObject({ kind: "local", answers: 1 });
    expect(byId.extractive).toMatchObject({ kind: "extractive", answers: 2 });

    // Cost: priced answers only, with the period before at today's prices; unpriced cloud answers make it partial.
    expect(r.cost.period).toBeCloseTo(0.0013);
    expect(r.cost.previousPeriod).toBeCloseTo(0.0008);
    expect(r.cost.partial).toBe(true);
    const days = (Date.parse(r.current.to) - Date.parse(r.current.from)) / 86_400_000;
    expect(r.cost.next30Days).toBeCloseTo((0.0013 / Math.max(1, days)) * 30, 5);

    const site1 = r.budgets.find((b: CapacityBudget) => b.widgetId === site.id);
    expect(site1).toMatchObject({ budget: 1000, budgetFrom: "widget", usedToday: 1000, usedUp: true, runsOutAt: null });
    expect(r.budgets.find((b: CapacityBudget) => b.widgetId === other.id)).toMatchObject({ budget: null, budgetFrom: "server", averageShare: null });
    expect(r.storage).toEqual({ attachmentBytes: 900, attachmentCap: 1000, sources: 1, documents: 1, chunks: 1 });

    // "Local" is on a private address, which this server may not call.
    expect(r.alerts.map((a: { code: string }) => a.code)).toEqual(["budget_used_up", "storage_high", "model_fallbacks", "failed_answers", "source_sync_failed", "slow_first_token", "model_unreachable"]);
    expect(r.alerts.at(-1)).toMatchObject({ target: { type: "deployment", name: "Local" } });
    expect(r.alerts.find((a: { code: string }) => a.code === "model_fallbacks")).toMatchObject({
      params: { percent: 25, count: 3, total: 12, deployment: "Cloud key", cause: "key" },
      target: { type: "deployment", id: mdl, name: "Cloud key" },
    });
    expect(r.alerts.find((a: { code: string }) => a.code === "failed_answers").params).toMatchObject({ previousPercent: 0 });
    // A failed source says what it still holds: the last copy read, or nothing at all.
    const failed = async () => (await admin("a", "GET", "/capacity?days=7&tz=UTC", undefined, 200)).alerts.find((a: { code: string }) => a.code === "source_sync_failed");
    expect((await failed()).params).toEqual({ source: "Website", error: "HTTP 500", documents: 1 });
    await sql`DELETE FROM documents WHERE source_id = ${src.id}`;
    expect((await failed()).params).toEqual({ source: "Website", error: "HTTP 500", documents: 0 });
  });

  it("forecasts budgets from the last days, per tenant", async () => {
    const growing = await widget("b", "Growing", 10_000);
    const steady = await widget("b", "Steady", 5000);
    const midnight = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z").getTime();
    for (let d = 1; d <= 7; d++) {
      const at = new Date(midnight - d * 86_400_000 + 3_600_000);
      // Quotes-only answers on an alias without a language model are no fallback.
      await run("b", growing, { dep: "extractive", extractive: "model", alias: "quotes", inp: (8 - d) * 1000, at });
      await run("b", steady, { dep: "extractive", extractive: "model", alias: "quotes", inp: 4000, at });
    }
    const r = await admin("b", "GET", "/capacity?days=7&tz=Europe/Rome", undefined, 200);
    expect(r.budgets.find((b: CapacityBudget) => b.widgetId === growing.id)).toMatchObject({ usedToday: 0, averageDaily: 4000, averageShare: 0.4, daysToBudget: 2, runsOutAt: null });
    expect(r.budgets.find((b: CapacityBudget) => b.widgetId === steady.id)).toMatchObject({ averageDaily: 4000, averageShare: 0.8, daysToBudget: null });
    expect(r.alerts.map((a: { code: string; params: { widget: string } }) => [a.code, a.params.widget])).toEqual([
      ["budget_average_high", "Steady"],
      ["budget_trend", "Growing"],
    ]);
    // Nothing of the other tenant, and no cost without prices.
    expect(r.deployments.map((x: { id: string }) => x.id)).toEqual(["extractive"]);
    expect(r.cost).toBeNull();
    expect(r.current.cost).toBeNull();
    expect(r.storage).toMatchObject({ attachmentBytes: 0, sources: 0 });
    await admin("b", "GET", "/capacity?days=0", undefined, 400);
  });

  it("warns when the knowledge search used keyword matches only in the last hour", async () => {
    const src = await admin("b", "POST", "/sources", { name: "Guide", type: "manual" }, 201);
    await admin("b", "PUT", `/sources/${src.id}/documents`, { title: "Opening hours", content: "The office opening hours: it opens at nine." }, 200);
    const down = {
      id: "emb-down",
      model: "e1",
      embed: async (): Promise<number[][]> => {
        throw new Error("connection refused");
      },
    };
    const search = () => retrieve(sql, { embeddings: down }, createLogger("silent"), { tenantId: tenants.b, sourceIds: [src.id], access: ["public"], query: "office opening hours" });
    expect((await search()).length).toBeGreaterThan(0);
    await search();
    const r = await admin("b", "GET", "/capacity?days=7", undefined, 200);
    const alert = r.alerts.find((a: { code: string }) => a.code === "search_keyword_only");
    expect(alert).toMatchObject({ severity: "warning", params: { failures: 2 }, target: { type: "deployment", id: "emb-down", name: "emb-down" } });
    expect(Date.now() - Date.parse(alert.params.lastAt)).toBeLessThan(60_000);
    // The other tenant's searches did not fail.
    expect((await admin("a", "GET", "/capacity?days=7", undefined, 200)).alerts.map((a: { code: string }) => a.code)).not.toContain("search_keyword_only");
  });

  it("warns when search by meaning runs without its index, to the tenants whose passages it serves", async () => {
    const src = await admin("b", "POST", "/sources", { name: "Index", type: "manual" }, 201);
    await admin("b", "PUT", `/sources/${src.id}/documents`, { title: "Fees", content: "The fees of the office are listed here." }, 200);
    // A passage whose vector does not fit its dimension: the build of that dimension's index fails, and leaves it invalid.
    await sql`UPDATE chunks SET embedding = '[1,2,3]'::vector, embedding_model = 'fake-5', embedding_dim = 5 WHERE source_id = ${src.id}`;
    const codes = async (t: "a" | "b") => (await admin(t, "GET", "/capacity?days=7", undefined, 200)).alerts.map((a: { code: string }) => a.code);
    try {
      await sql
        .unsafe("CREATE INDEX CONCURRENTLY chunks_embedding_5 ON chunks USING hnsw ((embedding::vector(5)) vector_cosine_ops) WHERE embedding_dim = 5")
        .catch(() => {});
      const r = await admin("b", "GET", "/capacity?days=7", undefined, 200);
      expect(r.alerts.find((a: { code: string }) => a.code === "vector_index_invalid")).toEqual({
        code: "vector_index_invalid",
        severity: "warning",
        params: { count: 1, indexes: "chunks_embedding_5" },
        target: null,
      });
      // Tenant a has no passages of that dimension.
      expect(await codes("a")).not.toContain("vector_index_invalid");
      // While a server builds it (and holds the build's lock), it is not a problem yet.
      const builder = await sql.reserve();
      try {
        await builder`SELECT pg_advisory_lock(7243002, 5)`;
        expect(await codes("b")).not.toContain("vector_index_invalid");
      } finally {
        await builder`SELECT pg_advisory_unlock(7243002, 5)`;
        builder.release();
      }
    } finally {
      await sql.unsafe("DROP INDEX IF EXISTS chunks_embedding_5");
      await admin("b", "DELETE", `/sources/${src.id}`, undefined);
    }
    expect(await codes("b")).not.toContain("vector_index_invalid");
  });

  it("counts a connection on a private address as outside while this server may not call such addresses", async () => {
    // OUTBOUND_ALLOW_PRIVATE_NETWORKS is off here.
    const office = await admin("b", "POST", "/model-connections", { name: "Office", provider: "openai-compatible", baseUrl: "http://10.0.0.5:8000/v1", model: "m" }, 201);
    expect(office.location).toBe("external");
    await run("b", await widget("b", "Desk", null), { dep: office.id, inp: 10, out: 10 });
    const r = await admin("b", "GET", "/capacity?days=7&tz=UTC", undefined, 200);
    expect(r.deployments.find((x: { id: string }) => x.id === office.id)).toMatchObject({ kind: "cloud", answers: 1 });
    // The console's own check says the same.
    const at = async (baseUrl: string) => (await admin("b", "GET", `/model-connections/location?${new URLSearchParams({ provider: "openai-compatible", baseUrl })}`, undefined, 200)).location;
    expect([await at("http://ollama:11434/v1"), await at("http://10.0.0.7:8000/v1")]).toEqual(["external", "external"]);

    // A trusted one serves private as a trusted outside model, the same in every view.
    const trusted = await admin("b", "POST", "/model-connections", { name: "Trusted", provider: "openai-compatible", baseUrl: "http://10.0.0.6:8000/v1", model: "m", aliases: ["private"], trustedPrivate: true }, 201);
    expect(trusted).toMatchObject({ location: "external", trustedPrivate: true });
    const listed = (await admin("b", "GET", "/model-connections", undefined, 200)) as { id: string }[];
    expect(listed.find((x) => x.id === trusted.id)).toMatchObject({ location: "external", trustedPrivate: true });
    const models = (await admin("b", "GET", "/models", undefined, 200)) as { alias: string; deployments: { id: string }[] }[];
    expect(models.find((m) => m.alias === "private")!.deployments.find((d) => d.id === trusted.id)).toMatchObject({ location: "external", trustedPrivate: true });
    await run("b", await widget("b", "Desk 2", null), { dep: trusted.id, inp: 10, out: 10 });
    const r2 = await admin("b", "GET", "/capacity?days=7&tz=UTC", undefined, 200);
    expect(r2.deployments.find((x: { id: string }) => x.id === trusted.id)).toMatchObject({ kind: "cloud", answers: 1 });

    // This server may not call either of them: said on the models page and once each in the alerts.
    const priv = models.find((m) => m.alias === "private") as unknown as { problems?: { code: string; deployment?: string }[] };
    expect(priv.problems).toContainEqual({ code: "model_unreachable", deployment: trusted.id, fix: "outbound" });
    expect(priv.problems?.map((p) => p.code)).not.toContain("private_outside_only");
    await admin("b", "POST", "/assistants", { name: "In-house", modelAlias: "private" }, 201);
    const alerts = (await admin("b", "GET", "/capacity?days=7&tz=UTC", undefined, 200)).alerts as { code: string; target: { name: string } | null }[];
    expect(alerts.filter((a) => a.code === "model_unreachable").map((a) => a.target?.name).sort()).toEqual(["Office", "Trusted"]);
    expect(alerts.map((a) => a.code)).not.toContain("private_model_dropped");

    // One that only helpers use (no assistant) is named too.
    await admin("b", "POST", "/model-connections", { name: "Helper", provider: "openai-compatible", baseUrl: "http://10.0.0.8:8000/v1", model: "m", aliases: ["fast"] }, 201);
    // An alias whose only model cannot be called: its assistants get the standard models, as for an alias nobody defines.
    await admin("b", "POST", "/model-connections", { name: "Support", provider: "openai-compatible", baseUrl: "http://10.0.0.7:8000/v1", model: "m", aliases: ["support"] }, 201);
    await admin("b", "POST", "/assistants", { name: "Help desk", modelAlias: "support" }, 201);
    const later = (await admin("b", "GET", "/capacity?days=7&tz=UTC", undefined, 200)).alerts as { code: string; severity: string; params: Record<string, unknown>; target: { name: string } | null }[];
    expect(later.filter((a) => a.code === "model_unreachable").map((a) => [a.target?.name, a.params.fix]).sort()).toEqual([
      ["Helper", "outbound"],
      ["Office", "outbound"],
      ["Support", "outbound"],
      ["Trusted", "outbound"],
    ]);
    expect(later.find((a) => a.code === "alias_missing")).toMatchObject({ severity: "critical", params: { alias: "support", assistants: "Help desk" }, target: { id: "support" } });
  });

  it("counts an answer written in the same millisecond as the report", async () => {
    const w = await widget("b", "Same instant", null);
    // In one transaction now() does not move: the answer and the report share the same instant.
    await sql.begin(async (tx) => {
      const db = tx as unknown as Sql;
      const [x] = await tx<{ id: string }[]>`
        INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, deployment_id, created_at, finished_at)
        VALUES (${newId("run")}, ${tenants.b}, ${w.conversationId}, ${w.id}, 'msg_none', 'completed', 'standard', 1, 'same-instant', now(), now())
        RETURNING id`;
      const { from, to } = await periodBounds(db, 7, "UTC");
      const [row] = await tx<{ inside: boolean }[]>`SELECT created_at < ${to} AS inside FROM runs WHERE id = ${x!.id}`;
      expect(row!.inside).toBe(true);

      const r = await capacity({ sql: db, models: s.models, cfg: s.cfg }, tenants.b, 7, "UTC");
      expect(r.deployments.find((d) => d.id === "same-instant")).toMatchObject({ answers: 1 });
      expect(r.daily).toHaveLength(7);
      const [all] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM runs WHERE tenant_id = ${tenants.b} AND created_at >= ${from}`;
      const o = await overview(db, tenants.b, 7, "UTC");
      expect(o.current.questions).toBe(all!.n);
      expect(o.daily).toHaveLength(7);
      await tx`DELETE FROM runs WHERE id = ${x!.id}`;
    });
  });
});
