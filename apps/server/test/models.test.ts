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
import { ConnectionSync, connectionLocation, testConnection } from "../src/models/connections.js";
import { ModelRegistry } from "../src/models/registry.js";
import { auxAlias } from "../src/runs/assist.js";
import { draftReply } from "../src/runs/draft.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";
import { ON_NETWORK, OUTSIDE } from "./fixtures/locations.js";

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
    // Refused before anything changes: the tenant keeps what it had, and the rest of the list is not taken for the server's.
    r.setTenantDeployments("ten_a", [{ model: new Fixed("mdl_1"), aliases: ["standard"] }]);
    expect(() =>
      r.setTenantDeployments("ten_a", [
        { model: new Fixed("mdl_2"), aliases: ["standard"] },
        { model: new Fixed("extractive"), aliases: ["standard"] },
      ]),
    ).toThrow(/taken/);
    expect(r.deployment("mdl_2")).toBeNull();
    expect(r.forTenant("ten_b").serverDeployment("mdl_2")).toBeNull();
    expect(r.deployment("mdl_1")).not.toBeNull();
    expect(r.forTenant("ten_a").firstAvailable("standard")!.id).toBe("mdl_1");
    expect(r.forTenant("ten_b").serverDeployment("mdl_1")).toBeNull();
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
    expect(r.error).toMatch(/OUTBOUND_ALLOW_PRIVATE_NETWORKS=true/);
    expect(r.error).not.toMatch(/INGEST/);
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
    try {
      s?.connections.stop();
      await s?.executor.shutdown(5000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("lists a server's models and tries the details before saving", async () => {
    const list = await admin(keyA, "POST", "/model-connections/models", { provider: "openai-compatible", baseUrl, apiKey: KEY }, 200);
    expect(list.models).toEqual(["local-big", "local-small"]);
    const t = await admin(keyA, "POST", "/model-connections/test", { provider: "openai-compatible", baseUrl, model: "local-big", apiKey: KEY }, 200);
    expect(t).toMatchObject({ ok: true, error: null, code: null, status: null });
    expect(t.reply).toContain("Hello from the local model");
    expect(seen.at(-1)).toMatchObject({ path: "/v1/chat/completions", auth: `Bearer ${KEY}`, model: "local-big" });
    const bad = await admin(keyA, "POST", "/model-connections/test", { provider: "openai-compatible", baseUrl: baseUrl.replace("/v1", "/nope"), model: "x" }, 200);
    // A stable code and the status for clients; a short message for people.
    expect(bad).toMatchObject({ ok: false, code: "model_not_found", status: 404 });
    expect(bad.error).toMatch(/does not offer this model/);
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

  it("saves which model answers first, per tenant and alias", async () => {
    s.models.register(new Fixed("server-big"), ["standard"]);
    s.models.register(new Fixed("server-solo"), ["solo"]);
    const conn = (await admin(keyA, "POST", "/model-connections", { name: "Second", provider: "openai-compatible", baseUrl, model: "local-big" }, 201)).id as string;
    expect(await standard(keyA)).toEqual([conn, "server-big", "extractive"]);
    expect(await admin(keyA, "GET", "/model-orders", undefined, 200)).toEqual([]);

    await admin(keyA, "PUT", "/model-orders/standard", { order: ["server-big"] }, 200);
    expect(await standard(keyA)).toEqual(["server-big", conn, "extractive"]);
    expect(await standard(keyB)).toEqual(["server-big", "extractive"]);

    // Unknown ids are kept but ignored; the quotes-only mode and connections cannot be left out.
    const saved = await admin(keyA, "PUT", "/model-orders/standard", { order: ["extractive", "gone", conn], unused: ["server-big", "extractive", conn] }, 200);
    expect(saved).toMatchObject({ alias: "standard", order: ["extractive", "gone", conn], unused: ["server-big", "extractive", conn] });
    const info = ((await admin(keyA, "GET", "/models", undefined, 200)) as { alias: string; deployments: { id: string }[] }[]).find((m) => m.alias === "standard")!;
    expect(info.deployments.map((d) => d.id)).toEqual([conn, "extractive"]);
    expect(info).toMatchObject({ ordered: true, unused: [{ id: "server-big" }] });
    expect(info.deployments[0]).toMatchObject({ connected: true, location: "network" });
    expect(await admin(keyA, "GET", "/model-orders", undefined, 200)).toMatchObject([{ alias: "standard", order: ["extractive", "gone", conn] }]);
    expect(await admin(keyB, "GET", "/model-orders", undefined, 200)).toEqual([]);

    // Another replica loads it with the connections.
    const other = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    other.register(new Fixed("server-big"), ["standard"]);
    await new ConnectionSync({ sql, key: s.secretsKey, allowPrivate: true }, other, createLogger("silent")).refresh();
    const tenantA = (await sql<{ tenant_id: string }[]>`SELECT tenant_id FROM model_connections WHERE id = ${conn}`)[0]!.tenant_id;
    expect(other.forTenant(tenantA).firstAvailable("standard")!.id).toBe(conn);
    expect(other.forTenant(tenantA).describe().find((m) => m.alias === "standard")!.deployments.map((d) => d.id)).toEqual([conn, "extractive"]);

    // An alias left with no model, an unknown alias, a name that cannot be an alias.
    const empty = await admin(keyA, "PUT", "/model-orders/solo", { order: [], unused: ["server-solo"] }, 400);
    expect(empty.error.details[0]).toMatchObject({ path: "unused", reason: "no_model_left" });
    await admin(keyA, "PUT", "/model-orders/nobody", { order: [] }, 404);
    await admin(keyA, "PUT", "/model-orders/Not%20an%20alias", { order: [] }, 404);
    await admin(keyA, "PUT", "/model-orders/standard", { order: "server-big" }, 400);

    const audit = await sql<{ action: string; target_id: string | null }[]>`SELECT action, target_id FROM audit_log WHERE action LIKE 'model-orders%' ORDER BY id`;
    expect(audit.map((a) => [a.action, a.target_id])).toEqual([["model-orders.upsert", "standard"], ["model-orders.upsert", "standard"]]);

    // Back to the usual order, here and on the other replica.
    await admin(keyA, "DELETE", "/model-orders/standard", undefined, 204);
    await admin(keyA, "DELETE", "/model-orders/standard", undefined, 404);
    expect(await standard(keyA)).toEqual([conn, "server-big", "extractive"]);
    await new ConnectionSync({ sql, key: s.secretsKey, allowPrivate: true }, other, createLogger("silent")).refresh();
    expect(other.forTenant(tenantA).describe().find((m) => m.alias === "standard")!.deployments.map((d) => d.id)).toEqual([conn, "server-big", "extractive"]);
  });

  it("lets a model outside the network serve private only when trusted, and drops older ones", async () => {
    type Alias = { alias: string; deployments: { id: string }[]; dropped?: { id: string }[]; problems?: unknown[] };
    const priv = async () => ((await admin(keyB, "GET", "/models", undefined, 200)) as Alias[]).find((m) => m.alias === "private")!;
    const outside = { name: "Cloud", provider: "openai-compatible", baseUrl: "https://llm.example.com/v1", model: "big", aliases: ["standard", "private"] };
    const refused = await admin(keyB, "POST", "/model-connections", outside, 400);
    expect(refused.error.details[0]).toMatchObject({ path: "aliases", reason: "private_external" });
    await admin(keyB, "POST", "/model-connections", { ...outside, provider: "anthropic", baseUrl: null, apiKey: KEY }, 400);
    // Claude through a relay on this network still sends the data outside.
    const relay = await admin(keyB, "POST", "/model-connections", { ...outside, provider: "anthropic", baseUrl: "http://127.0.0.1:4000", apiKey: KEY }, 400);
    expect(relay.error.details[0]).toMatchObject({ reason: "private_external" });

    const trusted = await admin(keyB, "POST", "/model-connections", { ...outside, trustedPrivate: true }, 201);
    expect(trusted).toMatchObject({ trustedPrivate: true, location: "external" });
    const audit = await sql<{ changes: { trustedPrivate?: boolean } | null }[]>`SELECT changes FROM audit_log WHERE action = 'model-connections.create'`;
    expect(audit.some((a) => a.changes?.trustedPrivate === true)).toBe(true);
    expect((await priv()).deployments[0]).toMatchObject({ id: trusted.id, location: "external", trustedPrivate: true });

    // Taking the trust away while it serves private is refused; leaving private at the same time works.
    const again = await admin(keyB, "PATCH", `/model-connections/${trusted.id}`, { trustedPrivate: false }, 400);
    expect(again.error.details[0]).toMatchObject({ reason: "private_external" });
    await admin(keyB, "PATCH", `/model-connections/${trusted.id}`, { trustedPrivate: false, aliases: ["standard"] }, 200);
    // A server on this network needs no trust.
    const office = await admin(keyB, "POST", "/model-connections", { name: "Office", provider: "openai-compatible", baseUrl, model: "local-big", aliases: ["private"] }, 201);
    expect(office).toMatchObject({ trustedPrivate: false, location: "network" });

    // One saved before this check: not used for private, and shown as a problem.
    await sql`UPDATE model_connections SET aliases = ${["standard", "private"]} WHERE id = ${trusted.id}`;
    await s.connections.refresh();
    const info = await priv();
    expect(info.deployments.map((d) => d.id)).toEqual([office.id]);
    expect(info).toMatchObject({ dropped: [{ id: trusted.id }], problems: [{ code: "private_model_dropped", deployment: trusted.id }] });
    await admin(keyB, "POST", "/assistants", { name: "In-house", modelAlias: "private" }, 201);
    const cap = await admin(keyB, "GET", "/capacity?days=7", undefined, 200);
    // A console connection: the admin can fix it here. Named as in AI models, not by its id.
    expect(cap.alerts).toContainEqual(
      expect.objectContaining({ code: "private_model_dropped", params: { alias: "private", deployment: trusted.name, source: "console" }, target: { type: "deployment", id: trusted.id, name: trusted.name } }),
    );
    // It can still be renamed or turned off; touching what it serves needs the fix.
    await admin(keyB, "PATCH", `/model-connections/${trusted.id}`, { name: "Cloud (old)" }, 200);
    await admin(keyB, "PATCH", `/model-connections/${trusted.id}`, { aliases: ["standard", "private"] }, 400);
    await admin(keyB, "PATCH", `/model-connections/${trusted.id}`, { enabled: false }, 200);
  });

  it("tells the console where a connection would send the data, by the server's own rule", async () => {
    const at = async (provider: string, baseUrl?: string) =>
      (await admin(keyA, "GET", `/model-connections/location?${new URLSearchParams({ provider, ...(baseUrl ? { baseUrl } : {}) })}`, undefined, 200)).location;
    for (const u of ON_NETWORK) expect(await at("openai-compatible", u), u).toBe("network");
    for (const u of OUTSIDE) expect(await at("openai-compatible", u), u).toBe("external");
    for (const u of [...ON_NETWORK, ...OUTSIDE]) expect(await at("openai-compatible", u), u).toBe(connectionLocation({ provider: "openai-compatible", baseUrl: u }, true));
    // Claude is outside whatever its address.
    expect([await at("anthropic"), await at("anthropic", "http://localhost:4000")]).toEqual(["external", "external"]);
  });

  it("refuses a wildcard on a public suffix, and raises one saved before", async () => {
    const a = await admin(keyB, "POST", "/assistants", { name: "Site" }, 201);
    const bad = await admin(keyB, "POST", "/widgets", { assistantId: a.id, name: "Shop", allowedOrigins: ["https://www.example.com", "https://*.co.uk"] }, 400);
    expect(bad.error.details).toEqual([expect.objectContaining({ path: "allowedOrigins.1", reason: "origin_public_suffix" })]);
    const w = await admin(keyB, "POST", "/widgets", { assistantId: a.id, name: "Shop", allowedOrigins: ["https://*.example.co.uk"] }, 201);
    await admin(keyB, "PATCH", `/widgets/${w.widget.id}`, { allowedOrigins: ["https://*.github.io"] }, 400);
    await sql`UPDATE widgets SET allowed_origins = ${["https://*.github.io"]} WHERE id = ${w.widget.id}`;
    const cap = await admin(keyB, "GET", "/capacity?days=7", undefined, 200);
    expect(cap.alerts).toContainEqual(expect.objectContaining({ code: "origin_public_suffix", params: { widget: "Shop", entry: "https://*.github.io" } }));
  });
});
