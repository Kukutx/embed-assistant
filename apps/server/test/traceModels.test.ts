/**
 * The model of each answer's trace in words (GET /v1/admin/conversations/{id}/runs, `model`): read now from the
 * tenant's console connections and the server's deployments, against Postgres (TEST_DATABASE_URL). No model is called.
 */
import { RunTraceList } from "@m-ai-a/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { serviceName } from "../src/models/region.js";
import { modelsInWords } from "../src/runs/trace.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://town.example.com";
const KEY = "sk-trace-test-never-called-0123456789";

describe("the name of a model's cloud service", () => {
  it("names known clouds by their address, Claude without one as Anthropic, and nothing else", () => {
    expect(serviceName({ provider: "anthropic", baseUrl: null })).toBe("Anthropic");
    expect(serviceName({ provider: "anthropic" })).toBe("Anthropic");
    expect(serviceName({ provider: "openai-compatible", baseUrl: "https://api.openai.com/v1" })).toBe("OpenAI");
    expect(serviceName({ provider: "openai-compatible", baseUrl: "https://bedrock-runtime.eu-central-1.amazonaws.com/v1" })).toBe("AWS Bedrock");
    // Which endpoint of a service is not part of its name.
    expect(serviceName({ provider: "openai-compatible", baseUrl: "https://eu.api.openai.com/v1" })).toBe("OpenAI");
    expect(serviceName({ provider: "openai-compatible", baseUrl: "https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi" })).toBe("Google Vertex AI");
    // A server on the operator's network, an unknown host, the quotes-only mode, an address that does not parse.
    expect(serviceName({ provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1" })).toBeNull();
    expect(serviceName({ provider: "openai-compatible", baseUrl: "https://llm.example.com/v1" })).toBeNull();
    expect(serviceName({ provider: "builtin" })).toBeNull();
    expect(serviceName({ provider: "openai-compatible", baseUrl: "not an address" })).toBeNull();
  });
});

describe.skipIf(!DB)("trace models in words (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let keyA: string;
  let keyB: string;
  let tenantA: string;
  let conv: string;
  let runId: string;

  const req = (method: string, path: string, opts: { key?: string; body?: unknown } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (key: string, method: string, path: string, body?: unknown, status?: number) => json(req(method, `/v1/admin${path}`, { key, body }), status);
  /** The trace of the visitor's answer, as the console reads it (checked against the protocol), as if `deployment` had written it. */
  const traced = async (deployment: string | null) => {
    await sql`UPDATE runs SET deployment_id = ${deployment} WHERE id = ${runId}`;
    const list = RunTraceList.parse(await admin(keyA, "GET", `/conversations/${conv}/runs`, undefined, 200));
    expect(list.items).toHaveLength(1);
    return list.items[0]!;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true",
    });
    // Answers come from the quotes-only mode; the other deployments are only named.
    const models = new ModelRegistry({
      deployments: [
        { id: "server-claude", provider: "anthropic", model: "claude-sonnet-5-5", apiKey: KEY },
        { id: "server-local", provider: "openai-compatible", model: "local-big", baseUrl: "http://127.0.0.1:9/v1", requiresKey: false, vision: false },
        // Named otherwise than its mode: the trace names the mode, not this id.
        { id: "quotes", provider: "builtin-extractive" },
      ],
      aliases: { standard: ["quotes"], fast: ["quotes"] },
    });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    for (const [name, set] of [["A", (k: string, t: string) => ((keyA = k), (tenantA = t))], ["B", (k: string) => (keyB = k)]] as const) {
      const tenantId = await createTenant(sql, name);
      const k = generateAdminKey();
      await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
      set(k.key, tenantId);
    }
    const a = await admin(keyA, "POST", "/assistants", { name: "Help", followUps: false, queryRewrite: false }, 201);
    const w = await admin(keyA, "POST", "/widgets", { assistantId: a.id, name: "Town", allowedOrigins: [ORIGIN] }, 201);
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId: w.widget.id, anonymousId: "trace-models-abcdefghijklmnop" } }), 201)).token as string;
    // A visitor's question, answered by the quotes-only mode.
    conv = (await json(req("POST", "/v1/conversations", { key: token, body: {} }), 201)).id;
    runId = (await json(req("POST", `/v1/conversations/${conv}/runs`, { key: token, body: { content: "When is the registry office open?" } }), 202)).run.id;
    for (let i = 0; i < 100; i++) {
      const run = await json(req("GET", `/v1/runs/${runId}`, { key: token }));
      if (run.status !== "queued" && run.status !== "running") break;
      await new Promise((ok) => setTimeout(ok, 30));
    }
    expect((await traced("quotes")).status).toBe("completed");
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      s?.connections.stop();
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  // Their own alias, which no assistant uses: nothing calls them.
  const connect = (key: string, body: Record<string, unknown>) => admin(key, "POST", "/model-connections", { aliases: ["trace"], ...body }, 201);

  it("names a console connection by its model, its cloud service and the connection's own name", async () => {
    const main = await connect(keyA, { name: "Main key", provider: "anthropic", model: "claude-haiku-5-5", apiKey: KEY });
    const spare = await connect(keyA, { name: "Spare key", provider: "anthropic", model: "claude-haiku-5-5", apiKey: KEY });
    const office = await connect(keyA, { name: "Office GPU", provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "local-small" });
    const t = await traced(main.id);
    expect(t).toMatchObject({ modelAlias: "standard", deploymentId: main.id, model: { name: "claude-haiku-5-5", provider: "Anthropic", connection: "Main key", kind: "cloud" } });
    // Two keys of one service and model (one the other's failover) tell apart by their names.
    expect((await traced(spare.id)).model).toEqual({ name: "claude-haiku-5-5", provider: "Anthropic", connection: "Spare key", kind: "cloud" });
    expect((await traced(office.id)).model).toEqual({ name: "local-small", provider: null, connection: "Office GPU", kind: "local" });
    // Read now: a renamed or turned-off connection is named as it is today.
    await admin(keyA, "PATCH", `/model-connections/${office.id}`, { name: "Office GPU (old)", enabled: false }, 200);
    expect((await traced(office.id)).model).toEqual({ name: "local-small", provider: null, connection: "Office GPU (old)", kind: "local" });
  });

  it("leaves out the name of a connection alone with its model that only repeats its service or its model", async () => {
    // The console's own name for a new Claude connection, the service alone, the model alone (any case or punctuation),
    // each the organization's only connection to its model.
    for (const [name, model] of [
      ["Anthropic (Claude)", "claude-sonnet-4-5"],
      ["anthropic", "claude-haiku-4-5"],
      ["Claude 3.5 Haiku", "claude-3-5-haiku"],
    ] as const) {
      const c = await connect(keyA, { name, provider: "anthropic", model, apiKey: KEY });
      expect((await traced(c.id)).model, name).toEqual({ name: model, provider: "Anthropic", connection: null, kind: "cloud" });
    }
    const same = await connect(keyA, { name: "llama3.3", provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", model: "llama3.3" });
    expect((await traced(same.id)).model).toEqual({ name: "llama3.3", provider: null, connection: null, kind: "local" });
    // Nor is the service named where it would only repeat the model's name.
    const echo = await connect(keyA, { name: "Office", provider: "anthropic", model: "anthropic", apiKey: KEY });
    expect((await traced(echo.id)).model).toEqual({ name: "anthropic", provider: null, connection: "Office", kind: "cloud" });
    // One more word, in any script, is something to tell it by.
    for (const [name, model] of [
      ["Anthropic (Claude) 2", "claude-opus-4-1"],
      ["备用密钥", "claude-opus-4-5"],
      ["Резервный ключ", "claude-sonnet-4-6"],
    ] as const) {
      const c = await connect(keyA, { name, provider: "anthropic", model, apiKey: KEY });
      expect((await traced(c.id)).model, name).toEqual({ name: model, provider: "Anthropic", connection: name, kind: "cloud" });
    }
  });

  it("names each of the organization's connections to one model on one service, even by a name that only repeats them", async () => {
    // Alone, «Claude» says nothing more than claude-opus-5-5 on Anthropic.
    const first = await connect(keyA, { name: "Claude", provider: "anthropic", model: "claude-opus-5-5", apiKey: KEY });
    const alone = { name: "claude-opus-5-5", provider: "Anthropic", connection: null, kind: "cloud" };
    expect((await traced(first.id)).model).toEqual(alone);
    // With a second (the model written in other case), each shows its name, whatever words they share.
    const second = await connect(keyA, { name: "Claude Opus", provider: "anthropic", model: "Claude-Opus-5-5", apiKey: KEY });
    expect((await traced(first.id)).model).toEqual({ ...alone, connection: "Claude" });
    expect((await traced(second.id)).model).toEqual({ name: "Claude-Opus-5-5", provider: "Anthropic", connection: "Claude Opus", kind: "cloud" });
    // Also once the second is turned off: answers it gave before still need telling apart.
    await admin(keyA, "PATCH", `/model-connections/${second.id}`, { enabled: false }, 200);
    expect((await traced(first.id)).model).toEqual({ ...alone, connection: "Claude" });
    // The same model elsewhere is not the same; with the second deleted, the first is alone again.
    const elsewhere = await connect(keyA, { name: "Opus", provider: "openai-compatible", baseUrl: "https://llm.example.com/v1", model: "claude-opus-5-5" });
    expect((await traced(elsewhere.id)).model).toEqual({ name: "claude-opus-5-5", provider: null, connection: null, kind: "cloud" });
    await admin(keyA, "DELETE", `/model-connections/${second.id}`, undefined, 204);
    expect((await traced(first.id)).model).toEqual(alone);
  });

  it("falls back to the id, as no longer configured, once the connection is deleted", async () => {
    const gone = await connect(keyA, { name: "Temporary", provider: "openai-compatible", baseUrl: "https://llm.example.com/v1", model: "big" });
    expect((await traced(gone.id)).model).toEqual({ name: "big", provider: null, connection: "Temporary", kind: "cloud" });
    await admin(keyA, "DELETE", `/model-connections/${gone.id}`, undefined, 204);
    expect((await traced(gone.id)).model).toEqual({ name: gone.id, provider: null, connection: null, kind: "other" });
  });

  it("never names another tenant's connection", async () => {
    const theirs = await connect(keyB, { name: "B's secret model", provider: "openai-compatible", baseUrl: "https://llm.example.com/v1", model: "b-private" });
    expect(s.models.deployment(theirs.id)).not.toBeNull();
    expect((await traced(theirs.id)).model).toEqual({ name: theirs.id, provider: null, connection: null, kind: "other" });
  });

  it("names the server's own deployments, and the quotes-only mode by what it is", async () => {
    expect((await traced("server-claude")).model).toEqual({ name: "claude-sonnet-5-5", provider: "Anthropic", connection: null, kind: "cloud" });
    expect((await traced("server-local")).model).toEqual({ name: "local-big", provider: null, connection: null, kind: "local" });
    expect((await traced("quotes")).model).toEqual({ name: "extractive", provider: null, connection: null, kind: "extractive" });
    expect((await traced("removed-from-config")).model).toEqual({ name: "removed-from-config", provider: null, connection: null, kind: "other" });
  });

  it("has no model where none answered", async () => {
    expect(await traced(null)).toMatchObject({ deploymentId: null, model: null });
  });

  it("knows the quotes-only mode also where the server's configuration has no deployment for it", async () => {
    // As when quotes stand in for an alias without a model of its own: its runs record `extractive`.
    const bare = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    const names = await modelsInWords(sql, tenantA, ["extractive", "server-claude"], { models: bare, allowPrivate: true });
    expect(names.get("extractive")).toEqual({ name: "extractive", provider: null, connection: null, kind: "extractive" });
    expect(names.get("server-claude")).toEqual({ name: "server-claude", provider: null, connection: null, kind: "other" });
    expect(await modelsInWords(sql, tenantA, [], { models: bare, allowPrivate: true })).toEqual(new Map());
  });
});
