/**
 * Acknowledgement of the privacy notice before the first question (1.0.43): the public config, the
 * refusal a text-only client reads, the acknowledgement recorded on the conversation, asking again.
 * Set TEST_DATABASE_URL (the schema is dropped and recreated). Skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ackParts, PRIVACY_ACK_TEXTS, WidgetInput } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ackGiven, ackText, privacyAckOf } from "../src/lib/privacyAck.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
const NOTICE = "https://www.example.org/privacy";

describe("privacy acknowledgement texts", () => {
  it("splits links: [words] to the notice, [words](url) to another page, no brackets = all of it", () => {
    expect(ackParts("I have read the [privacy notice] and the [terms](https://x.example/t).")).toEqual([
      { text: "I have read the ", link: false, url: null },
      { text: "privacy notice", link: true, url: null },
      { text: " and the ", link: false, url: null },
      { text: "terms", link: true, url: "https://x.example/t" },
      { text: ".", link: false, url: null },
    ]);
    expect(ackParts("Read the notice")).toEqual([{ text: "Read the notice", link: true, url: null }]);
  });

  it("picks the widget's text in the visitor's language, then the built-in one, then the default language's", () => {
    const ack = { texts: { it: "Ho letto l'[informativa]. Se ho meno di 14 anni, uso l'assistente con un genitore.", pt: "Li o [aviso]" } };
    expect(ackText(ack, "it-IT", "it")).toBe(ack.texts.it);
    // By the locale's language, as every text per language: pt-BR and pt-PT read pt.
    expect(ackText(ack, "pt-br", "it")).toBe("Li o [aviso]");
    expect(ackText(ack, "pt_PT", "it")).toBe("Li o [aviso]");
    expect(ackText(ack, " PT ", "it")).toBe("Li o [aviso]");
    expect(ackText(ack, "zh-CN", "it")).toBe(PRIVACY_ACK_TEXTS.zh);
    // Own keys only.
    expect(ackText(ack, "constructor", "it")).toBe(ack.texts.it);
    // A language without a built-in text: the widget's own text in its default language.
    expect(ackText(ack, "sl", "it")).toBe(ack.texts.it);
    expect(ackText({ texts: {} }, "sl", null)).toBe(PRIVACY_ACK_TEXTS.en);
  });

  it("refuses an acknowledgement without a notice address, and links that are not web pages", () => {
    const base = { assistantId: "ast_1", name: "W" };
    expect(WidgetInput.safeParse({ ...base, theme: { privacyAck: { enabled: true } } }).success).toBe(false);
    expect(WidgetInput.safeParse({ ...base, theme: { privacyUrl: NOTICE, privacyAck: { enabled: true } } }).success).toBe(true);
    expect(WidgetInput.safeParse({ ...base, theme: { privacyAck: { enabled: false, texts: { en: "x" } } } }).success).toBe(true);
    expect(WidgetInput.safeParse({ ...base, theme: { privacyUrl: NOTICE, privacyAck: { enabled: true, texts: { en: "[x](javascript:alert(1))" } } } }).success).toBe(false);
    expect(WidgetInput.safeParse({ ...base, theme: { privacyUrl: NOTICE, privacyAck: { enabled: true, texts: { EN: "x" } } } }).success).toBe(false);
  });

  it("changes the version with the address or any text, and asks again after the days set", () => {
    const theme = (over: object) => ({ theme: { privacyUrl: NOTICE, privacyAck: { enabled: true, texts: {}, reaskDays: null, ...over } } }) as never;
    const v = privacyAckOf(theme({}))!.version;
    expect(privacyAckOf(theme({}))!.version).toBe(v);
    expect(privacyAckOf(theme({ texts: { en: "Read [it]" } }))!.version).not.toBe(v);
    expect(privacyAckOf({ theme: { privacyUrl: `${NOTICE}-2`, privacyAck: { enabled: true, texts: {}, reaskDays: null } } } as never)!.version).not.toBe(v);
    expect(privacyAckOf(theme({ enabled: false }))).toBeNull();
    expect(privacyAckOf({ theme: { privacyUrl: null, privacyAck: { enabled: true } } } as never)).toBeNull();
    const ack = privacyAckOf(theme({ reaskDays: 2 }))!;
    const day = 86_400_000;
    expect(ackGiven({ privacy_ack_version: ack.version, privacy_ack_at: new Date(Date.now() - day) }, ack)).toBe(true);
    expect(ackGiven({ privacy_ack_version: ack.version, privacy_ack_at: new Date(Date.now() - 3 * day) }, ack)).toBe(false);
    expect(ackGiven({ privacy_ack_version: "old", privacy_ack_at: new Date() }, ack)).toBe(false);
    expect(ackGiven({ privacy_ack_version: ack.version, privacy_ack_at: null }, ack)).toBe(false);
  });
});

describe.skipIf(!DB)("privacy acknowledgement over the public API (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let widgetId = "";
  let theme: Record<string, unknown> = {};

  const req = (method: string, path: string, o: { token?: string; body?: unknown; admin?: boolean } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: SITE,
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.admin ? { authorization: `Bearer ${key}` } : {}),
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
  const json = async (r: Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const setAck = async (privacyAck: unknown, privacyUrl: string | null = NOTICE) => {
    const w = await json(req("PATCH", `/v1/admin/widgets/${widgetId}`, { admin: true, body: { theme: { ...theme, privacyUrl, privacyAck } } }), 200);
    return w.theme;
  };
  const session = async (locale = "it-IT") =>
    (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "anon-privacy-abcdefghijklmnop", locale } }), 201)).token as string;
  const newConversation = async (token: string) => (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  const ask = (token: string, conv: string) => req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "Come posso pagare la TARI?" } });
  const acknowledge = (token: string, conv: string, version: string) => req("POST", `/v1/conversations/${conv}/privacy-ack`, { token, body: { version } });
  /** Waits for a run to end, so the next question is not refused as one already in progress. */
  const settled = async (token: string, runId: string) => {
    for (let i = 0; i < 100; i++) {
      const r = await json(req("GET", `/v1/runs/${runId}`, { token }), 200);
      if (!["queued", "running"].includes(r.status)) return;
      await new Promise((ok) => setTimeout(ok, 50));
    }
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Org");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
    const a = await json(req("POST", "/v1/admin/assistants", { admin: true, body: { name: "Assistant" } }), 201);
    const w = await json(req("POST", "/v1/admin/widgets", { admin: true, body: { assistantId: a.id, name: "Site", allowedOrigins: [SITE], defaultLocale: "it" } }), 201);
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

  it("is off by default: no acknowledgement in the config, questions go through as before", async () => {
    expect(theme.privacyAck).toBeUndefined();
    const cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`), 200);
    expect(cfg.privacyAck).toBeNull();
    const token = await session();
    const conv = await newConversation(token);
    const run = await json(ask(token, conv), 202);
    await settled(token, run.run.id);
    expect((await json(acknowledge(token, conv, "anything"), 200))).toEqual({ required: false, version: null, acknowledgedAt: null });
    expect((await json(req("GET", `/v1/conversations/${conv}`, { token }), 200)).privacyAcknowledgedAt).toBeNull();
  });

  it("refuses a question until the notice is acknowledged, then records the time on the conversation", async () => {
    const saved = await setAck({ enabled: true });
    expect(saved.privacyAck).toEqual({ enabled: true, texts: {}, reaskDays: null });
    const cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`), 200);
    expect(cfg.privacyAck).toMatchObject({ url: NOTICE, texts: {}, reaskDays: null, version: expect.stringMatching(/^[\w-]{16}$/) });

    const token = await session("it-IT");
    const conv = await newConversation(token);
    const refused = await json(ask(token, conv), 428);
    expect(refused.error.code).toBe("privacy_ack_required");
    // Everything a text-only client shows, in the session's language.
    expect(refused.error.details).toEqual({
      version: cfg.privacyAck.version,
      text: "Ho letto l'informativa privacy",
      markdown: `Ho letto l'[informativa privacy](${NOTICE})`,
      links: [{ label: "informativa privacy", url: NOTICE }],
      url: NOTICE,
      reaskDays: null,
    });
    // Nothing was stored for the refused question.
    expect((await json(req("GET", `/v1/conversations/${conv}/messages`, { token }), 200)).items).toEqual([]);

    // An old version is refused with the current text.
    expect((await json(acknowledge(token, conv, "stale-version"), 428)).error.details.version).toBe(cfg.privacyAck.version);
    const before = Date.now();
    const ok = await json(acknowledge(token, conv, cfg.privacyAck.version), 200);
    expect(ok).toMatchObject({ required: true, version: cfg.privacyAck.version });
    expect(Date.parse(ok.acknowledgedAt)).toBeGreaterThanOrEqual(before - 1000);
    // Acknowledging again keeps the first time.
    expect((await json(acknowledge(token, conv, cfg.privacyAck.version), 200)).acknowledgedAt).toBe(ok.acknowledgedAt);
    expect((await json(req("GET", `/v1/conversations/${conv}`, { token }), 200)).privacyAcknowledgedAt).toBe(ok.acknowledgedAt);
    const [row] = await sql<{ privacy_ack_version: string }[]>`SELECT privacy_ack_version FROM conversations WHERE id = ${conv}`;
    expect(row!.privacy_ack_version).toBe(cfg.privacyAck.version);
    const listed = await json(req("GET", `/v1/admin/conversations`, { admin: true }), 200);
    expect(listed.items.find((c: { id: string }) => c.id === conv).privacyAcknowledgedAt).toBe(ok.acknowledgedAt);

    const run = await json(ask(token, conv), 202);
    await settled(token, run.run.id);
    // Another conversation of the same visitor is asked too: the widget sends the acknowledgement it keeps.
    const other = await newConversation(token);
    expect((await json(ask(token, other), 428)).error.code).toBe("privacy_ack_required");

    // A data access request shows when, and which version of the notice, the person acknowledged in each conversation.
    const [owner] = await sql<{ subject_id: string }[]>`SELECT subject_id FROM conversations WHERE id = ${conv}`;
    const res = await req("GET", `/v1/admin/conversations/export?subjectId=${encodeURIComponent(owner!.subject_id)}`, { admin: true });
    expect(res.status).toBe(200);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.find((l) => l.id === conv)).toMatchObject({ privacyAcknowledgedAt: ok.acknowledgedAt, privacyAckVersion: cfg.privacyAck.version });
    expect(lines.find((l) => l.id === other)).toMatchObject({ privacyAcknowledgedAt: null, privacyAckVersion: null });
  });

  it("asks again when the text or the notice address changes, in the visitor's language with every link", async () => {
    await setAck({ enabled: true });
    const token = await session("en-GB");
    const conv = await newConversation(token);
    const v1 = (await json(ask(token, conv), 428)).error.details.version;
    expect((await json(ask(token, conv), 428)).error.details.text).toBe("I have read the privacy notice");
    await json(acknowledge(token, conv, v1), 200);
    const run = await json(ask(token, conv), 202);
    await settled(token, run.run.id);

    const texts = { en: "I have read the [privacy notice] and the [terms of use](https://www.example.org/terms)." };
    await setAck({ enabled: true, texts });
    const changed = (await json(ask(token, conv), 428)).error.details;
    expect(changed.version).not.toBe(v1);
    expect(changed.links).toEqual([
      { label: "privacy notice", url: NOTICE },
      { label: "terms of use", url: "https://www.example.org/terms" },
    ]);
    expect(changed.markdown).toBe(`I have read the [privacy notice](${NOTICE}) and the [terms of use](https://www.example.org/terms).`);
    await json(acknowledge(token, conv, changed.version), 200);
    await settled(token, (await json(ask(token, conv), 202)).run.id);

    await setAck({ enabled: true, texts }, `${NOTICE}/v2`);
    const moved = (await json(ask(token, conv), 428)).error.details;
    expect(moved.version).not.toBe(changed.version);
    expect(moved.url).toBe(`${NOTICE}/v2`);
  });

  it("asks again after the days set, and records the new time", async () => {
    await setAck({ enabled: true, reaskDays: 30 });
    const token = await session();
    const conv = await newConversation(token);
    const v = (await json(ask(token, conv), 428)).error.details.version;
    const first = (await json(acknowledge(token, conv, v), 200)).acknowledgedAt;
    await settled(token, (await json(ask(token, conv), 202)).run.id);
    await sql`UPDATE conversations SET privacy_ack_at = now() - interval '31 days' WHERE id = ${conv}`;
    expect((await json(ask(token, conv), 428)).error.details.reaskDays).toBe(30);
    const again = (await json(acknowledge(token, conv, v), 200)).acknowledgedAt;
    expect(Date.parse(again)).toBeGreaterThan(Date.parse(first) - 1000);
    expect(Date.parse(again)).toBeGreaterThan(Date.now() - 60_000);
    await json(ask(token, conv), 202);
  });

  it("two tabs acknowledging at once keep the first time", async () => {
    await setAck({ enabled: true });
    const token = await session();
    const conv = await newConversation(token);
    const v = (await json(ask(token, conv), 428)).error.details.version;
    // Both requests read the conversation before either writes: the test holds its row until both wait for it.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const holder = sql.begin(async (tx) => {
      await tx`SELECT 1 FROM conversations WHERE id = ${conv} FOR UPDATE`;
      held();
      await released;
    });
    await holding;
    const waiting = async (n: number) => {
      for (let i = 0; i < 300; i++) {
        const [r] = await sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (r!.n >= n) return;
        await new Promise((ok) => setTimeout(ok, 10));
      }
      throw new Error(`fewer than ${n} requests wait for the conversation`);
    };
    const first = json(acknowledge(token, conv, v), 200);
    await waiting(1);
    await new Promise((ok) => setTimeout(ok, 30)); // the second one starts later: its time would differ
    const second = json(acknowledge(token, conv, v), 200);
    await waiting(2);
    release();
    await holder;
    const [a, b] = await Promise.all([first, second]);
    expect(b.acknowledgedAt).toBe(a.acknowledgedAt);
    expect((await json(req("GET", `/v1/conversations/${conv}`, { token }), 200)).privacyAcknowledgedAt).toBe(a.acknowledgedAt);
  });

  it("refuses to switch it on without the notice address, and switching it off lets questions through", async () => {
    const r = await req("PATCH", `/v1/admin/widgets/${widgetId}`, { admin: true, body: { theme: { ...theme, privacyUrl: null, privacyAck: { enabled: true } } } });
    expect(r.status).toBe(400);
    await setAck({ enabled: false });
    const token = await session();
    const conv = await newConversation(token);
    await json(ask(token, conv), 202);
  });

  it("links a language's own notice only where the chat offers that language, and asks nobody again for the others", async () => {
    await setAck({ enabled: true });
    const plain = (await json(req("GET", `/v1/widgets/${widgetId}/config`), 200)).privacyAck.version;
    const ITALIAN = `${NOTICE}-it-versione`;
    const patch = (body: object) => json(req("PATCH", `/v1/admin/widgets/${widgetId}`, { admin: true, body }), 200);
    const config = () => json(req("GET", `/v1/widgets/${widgetId}/config`), 200);
    const refusal = async (locale: string) => {
      const token = await session(locale);
      return (await json(ask(token, await newConversation(token)), 428)).error.details;
    };
    try {
      // An English widget offers its Italian version, and links its Italian notice for Italian visitors.
      await patch({ defaultLocale: "en", texts: { it: { subtitle: "Comune", privacyUrl: ITALIAN } } });
      expect((await config()).texts.it.privacyUrl).toBe(ITALIAN);
      expect((await refusal("it-IT")).url).toBe(ITALIAN);
      expect((await refusal("en-GB")).url).toBe(NOTICE);
      // Switched to Italian: its main texts are the Italian ones, so the version and its address are not shown.
      await patch({ defaultLocale: "it" });
      const cfg = await config();
      expect([cfg.texts.it, cfg.privacyAck.version]).toEqual([undefined, plain]);
      expect(await refusal("it-IT")).toMatchObject({ url: NOTICE, version: plain });
      // A version in a language the chat has no interface for is never shown: nobody is asked again for its address.
      await patch({ texts: { it: { subtitle: "Comune", privacyUrl: ITALIAN }, ru: { subtitle: "Мэрия", privacyUrl: `${NOTICE}-ru` } } });
      expect(await refusal("ru-RU")).toMatchObject({ url: NOTICE, version: plain });
    } finally {
      await patch({ defaultLocale: "it", texts: {} });
    }
  });
});
