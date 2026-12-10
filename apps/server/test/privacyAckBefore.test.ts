/**
 * Privacy acknowledgement (1.0.46): an uploaded file waits for it like a question, and where the widget says so
 * (`theme.privacyAck.alsoBefore`) a new conversation and a search wait for it too. Nothing of a refused request is
 * stored. Set TEST_DATABASE_URL (the schema is dropped and recreated). Skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
const NOTICE = "https://www.example.org/privacy";
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));

/** A model that sees images and always answers the same. */
class Seeing implements ChatModel {
  readonly provider = "test";
  readonly model = "seeing";
  readonly id = "seeing";
  readonly vision = true;
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    yield { type: "text", text: "Seen." };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("privacy acknowledgement before uploads, new conversations and searches (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let widgetId = "";
  let theme: Record<string, unknown> = {};
  let visitors = 0;
  /** Each visitor comes from an address of their own (behind the trusted proxy), so one upload an hour per address is theirs. */
  let address = "198.51.100.1";

  const req = (method: string, path: string, o: { token?: string; body?: unknown; raw?: Uint8Array; admin?: boolean } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: SITE,
        "x-forwarded-for": address,
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.admin ? { authorization: `Bearer ${key}` } : {}),
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(o.raw ? { "content-type": "image/png" } : {}),
      },
      body: o.raw ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined),
    });
  const json = async (r: Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const setAck = (privacyAck: unknown) => json(req("PATCH", `/v1/admin/widgets/${widgetId}`, { admin: true, body: { theme: { ...theme, privacyUrl: NOTICE, privacyAck } } }), 200);
  const version = async () => (await json(req("GET", `/v1/widgets/${widgetId}/config`), 200)).privacyAck.version as string;
  /** A new visitor each time, so the limits per visitor never interfere. */
  const session = async () => {
    const anonymousId = `anon-before-${String(++visitors).padStart(4, "0")}-abcdefghijkl`;
    address = `198.51.100.${visitors + 1}`;
    return (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId, locale: "en-GB" } }), 201)).token as string;
  };
  const create = (token: string, body: object = {}) => req("POST", "/v1/conversations", { token, body });
  const upload = (token: string, conv: string) => req("POST", `/v1/conversations/${conv}/attachments?name=shot.png`, { token, raw: PNG });
  const acknowledge = (token: string, conv: string, v: string) => json(req("POST", `/v1/conversations/${conv}/privacy-ack`, { token, body: { version: v } }), 200);
  const count = async (table: "attachments" | "conversations" | "searches") => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${sql(table)}`)[0]!.n;
  /** The searches recorded, once `n` are (a search is recorded after its answer is sent), or after a few seconds. */
  const searchesSoon = async (n: number) => {
    for (let i = 0; i < 100 && (await count("searches")) < n; i++) await new Promise((ok) => setTimeout(ok, 30));
    return count("searches");
  };
  const search = (token: string, body: object) => req("POST", "/v1/search", { token, body: { query: "backups", ...body } });
  const helpSearch = (token: string, ack?: string) =>
    req("GET", `/v1/help/articles?q=backups${ack ? `&privacyAckVersion=${encodeURIComponent(ack)}` : ""}`, { token });

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    // One upload an hour per address: a refused upload must not use it (the acknowledgement is checked before the limits).
    const cfg = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false",
      TRUST_PROXY: "true", UPLOADS_PER_HOUR_IP: "1",
    });
    const models = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    models.register(new Seeing(), ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Org");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
    const source = await createSource(sql, tenantId, { name: "Guides", type: "manual", url: null, access: ["public"], maxPages: 10 });
    await upsertDocument({ sql, log: s.log, embeddings: null, allowPrivate: false }, source, { externalId: "backup", title: "Backups", url: null, content: "Backups run every night and are kept for 30 days." });
    const a = await json(req("POST", "/v1/admin/assistants", { admin: true, body: { name: "Assistant", sourceIds: [source.id], followUps: false, queryRewrite: false } }), 201);
    const w = await json(
      req("POST", "/v1/admin/widgets", { admin: true, body: { assistantId: a.id, name: "Site", allowedOrigins: [SITE], defaultLocale: "en", features: { attachments: true, helpCenter: true } } }),
      201,
    );
    widgetId = w.widget.id;
    theme = w.widget.theme;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("refuses an upload until the conversation holds the acknowledgement, and stores nothing of it nor counts it", async () => {
    await setAck({ enabled: true });
    const v = await version();
    const token = await session();
    const conv = (await json(create(token), 201)).id as string;
    const before = await count("attachments");
    const refused = await json(upload(token, conv), 428);
    expect(refused.error.code).toBe("privacy_ack_required");
    expect(refused.error.details).toMatchObject({ version: v, url: NOTICE, text: "I have read the privacy notice" });
    expect(await count("attachments")).toBe(before);
    await acknowledge(token, conv, v);
    expect((await json(upload(token, conv), 201)).mediaType).toBe("image/png");
    expect(await count("attachments")).toBe(before + 1);
  });

  it("with the acknowledgement off, an upload is stored as before", async () => {
    await setAck({ enabled: false });
    const token = await session();
    const conv = (await json(create(token), 201)).id as string;
    await json(upload(token, conv), 201);
  });

  it("by default a conversation starts and a search runs without it, as before; a version sent is recorded on the conversation", async () => {
    await setAck({ enabled: true });
    const v = await version();
    const token = await session();
    expect((await json(create(token), 201)).privacyAcknowledgedAt).toBeNull();
    // Another version than the current one is not recorded, and not refused.
    expect((await json(create(token, { privacyAckVersion: "stale-version" }), 201)).privacyAcknowledgedAt).toBeNull();
    // The current one is recorded with the server's time: the first file or question needs no POST /privacy-ack.
    const at = Date.now();
    const conv = await json(create(token, { privacyAckVersion: v }), 201);
    expect(Date.parse(conv.privacyAcknowledgedAt)).toBeGreaterThan(at - 60_000);
    const [row] = await sql<{ privacy_ack_version: string }[]>`SELECT privacy_ack_version FROM conversations WHERE id = ${conv.id}`;
    expect(row!.privacy_ack_version).toBe(v);
    await json(upload(token, conv.id), 201);

    const searches = await count("searches");
    expect((await json(search(token, {}), 200)).results.length).toBeGreaterThan(0);
    expect((await json(helpSearch(token), 200)).items.length).toBeGreaterThan(0);
    expect(await searchesSoon(searches + 2)).toBe(searches + 2);
  });

  it("where the widget asks for it before a conversation starts, one without the current version is refused and not stored", async () => {
    const saved = await setAck({ enabled: true, alsoBefore: ["conversation"] });
    expect(saved.theme.privacyAck.alsoBefore).toEqual(["conversation"]);
    const v = await version();
    const token = await session();
    const conversations = await count("conversations");
    const refused = await json(create(token, { title: "My tax code is…" }), 428);
    expect(refused.error).toMatchObject({ code: "privacy_ack_required", details: { version: v, url: NOTICE } });
    expect((await json(create(token, { privacyAckVersion: "stale-version" }), 428)).error.details.version).toBe(v);
    expect(await count("conversations")).toBe(conversations);
    const conv = await json(create(token, { privacyAckVersion: v }), 201);
    expect(conv.privacyAcknowledgedAt).not.toBeNull();
    // It already holds it: the file goes through.
    await json(upload(token, conv.id), 201);
    // Searches stay as they were.
    const searches = await count("searches");
    await json(search(token, {}), 200);
    expect(await searchesSoon(searches + 1)).toBe(searches + 1);
  });

  it("where the widget asks for it before a search, both searches without the current version are refused and not stored", async () => {
    await setAck({ enabled: true, alsoBefore: ["search"] });
    const v = await version();
    const token = await session();
    const searches = await count("searches");
    expect((await json(search(token, {}), 428)).error).toMatchObject({ code: "privacy_ack_required", details: { version: v } });
    await json(search(token, { privacyAckVersion: "stale-version" }), 428);
    await json(helpSearch(token), 428);
    await json(helpSearch(token, "stale-version"), 428);
    expect(await count("searches")).toBe(searches);
    // Browsing the articles stores nothing the visitor wrote: it needs none.
    expect((await json(req("GET", "/v1/help/articles", { token }), 200)).items.length).toBeGreaterThan(0);
    expect((await json(search(token, { privacyAckVersion: v }), 200)).results.length).toBeGreaterThan(0);
    expect((await json(helpSearch(token, v), 200)).items.length).toBeGreaterThan(0);
    // Only these two: none of the refused ones was recorded.
    expect(await searchesSoon(searches + 2)).toBe(searches + 2);
    // A conversation still starts without it.
    await json(create(token), 201);
  });

  it("asks for nothing more while the acknowledgement is off, whatever it lists", async () => {
    await setAck({ enabled: false, alsoBefore: ["conversation", "search"] });
    const token = await session();
    await json(create(token), 201);
    await json(search(token, {}), 200);
    await json(helpSearch(token), 200);
  });

  it("takes each of them at most once, and nothing else", async () => {
    const bad = (alsoBefore: unknown) => req("PATCH", `/v1/admin/widgets/${widgetId}`, { admin: true, body: { theme: { ...theme, privacyUrl: NOTICE, privacyAck: { enabled: true, alsoBefore } } } });
    expect((await bad(["search", "search"])).status).toBe(400);
    expect((await bad(["uploads"])).status).toBe(400);
    expect((await bad("search")).status).toBe(400);
    // Changing it keeps the version: visitors are not asked again.
    await setAck({ enabled: true });
    const v = await version();
    await setAck({ enabled: true, alsoBefore: ["search", "conversation"] });
    expect(await version()).toBe(v);
  });
});
