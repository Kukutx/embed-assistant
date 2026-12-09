/**
 * Tokens of answers that end early, with the real adapters against fake provider APIs that bill like the real ones:
 * Anthropic bills the prompt at message_start and says the output at message_delta; an OpenAI-compatible server says
 * both only in its last chunk. An answer stopped, deleted, cut off or no longer read still counts what was billed,
 * once (adapters: onPartialUsage; the ledger with the server: budget and totals).
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/log.js";
import { budgetUsedUp } from "../src/lib/rateLimit.js";
import { AnthropicChat } from "../src/models/anthropic.js";
import { OpenAICompatibleChat } from "../src/models/openaiCompatible.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { estimateInputTokens, estimateTokens } from "../src/models/usageEstimate.js";
import { noteFailover, noteHelperUsage } from "../src/runs/timings.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
const SECRET = "test-secret-key-0123456789abcdefghijkl";
const ANTHROPIC_PORT = Number(process.env.LEDGER_ANTHROPIC_TEST_PORT ?? 8986);
const OPENAI_PORT = Number(process.env.LEDGER_OPENAI_TEST_PORT ?? 8987);
const INPUT = 5000;
const OUTPUT = 300;
const FIRST = "The offices open at 9 ";
const REST = "and close at 17.";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T> | T, done: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  let v = await read();
  while (!done(v) && Date.now() < end) {
    await sleep(25);
    v = await read();
  }
  return v;
}

/** How the fake APIs answer: in full, in full without a usage chunk, holding after the first words (or after many), cutting off there, or refusing (500). */
type Mode = "full" | "no-usage" | "hold" | "many-hold" | "cut" | "error";
const api = { mode: "full" as Mode, calls: 0, waiting: [] as (() => void)[] };
const release = () => {
  for (const f of api.waiting.splice(0)) f();
};

function respond(res: ServerResponse, first: () => void, finish: () => void) {
  api.calls++;
  if (api.mode === "error") {
    res.writeHead(500, { "content-type": "application/json" }).end('{"error":{"message":"overloaded"}}');
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  first();
  const end = () => {
    if (res.writableEnded || res.destroyed) return;
    finish();
    res.end();
  };
  if (api.mode === "cut") setTimeout(() => res.destroy(), 20);
  else if (api.mode === "hold" || api.mode === "many-hold") api.waiting.push(end);
  else setTimeout(end, 10);
}

const sse = (res: ServerResponse, type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const anthropicApi = createServer((rq, res) => {
  rq.resume();
  rq.on("end", () =>
    respond(
      res,
      () => {
        sse(res, "message_start", { message: { id: "msg_t", type: "message", role: "assistant", content: [], model: "claude-t", stop_reason: null, stop_sequence: null, usage: { input_tokens: INPUT - 1000, cache_read_input_tokens: 1000, output_tokens: 1 } } });
        sse(res, "content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        sse(res, "content_block_delta", { index: 0, delta: { type: "text_delta", text: FIRST } });
        if (api.mode === "many-hold") for (let i = 0; i < 49; i++) sse(res, "content_block_delta", { index: 0, delta: { type: "text_delta", text: "x".repeat(40) } });
      },
      () => {
        sse(res, "content_block_delta", { index: 0, delta: { type: "text_delta", text: REST } });
        sse(res, "content_block_stop", { index: 0 });
        sse(res, "message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: OUTPUT } });
        sse(res, "message_stop", {});
      },
    ),
  );
});
const data = (res: ServerResponse, v: unknown) => res.write(`data: ${typeof v === "string" ? v : JSON.stringify(v)}\n\n`);
const openaiApi = createServer((rq, res) => {
  rq.resume();
  rq.on("end", () =>
    respond(
      res,
      () => data(res, { choices: [{ delta: { role: "assistant", content: FIRST } }] }),
      () => {
        data(res, { choices: [{ delta: { content: REST }, finish_reason: "stop" }] });
        if (api.mode !== "no-usage") data(res, { choices: [], usage: { prompt_tokens: INPUT, completion_tokens: OUTPUT } });
        data(res, "[DONE]");
      },
    ),
  );
});

const request = (signal: AbortSignal, partial: { inputTokens: number; outputTokens: number }[]): ChatRequest => ({
  system: "You answer questions about the town hall.",
  messages: [{ role: "user", content: "What are the opening hours?" }],
  question: "What are the opening hours?",
  sources: [],
  maxOutputTokens: 500,
  signal,
  onPartialUsage: (u) => partial.push(u),
});

/** Reads a call as the executor does: usage chunks and early-end reports, and stops where told. */
async function read(model: ChatModel, how: "all" | "stop-reading" | "abort" | "busy-abort") {
  const ctl = new AbortController();
  const partial: { inputTokens: number; outputTokens: number }[] = [];
  const usage: ChatChunk[] = [];
  let error: unknown;
  try {
    for await (const chunk of model.stream(request(ctl.signal, partial))) {
      if (chunk.type === "usage") usage.push(chunk);
      if (chunk.type === "text" && how === "stop-reading") break;
      if (chunk.type === "text" && how === "abort") ctl.abort(new Error("stopped"));
      if (chunk.type === "text" && how === "busy-abort" && !ctl.signal.aborted) {
        // Stopped while the caller is busy with a piece (storing it): no read is waiting.
        ctl.abort(new Error("stopped"));
        await sleep(100);
      }
    }
  } catch (err) {
    error = err;
  }
  return { partial, usage, error };
}

beforeAll(async () => {
  await new Promise<void>((r) => anthropicApi.listen(ANTHROPIC_PORT, "127.0.0.1", r));
  await new Promise<void>((r) => openaiApi.listen(OPENAI_PORT, "127.0.0.1", r));
});
afterAll(async () => {
  release();
  await new Promise<void>((r) => anthropicApi.close(() => r()));
  await new Promise<void>((r) => openaiApi.close(() => r()));
});

describe("adapters: the tokens of a call that ends early", () => {
  const anthropic = new AnthropicChat({ id: "claude-t", model: "claude-t", apiKey: "sk-t", baseUrl: `http://127.0.0.1:${ANTHROPIC_PORT}`, serverFallback: false });
  const openai = new OpenAICompatibleChat({ id: "oai-t", model: "oai-t", baseUrl: `http://127.0.0.1:${OPENAI_PORT}/v1`, requiresKey: false });
  const req = request(new AbortController().signal, []);
  const estimated = { inputTokens: estimateInputTokens(req), outputTokens: estimateTokens(FIRST.length) };

  afterAll(() => {
    release();
    api.mode = "full";
  });

  it("reports nothing early when the call ends normally: the usage chunk, once", async () => {
    api.mode = "full";
    expect(await read(anthropic, "all")).toMatchObject({ partial: [], usage: [{ inputTokens: INPUT, outputTokens: OUTPUT }], error: undefined });
    expect(await read(openai, "all")).toMatchObject({ partial: [], usage: [{ inputTokens: INPUT, outputTokens: OUTPUT }], error: undefined });
  });

  it("estimates nothing for an answer that ends normally without a usage chunk (a server that ignores include_usage)", async () => {
    api.mode = "no-usage";
    expect(await read(openai, "all")).toMatchObject({ partial: [], usage: [], error: undefined });
  });

  it("reports what was billed when the caller stops reading (a blocked term, a hand-off)", async () => {
    api.mode = "hold";
    const a = await read(anthropic, "stop-reading");
    expect(a).toMatchObject({ usage: [], error: undefined });
    expect(a.partial).toEqual([{ inputTokens: INPUT, outputTokens: estimateTokens(FIRST.length) }]);
    const o = await read(openai, "stop-reading");
    expect(o).toMatchObject({ usage: [], error: undefined });
    expect(o.partial).toEqual([estimated]);
    release();
  });

  it("reports what was billed when the call is stopped (the visitor's Stop, a deletion)", async () => {
    api.mode = "hold";
    for (const [model, expected] of [
      [anthropic, { inputTokens: INPUT, outputTokens: estimateTokens(FIRST.length) }],
      [openai, estimated],
    ] as const) {
      const r = await read(model, "abort");
      expect(r.usage).toEqual([]);
      expect(r.error).toBeDefined();
      expect(r.partial).toEqual([expected]);
    }
    release();
  });

  it("estimates the output written when a stop ends the Anthropic stream quietly (the caller busy, no read waiting)", async () => {
    api.mode = "many-hold";
    const r = await read(anthropic, "busy-abort");
    const counts = [...r.usage.flatMap((c) => (c.type === "usage" ? [c] : [])), ...r.partial];
    // Once, with the input billed and at least the first words written (the SDK may have read more).
    expect(counts.map((c) => c.inputTokens)).toEqual([INPUT]);
    expect(counts[0]!.outputTokens).toBeGreaterThanOrEqual(estimateTokens(FIRST.length));
    release();
  });

  it("reports what was billed when the stream is cut off, and nothing when the call was refused", async () => {
    api.mode = "cut";
    for (const model of [anthropic, openai]) {
      const r = await read(model, "all");
      expect(r.error).toBeDefined();
      expect(r.usage).toEqual([]);
      expect(r.partial).toHaveLength(1);
      expect(r.partial[0]!.inputTokens).toBeGreaterThan(0);
    }
    api.mode = "error";
    for (const model of [anthropic, openai]) expect(await read(model, "all")).toMatchObject({ partial: [], usage: [] });
    api.mode = "full";
  });
});

describe("router: every model call's tokens reach the usage listener once (usage export, model_usage)", () => {
  afterAll(() => {
    release();
    api.mode = "full";
  });

  it("tells the listener a call's usage, also when the caller stops reading", async () => {
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register(new AnthropicChat({ id: "claude-r", model: "claude-r", apiKey: "sk-t", baseUrl: `http://127.0.0.1:${ANTHROPIC_PORT}`, serverFallback: false }), ["real"]);
    const told: { deployment: string; inputTokens: number; outputTokens: number }[] = [];
    models.setUsageListener((u) => told.push({ deployment: u.deployment, inputTokens: u.inputTokens, outputTokens: u.outputTokens }));
    const ask = async (stop: boolean) => {
      for await (const { chunk } of models.stream("real", request(new AbortController().signal, []))) if (stop && chunk.type === "text") break;
    };
    api.mode = "full";
    await ask(false);
    expect(told).toEqual([{ deployment: "claude-r", inputTokens: INPUT, outputTokens: OUTPUT }]);
    api.mode = "hold";
    await ask(true);
    expect(told).toEqual([
      { deployment: "claude-r", inputTokens: INPUT, outputTokens: OUTPUT },
      { deployment: "claude-r", inputTokens: INPUT, outputTokens: estimateTokens(FIRST.length) },
    ]);
    release();
  });
});

describe.skipIf(!DB)("usage ledger with the real Anthropic adapter (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let tenantId = "";

  const req = (method: string, path: string, body?: unknown, auth = `Bearer ${key}`) =>
    app.request(path, {
      method,
      headers: { origin: SITE, ...(auth ? { authorization: auth } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (r: Response | Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status = 200) => json(req(method, `/v1/admin${path}`, body), status);
  const widget = async (extra: Record<string, unknown> = {}) => {
    const a = await admin("POST", "/assistants", { name: "Real", modelAlias: "real", followUps: false, queryRewrite: false }, 201);
    return (await admin("POST", "/widgets", { assistantId: a.id, name: "Site", allowedOrigins: [SITE], ...extra }, 201)).widget as { id: string };
  };
  const visitor = async (widgetId: string) => {
    const anonymousId = `visitor-${newId("anon").slice(-20).toLowerCase()}`;
    const token = (await json(req("POST", "/v1/sessions", { widgetId, anonymousId }, ""), 201)).token as string;
    const call = (method: string, path: string, body?: unknown) => req(method, path, body, `Bearer ${token}`);
    const conversation = async () => (await json(call("POST", "/v1/conversations", {}), 201)).id as string;
    const ask = async (conv: string) => (await json(call("POST", `/v1/conversations/${conv}/runs`, { content: "What are the opening hours?" }), 202)).run.id as string;
    const events = async (run: string) => (await (await call("GET", `/v1/runs/${run}/events`)).text()).split("\n").filter((l) => l.startsWith("event: ")).map((l) => l.slice(7));
    return { call, conversation, ask, events };
  };
  const ledger = async (widgetId: string) => {
    const [r] = await sql<{ inp: string; out: string; runs: number }[]>`
      SELECT coalesce(sum(input_tokens), 0) AS inp, coalesce(sum(output_tokens), 0) AS out, coalesce(sum(runs), 0)::int AS runs
      FROM usage_ledger WHERE tenant_id = ${tenantId} AND widget_id = ${widgetId}`;
    return { inputTokens: Number(r!.inp), outputTokens: Number(r!.out), runs: r!.runs };
  };
  const partOut = estimateTokens(FIRST.length);
  /** The visitor was sent the first words (so the adapter read them). */
  const shown = (run: string, ms = 10_000) =>
    until(async () => (await sql`SELECT 1 FROM run_events WHERE run_id = ${run} AND type = 'message.delta'`).length > 0, (x) => x, ms);

  beforeAll(async () => {
    sql = createSql(DB!, 10);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({
      SECRET_KEY: SECRET,
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      DEFAULT_DAILY_TOKEN_BUDGET: "0",
      RATE_LIMIT_RUNS_PER_MINUTE: "1000",
    });
    const models = new ModelRegistry(
      { deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } },
      { onHelperUsage: noteHelperUsage, onFailover: (from, err, helper) => noteFailover(from, err, helper ? "helper" : "answer") },
    );
    models.register(new AnthropicChat({ id: "claude-t", model: "claude-t", apiKey: "sk-t", baseUrl: `http://127.0.0.1:${ANTHROPIC_PORT}`, serverFallback: false }), ["real"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
  });

  afterAll(async () => {
    release();
    api.mode = "full";
    await s?.executor.shutdown(2000);
    await sql?.end({ timeout: 5 });
  });

  it("counts a completed answer as the API billed it", async () => {
    api.mode = "full";
    const w = await widget();
    const v = await visitor(w.id);
    expect((await v.events(await v.ask(await v.conversation()))).at(-1)).toBe("run.completed");
    expect(await ledger(w.id)).toEqual({ inputTokens: INPUT, outputTokens: OUTPUT, runs: 1 });
  });

  it("counts what was billed when the visitor deletes the conversation after the first words", async () => {
    api.mode = "hold";
    const w = await widget();
    const v = await visitor(w.id);
    const conv = await v.conversation();
    expect(await shown(await v.ask(conv))).toBe(true);
    expect((await v.call("DELETE", `/v1/conversations/${conv}`)).status).toBe(204);
    expect(await until(() => ledger(w.id), (l) => l.inputTokens > 0)).toEqual({ inputTokens: INPUT, outputTokens: partOut, runs: 1 });
    release();
  });

  it("counts what was billed when the visitor stops the answer after the first words", async () => {
    api.mode = "hold";
    const w = await widget();
    const v = await visitor(w.id);
    const run = await v.ask(await v.conversation());
    expect(await shown(run)).toBe(true);
    await json(v.call("POST", `/v1/runs/${run}/cancel`), 202);
    expect((await v.events(run)).at(-1)).toBe("run.cancelled");
    expect(await ledger(w.id)).toEqual({ inputTokens: INPUT, outputTokens: partOut, runs: 1 });
    release();
  });

  it("runs the budget out when each answer is deleted after its first words", async () => {
    api.mode = "hold";
    const w = await widget({ dailyTokenBudget: 6000 });
    const v = await visitor(w.id);
    const modes: string[] = [];
    let called = 0;
    for (let i = 0; i < 4; i++) {
      const conv = await v.conversation();
      const seen = api.calls;
      const run = await v.ask(conv);
      // The first words of the model, or of the quotes-only mode (which calls no model).
      expect(await shown(run)).toBe(true);
      const model = api.calls > seen;
      modes.push(model ? "model" : "quotes");
      if (model) called++;
      else await v.events(run);
      await v.call("DELETE", `/v1/conversations/${conv}`);
      await until(() => ledger(w.id), (l) => l.runs === i + 1 && l.inputTokens === INPUT * called);
    }
    release();
    expect(modes).toEqual(["model", "model", "quotes", "quotes"]);
    expect(await budgetUsedUp(sql, 0, { tenantId, widgetId: w.id, budget: 6000 })).toEqual({ used: 2 * (INPUT + partOut), budget: 6000 });
  });
});
