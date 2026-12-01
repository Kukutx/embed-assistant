/**
 * AI models connected in the console (per tenant), end to end against Postgres
 * (TEST_DATABASE_URL), with a local OpenAI-compatible server standing in for Ollama or vLLM.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ConnectionSync, testConnection } from "../src/models/connections.js";
import { ModelRegistry } from "../src/models/registry.js";
import { auxAlias } from "../src/runs/assist.js";
import { draftReply } from "../src/runs/draft.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const KEY = "sk-local-test-0123456789abcd";

class Fixed implements ChatModel {
  readonly provider = "test";
  constructor(
    readonly id: string,
    readonly model = id,
  ) {}
  available() {
    return true;
  }
  async *stream(_req: ChatRequest): AsyncIterable<ChatChunk> {
    yield { type: "text", text: this.id };
  }
}

describe("model registry per tenant", () => {
  const file = () => ({
    deployments: [{ id: "extractive", provider: "builtin-extractive" as const }],
    aliases: { standard: ["extractive"], fast: ["extractive"] },
  });

  it("puts a tenant's connections first for their aliases and keeps the server's as failover", () => {
    const r = new ModelRegistry(file());
    r.setTenantDeployments("ten_a", [{ model: new Fixed("mdl_1"), aliases: ["standard", "custom"] }]);
    const a = r.forTenant("ten_a");
    const b = r.forTenant("ten_b");
    expect(a.describe().find((x) => x.alias === "standard")!.deployments.map((d) => [d.id, d.connected ?? false])).toEqual([
      ["mdl_1", true],
      ["extractive", false],
    ]);
    expect(a.hasAlias("custom")).toBe(true);
    expect(b.hasAlias("custom")).toBe(false);
    expect(r.hasAlias("custom")).toBe(false);
    expect(a.firstAvailable("standard")!.id).toBe("mdl_1");
    expect(b.firstAvailable("standard")!.id).toBe("extractive");
    // A view of a view is the same tenant's view.
    expect(a.forTenant("ten_b").firstAvailable("standard")!.id).toBe("extractive");
    // `fast` has no language model for this tenant, so auxiliary calls use the assistant's alias.
    expect(auxAlias(a, "standard")).toBe("standard");
    r.setTenantDeployments("ten_a", []);
    expect(a.firstAvailable("standard")!.id).toBe("extractive");
    expect(a.hasAlias("custom")).toBe(false);
  });

  it("refuses an id the server's configuration already uses", () => {
    const r = new ModelRegistry(file());
    expect(() => r.setTenantDeployments("ten_a", [{ model: new Fixed("extractive"), aliases: ["standard"] }])).toThrow(/taken/);
  });

  it("treats alias names like constructor as plain names", () => {
    const r = new ModelRegistry(file());
    r.setTenantDeployments("ten_a", [{ model: new Fixed("mdl_1"), aliases: ["constructor"] }]);
    const a = r.forTenant("ten_a");
    expect(a.hasAlias("constructor")).toBe(true);
    expect(a.firstAvailable("constructor")!.id).toBe("mdl_1");
    expect(r.hasAlias("constructor")).toBe(false);
    expect(r.forTenant("ten_b").firstAvailable("tostring")!.id).toBe("extractive");
    expect(r.forTenant("ten_b").hasAlias("hasOwnProperty")).toBe(false);
  });

  it("drafts inbox replies only with a language model", async () => {
    const r = new ModelRegistry(file());
    const draft = draftReply({ sql: null as never, models: r, log: createLogger("silent") }, {
      conversation: { id: "conv_1", tenant_id: "ten_a", subject_kind: "anonymous" } as never,
      assistant: { model_alias: "standard" } as never,
    });
    await expect(draft).rejects.toThrow(/needs a language model/);
  });

  it("explains a blocked private address", async () => {
    const r = await testConnection({ id: "t", provider: "openai-compatible", baseUrl: "http://127.0.0.1:59999/v1", model: "m", apiKey: null }, false);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/OUTBOUND_ALLOW_PRIVATE_NETWORKS/);
    const byName = await testConnection({ id: "t", provider: "openai-compatible", baseUrl: "http://localhost:59999/v1", model: "m", apiKey: null }, false);
    expect(byName.error).toMatch(/OUTBOUND_ALLOW_PRIVATE_NETWORKS/);
  });
});

describe.skipIf(!DB)("model connections (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let local: Server;
  let baseUrl: string;
  const seen: { path: string; auth: string | undefined; model?: string }[] = [];
  let keyA: string;
  let keyB: string;
  let connectionId: string;

  const admin = async (key: string, method: string, path: string, body?: unknown, status?: number) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const standard = async (key: string) => ((await admin(key, "GET", "/models", undefined, 200)) as { alias: string; deployments: { id: string; connected?: boolean }[] }[]).find((m) => m.alias === "standard")!.deployments.map((d) => d.id);

  beforeAll(async () => {
    local = createServer((rq, rs) => {
      let raw = "";
      rq.on("data", (c) => (raw += c));
      rq.on("end", () => {
        const body = raw ? (JSON.parse(raw) as { model?: string }) : {};
        seen.push({ path: rq.url ?? "", auth: rq.headers.authorization, model: body.model });
        if (rq.method === "GET" && rq.url === "/v1/models") {
          rs.writeHead(200, { "content-type": "application/json" });
          return rs.end(JSON.stringify({ object: "list", data: [{ id: "local-big" }, { id: "local-small" }] }));
        }
        if (rq.method === "POST" && rq.url === "/v1/chat/completions") {
          rs.writeHead(200, { "content-type": "text/event-stream" });
          rs.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello from the local model. Refunds take 14 days [1]." } }] })}\n\n`);
          rs.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 9 } })}\n\n`);
          return rs.end("data: [DONE]\n\n");
        }
        rs.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(local.address() as AddressInfo).port}/v1`;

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
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    for (const [name, set] of [["A", (k: string) => (keyA = k)], ["B", (k: string) => (keyB = k)]] as const) {
      const tenantId = await createTenant(sql, name);
      const k = generateAdminKey();
      await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
      set(k.key);
    }
  });

  afterAll(async () => {
    local?.closeAllConnections?.();
    local?.close();
    if (!sql) return;
    s.connections.stop();
    await s.executor.shutdown(5000);
    await sql.end({ timeout: 5 });
  });

  it("lists a server's models and tries the details before saving", async () => {
    const list = await admin(keyA, "POST", "/model-connections/models", { provider: "openai-compatible", baseUrl, apiKey: KEY }, 200);
    expect(list.models).toEqual(["local-big", "local-small"]);
    const t = await admin(keyA, "POST", "/model-connections/test", { provider: "openai-compatible", baseUrl, model: "local-big", apiKey: KEY }, 200);
    expect(t).toMatchObject({ ok: true, error: null });
    expect(t.reply).toContain("Hello from the local model");
    expect(seen.at(-1)).toMatchObject({ path: "/v1/chat/completions", auth: `Bearer ${KEY}`, model: "local-big" });
    const bad = await admin(keyA, "POST", "/model-connections/test", { provider: "openai-compatible", baseUrl: baseUrl.replace("/v1", "/nope"), model: "x" }, 200);
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/404/);
  });

  it("checks the details it needs", async () => {
    await admin(keyA, "POST", "/model-connections", { name: "Claude", provider: "anthropic", model: "claude-haiku-5-5" }, 400);
    await admin(keyA, "POST", "/model-connections", { name: "Local", provider: "openai-compatible", model: "local-big" }, 400);
    await admin(keyA, "POST", "/model-connections", { name: "Local", provider: "openai-compatible", baseUrl, model: "local-big", aliases: ["Bad Alias"] }, 400);
  });

  it("connects a model for one tenant only, with the key stored encrypted and never returned", async () => {
    const created = await admin(keyA, "POST", "/model-connections", { name: "Office GPU", provider: "openai-compatible", baseUrl, model: "local-big", apiKey: KEY, contextTokens: 32768 }, 201);
    connectionId = created.id;
    expect(created).toMatchObject({ name: "Office GPU", aliases: ["standard"], hasApiKey: true, apiKeyHint: "abcd", contextTokens: 32768, enabled: true });
    expect(JSON.stringify(created)).not.toContain(KEY);
    await admin(keyA, "POST", "/model-connections", { name: "Office GPU", provider: "openai-compatible", baseUrl, model: "local-small" }, 409);
    const [row] = await sql<{ api_key_enc: string }[]>`SELECT api_key_enc FROM model_connections WHERE id = ${connectionId}`;
    expect(row!.api_key_enc).not.toContain(KEY);
    const audit = await sql<{ changes: unknown }[]>`SELECT changes FROM audit_log WHERE action LIKE 'model-connections%'`;
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(KEY);

    expect(await standard(keyA)).toEqual([connectionId, "extractive"]);
    expect(await standard(keyB)).toEqual(["extractive"]);
    expect(await admin(keyB, "GET", "/model-connections", undefined, 200)).toEqual([]);
    await admin(keyB, "PATCH", `/model-connections/${connectionId}`, { enabled: false }, 404);
  });

  it("answers with the tenant's model, and the other tenant keeps the server's", async () => {
    const ask = async (key: string) => {
      const a = await admin(key, "POST", "/assistants", { name: "Help" }, 201);
      return admin(key, "POST", "/assistants/preview", { assistantId: a.id, question: "How long do refunds take?" }, 200);
    };
    const before = seen.length;
    const a = await ask(keyA);
    expect(a.answer).toContain("Hello from the local model");
    expect(seen.slice(before).some((x) => x.path === "/v1/chat/completions" && x.auth === `Bearer ${KEY}`)).toBe(true);
    const n = seen.length;
    const b = await ask(keyB);
    expect(b.answer).not.toContain("Hello from the local model");
    expect(seen.length).toBe(n);
  });

  it("keeps the key on an update that leaves it out, and stops using a disabled model", async () => {
    const off = await admin(keyA, "PATCH", `/model-connections/${connectionId}`, { enabled: false, model: "local-small" }, 200);
    expect(off).toMatchObject({ enabled: false, hasApiKey: true, model: "local-small" });
    expect(await standard(keyA)).toEqual(["extractive"]);
    await admin(keyA, "PATCH", `/model-connections/${connectionId}`, { enabled: true, aliases: ["standard", "fast"] }, 200);
    // Another replica picks the change up on its next sync.
    const other = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    await new ConnectionSync({ sql, key: s.secretsKey, allowPrivate: true }, other, createLogger("silent")).refresh();
    const tenantA = (await sql<{ tenant_id: string }[]>`SELECT tenant_id FROM model_connections WHERE id = ${connectionId}`)[0]!.tenant_id;
    expect(other.forTenant(tenantA).firstAvailable("fast")!.model).toBe("local-small");
    const t = await admin(keyA, "POST", "/model-connections/test", { provider: "openai-compatible", baseUrl, model: "local-small", connectionId }, 200);
    expect(t.ok).toBe(true);
    expect(seen.at(-1)!.auth).toBe(`Bearer ${KEY}`);
    const cleared = await admin(keyA, "PATCH", `/model-connections/${connectionId}`, { apiKey: null }, 200);
    expect(cleared).toMatchObject({ hasApiKey: false, apiKeyHint: null });
  });

  it("disconnects", async () => {
    await admin(keyA, "DELETE", `/model-connections/${connectionId}`, undefined, 204);
    await admin(keyA, "DELETE", `/model-connections/${connectionId}`, undefined, 404);
    expect(await standard(keyA)).toEqual(["extractive"]);
  });
});
