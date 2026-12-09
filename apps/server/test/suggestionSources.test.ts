/**
 * Suggested questions from a feed and from the verified answers visitors use most (1.0.43, plan row 44): a
 * `suggestions` source read like an API source (a `content_feed` fixture with two languages and two pages), its
 * cleaning, 304, a feed that is down or empty, Hide, items that never reach retrieval, and the count of distinct
 * visitors over 30 days. Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey, listAssistants } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { ingestSource } from "../src/knowledge/ingest.js";
import type { JobRow } from "../src/knowledge/jobs.js";
import { auditAction } from "../src/lib/audit.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel } from "../src/models/types.js";
import { checkSuggestionsJob } from "../src/suggestions/check.js";
import { candidatesOf, loadChecks, loadChecksOf, loadItems, loadItemsOf } from "../src/suggestions/lists.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
/** The feed's server, on a port of this suite's range. */
const FEED_PORT = Number(process.env.SUGGESTION_SOURCES_TEST_PORT ?? 8931);
const FEED_PATH = "/api/content-feed/v1/ricerche_popolari";
const FEED_URL = `http://127.0.0.1:${FEED_PORT}${FEED_PATH}`;

/** One item as the `content_feed` contract writes it (README, section `ricerche_popolari`). */
const page = (node: number, lang: string | null, title: string, rank: number) => ({
  id: `node/${node}`,
  type: "ricerche_popolari",
  ...(lang ? { lang } : {}),
  title,
  url: `${SITE}/node/${node}`,
  published: null,
  modified: null,
  summary: "",
  text: title,
  tags: [],
  attachments: [],
  data: { rank, category: "Servizi Comunali", target: { id: `node/${node}`, url: `${SITE}/node/${node}`, title } },
});

const CIE = "Richiedere la carta d'identità elettronica";
const NIDO = "Iscrizione all'asilo nido";
const CIE_EN = "Apply for an electronic identity card";
const STADIO = "Abbonamento al parcheggio dello stadio";
const MULTA = "Pagare una multa stradale";

/** A language model that writes one sentence. */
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

describe.skipIf(!DB)("suggestion sources: a feed and the verified answers visitors use most (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let tenantId = "";
  let server: Server;
  /** How the feed answers now. */
  let feedState: "ok" | "down" | "empty" = "ok";
  /** Changes the items (and the validators) of the feed. */
  let feedVersion = 1;
  let requests: { url: string; status: number }[] = [];
  let manual = "";
  /** A node the feed's first page leaves out (null: none). */
  let leaving: number | null = null;
  /** The items of a long feed (`/many`), without validators. */
  let many: { id: string; lang: string; title: string; data: { rank: number } }[] = [];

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
  const drain = async () => {
    const jobs = await sql<JobRow[]>`SELECT * FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' ORDER BY created_at`;
    for (const j of jobs) {
      await checkSuggestionsJob({ sql, models: s.models, log: s.log }, j);
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${j.id}`;
    }
    return jobs.length;
  };
  const sync = (sourceId: string) => ingestSource(s.ingest, tenantId, sourceId);
  const view = (assistantId: string) => admin("GET", `/assistants/${assistantId}/suggestions`);
  const shownTexts = async (widgetId: string) => {
    const c = await config(widgetId);
    return { main: c.assistant.suggestions as string[], en: (c.texts?.en?.suggestions ?? null) as string[] | null };
  };

  beforeAll(async () => {
    server = createServer((rq, rs) => {
      const url = rq.url ?? "";
      const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
        requests.push({ url, status });
        rs.writeHead(status, { "content-type": "application/json", ...headers }).end(body === undefined ? undefined : JSON.stringify(body));
      };
      // An item too long to use, with personal data, for the Test's preview.
      if (url === "/preview") return reply(200, { items: [{ id: "p/1", lang: "it", title: `Per informazioni scrivete a mario.rossi@example.com o chiamate il 333 1234567 ${"x".repeat(60)}` }] });
      if (url === "/many") return reply(200, { items: many });
      if (!url.startsWith(FEED_PATH)) return reply(404, { error: "not found" });
      if (feedState === "down") return reply(500, { error: "unavailable" });
      const second = url.includes("cursor=");
      const etag = `"v${feedVersion}-${feedState}-${second ? 2 : 1}"`;
      if (rq.headers["if-none-match"] === etag) return reply(304, undefined, { etag });
      const items =
        feedState === "empty"
          ? []
          : second
            ? [page(600, "en", CIE_EN, 1), page(601, "it", STADIO, 5), page(602, null, MULTA, 6)]
            : [
                page(412, "it", "Richiedere la carta d&#39;identit&agrave; elettronica", 1),
                page(500, "it", "<strong>Iscrizione</strong> all'asilo   nido", 3),
                page(501, "it", "Scrivete a mario.rossi@example.com per informazioni", 2),
                page(502, "it", `Domanda ${"molto ".repeat(30)}lunga`, 4),
              ].filter((p) => p.id !== `node/${leaving}`);
      reply(200, { items, ...(second || feedState === "empty" ? {} : { next: `${FEED_PATH}?cursor=azY4Mg` }), contract: "1.0" }, { etag });
    });
    await new Promise<void>((r) => server.listen(FEED_PORT, "127.0.0.1", r));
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
    // `standard`: a language model answers; `quotes`: only the quoting mode. No embeddings: keyword search only.
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], quotes: ["extractive"] } }, {});
    models.register(new Writer(), ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    Object.assign(s.ingest, { apiPageDelayMs: 0 });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
    manual = (await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201)).id;
    for (const [title, content] of [
      ["Richiedere la carta d'identità elettronica", "La carta d'identità elettronica si richiede all'anagrafe su appuntamento."],
      ["Iscrizione all'asilo nido", "L'iscrizione all'asilo nido si fa online a maggio."],
      ["Apply for an electronic identity card", "An electronic identity card is requested at the registry office by appointment."],
      ["Abbonamento al parcheggio dello stadio", "L'abbonamento al parcheggio dello stadio costa cinquanta euro."],
    ]) {
      await admin("PUT", `/sources/${manual}/documents`, { title, content });
    }
  });

  afterAll(async () => {
    server?.close();
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  let feedId = "";

  it("reads a content_feed feed: both pages and languages, by rank, cleaned, the skipped ones named; never as documents", async () => {
    const created = await admin("POST", "/sources", { name: "Contenuti più ricercati", type: "suggestions", url: FEED_URL, feed: { language: "it" } }, 201);
    feedId = created.id;
    expect(created).toMatchObject({ type: "suggestions", syncIntervalHours: 24, config: null });
    expect(created.feed).toMatchObject({ itemsPath: "items", fields: { text: "title", language: "lang", rank: "data.rank", url: "data.target.url", id: "id" }, language: "it", pagination: { type: "nextUrl", nextPath: "next" }, headerNames: [] });

    // The test of the settings reads without saving: by rank, each with why it would be skipped.
    const test = await admin("POST", "/sources/test-feed", { url: FEED_URL, feed: { language: "it" } });
    expect(test.itemCount).toBe(7);
    expect(test.items.map((i: { externalId: string; skipped: string | null }) => [i.externalId, i.skipped])).toEqual([
      ["node/412", null],
      ["node/600", null],
      ["node/501", "personal_data"],
      ["node/500", null],
      ["node/502", "too_long"],
      ["node/601", null],
      ["node/602", null],
    ]);
    // Personal data is shown masked, also in an item skipped for another reason.
    const skipped = test.items.find((i: { externalId: string }) => i.externalId === "node/501");
    expect(skipped.text).not.toContain("mario.rossi@example.com");
    expect(skipped.text).toMatch(/^Scrivete a \S+ per informazioni$/);
    const [long] = (await admin("POST", "/sources/test-feed", { url: `http://127.0.0.1:${FEED_PORT}/preview`, feed: {} })).items;
    expect(long.skipped).toBe("too_long");
    expect(long.text).not.toMatch(/mario\.rossi|333 1234567/);

    await sync(feedId);
    const src = await admin("GET", `/sources/${feedId}`);
    expect(src.status).toBe("succeeded");
    expect(src.lastError).toBe("2 item(s) skipped: 1 personal_data, 1 too_long");
    expect(src.documentCount).toBe(5);
    // Stored by their place in the read: by rank, the list's order among equal ranks.
    const rows = await sql<{ external_id: string; language: string; text: string; rank: number; target_url: string | null }[]>`
      SELECT external_id, language, text, rank, target_url FROM suggestion_items WHERE source_id = ${feedId} ORDER BY rank`;
    expect(rows.map((r) => [r.external_id, r.language, r.text, r.rank])).toEqual([
      ["node/412", "it", CIE, 1],
      ["node/600", "en", CIE_EN, 2],
      ["node/500", "it", NIDO, 3],
      ["node/601", "it", STADIO, 4],
      ["node/602", "it", MULTA, 5],
    ]);
    expect(rows[0]!.target_url).toBe(`${SITE}/node/412`);

    // Never indexed, and never a knowledge source of an assistant.
    expect((await sql`SELECT 1 FROM documents WHERE source_id = ${feedId}`).length).toBe(0);
    expect((await sql`SELECT 1 FROM chunks WHERE source_id = ${feedId}`).length).toBe(0);
    expect((await admin("POST", "/assistants", { name: "X", sourceIds: [feedId] }, 400)).error.details.reason).toBe("feed_as_knowledge");
    const plain = await admin("POST", "/assistants", { name: "Y" }, 201);
    expect((await admin("POST", `/assistants/${plain.id}/sources`, { sourceId: feedId }, 400)).error.details.reason).toBe("feed_as_knowledge");
    expect((await admin("PATCH", `/assistants/${plain.id}`, { suggestionSources: { feedSourceId: manual } }, 400)).error.details.reason).toBe("not_a_feed");
    // One that no longer exists (deleted while a form had it): named on its field, for the console to mark.
    expect((await admin("PATCH", `/assistants/${plain.id}`, { suggestionSources: { feedSourceId: "src_gone" } }, 400)).error.details).toEqual([
      expect.objectContaining({ path: "suggestionSources.feedSourceId", reason: "unknown_feed", missing: ["src_gone"] }),
    ]);
    expect((await admin("PUT", `/sources/${feedId}/documents`, { title: "T", content: "C" }, 400)).error).toBeTruthy();
  });

  it("reads a new feed daily unless told otherwise: null reads it only when synced by hand", async () => {
    for (const [extra, hours] of [[{}, 24], [{ syncIntervalHours: null }, null], [{ syncIntervalHours: 6 }, 6], [{ syncIntervalHours: 144 }, 144]] as const) {
      const created = await admin("POST", "/sources", { name: "Altro feed", type: "suggestions", url: FEED_URL, ...extra }, 201);
      expect(created.syncIntervalHours).toBe(hours);
      expect((await admin("GET", `/sources/${created.id}`)).syncIntervalHours).toBe(hours);
      await admin("DELETE", `/sources/${created.id}`, undefined, 204);
    }
    // Other crawled sources keep theirs: none unless given.
    const site = await admin("POST", "/sources", { name: "Sito", type: "website", url: SITE }, 201);
    expect(site.syncIntervalHours).toBeNull();
    await admin("DELETE", `/sources/${site.id}`, undefined, 204);
  });

  it("refuses to read a feed less often than a day before its items would stop showing; by hand stays allowed", async () => {
    const tooLong = { reason: "feed_interval_too_long", maxHours: 144 };
    expect((await admin("POST", "/sources", { name: "Settimanale", type: "suggestions", url: FEED_URL, syncIntervalHours: 168 }, 400)).error.details).toEqual(tooLong);
    expect((await admin("POST", "/sources", { name: "Quasi", type: "suggestions", url: FEED_URL, syncIntervalHours: 145 }, 400)).error.details).toEqual(tooLong);
    const created = await admin("POST", "/sources", { name: "Giornaliero", type: "suggestions", url: FEED_URL }, 201);
    expect((await admin("PATCH", `/sources/${created.id}`, { syncIntervalHours: 168 }, 400)).error.details).toEqual(tooLong);
    expect((await admin("PATCH", `/sources/${created.id}`, { syncIntervalHours: null })).syncIntervalHours).toBeNull();
    expect((await admin("PATCH", `/sources/${created.id}`, { name: "Giornaliero, a mano" })).syncIntervalHours).toBeNull();
    await admin("DELETE", `/sources/${created.id}`, undefined, 204);
    // Other sources may be read weekly.
    const site = await admin("POST", "/sources", { name: "Sito", type: "website", url: SITE, syncIntervalHours: 168 }, 201);
    expect((await admin("PATCH", `/sources/${site.id}`, { syncIntervalHours: 720 })).syncIntervalHours).toBe(720);
    await admin("DELETE", `/sources/${site.id}`, undefined, 204);
  });

  it("lets only roles with config:write create or test a feed, whose settings send request headers", async () => {
    const user = await admin("POST", "/users", { email: "redattore@comune.example", name: "Redattore", role: "editor" }, 201);
    const token = (await redeemLoginCode(sql, await createLoginCode(sql, user.id), 1, { ip: null, userAgent: null }))!.token;
    const asEditor = (path: string, body: unknown) =>
      app.request(`/v1/admin${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await asEditor("/sources", { name: "Ricercati", type: "suggestions", url: FEED_URL })).status).toBe(403);
    expect((await asEditor("/sources/test-feed", { url: FEED_URL, feed: {} })).status).toBe(403);
    // Other sources stay with knowledge:write.
    expect((await asEditor("/sources", { name: "Appunti", type: "manual" })).status).toBe(201);
  });

  let assistantId = "";
  let widgetId = "";
  /**
   * The feed and the assistant showing it that the tests below share, as the tests above leave them; made here when
   * a test runs on its own (a name filter skips the tests that make them).
   */
  const sharedFeed = async () => {
    if (!feedId) {
      feedId = (await admin("POST", "/sources", { name: "Contenuti più ricercati", type: "suggestions", url: FEED_URL, feed: { language: "it" } }, 201)).id;
      await sync(feedId);
    }
    if (assistantId) return;
    const a = await admin(
      "POST",
      "/assistants",
      {
        name: "Comune",
        modelAlias: "standard",
        mainLanguage: "it",
        sourceIds: [manual],
        suggestions: [NIDO, "Una domanda senza risposta nelle fonti"],
        texts: { en: { greeting: "Hello" } },
        guardrails: { blockedTerms: ["stadio"] },
        suggestionSources: { feedSourceId: feedId, verifiedAnswers: false },
      },
      201,
    );
    assistantId = a.id;
    widgetId = (await widget(a.id, { defaultLocale: "it" })).id;
    await drain();
  };

  it("shows a feed's items after the typed questions, each language its own, by what the sources answer; a blocked term never shows", async () => {
    const a = await admin(
      "POST",
      "/assistants",
      {
        name: "Comune",
        modelAlias: "quotes",
        mainLanguage: "it",
        sourceIds: [manual],
        suggestions: [NIDO],
        texts: { en: { greeting: "Hello" } },
        guardrails: { blockedTerms: ["stadio"] },
        suggestionSources: { feedSourceId: feedId, verifiedAnswers: false },
      },
      201,
    );
    assistantId = a.id;
    expect(a.suggestionSources).toEqual({ feedSourceId: feedId, verifiedAnswers: false });
    widgetId = (await widget(a.id, { defaultLocale: "it" })).id;
    await drain();
    // Quotes only: the typed question (also a feed item: once), then the feed's Italian items the sources answer.
    expect(await shownTexts(widgetId)).toEqual({ main: [NIDO, CIE], en: [CIE_EN] });
    // With a model: the same, and the typed one even if unanswered; the unanswered feed item stays out.
    await admin("PATCH", `/assistants/${a.id}`, { modelAlias: "standard", suggestions: [NIDO, "Una domanda senza risposta nelle fonti"] });
    await drain();
    expect(await shownTexts(widgetId)).toEqual({ main: [NIDO, "Una domanda senza risposta nelle fonti", CIE], en: [CIE_EN] });

    const v = await view(a.id);
    const main = v.lists.find((l: { main: boolean }) => l.main);
    expect(main.items.map((i: { text: string; origin: string }) => [i.text, i.origin])).toEqual([
      [NIDO, "typed"],
      ["Una domanda senza risposta nelle fonti", "typed"],
      [CIE, "feed"],
      [NIDO, "feed"],
      [STADIO, "feed"],
      [MULTA, "feed"],
    ]);
    const stadio = main.items.find((i: { text: string }) => i.text === STADIO);
    expect(stadio).toMatchObject({ answered: false, shown: { model: false, quotes: false }, hidden: false, itemId: expect.any(String) });
    expect(v.lists.find((l: { language: string }) => l.language === "en").items).toEqual([expect.objectContaining({ text: CIE_EN, origin: "feed", answered: true })]);
  });

  it("shows a feed's items only while anyone may read the feed, as for verified answers; opening it again asks for a check", async () => {
    await sharedFeed();
    await drain();
    const waiting = async () => (await sql`SELECT 1 FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' AND payload->>'assistantId' = ${assistantId}`).length;
    const feedItems = async () => (await view(assistantId)).lists.flatMap((l: { items: { origin: string }[] }) => l.items).filter((i: { origin: string }) => i.origin === "feed");
    const before = await shownTexts(widgetId);
    expect(before.main).toContain(CIE);
    expect(before.en).toEqual([CIE_EN]);
    try {
      // Every suggested question shows to anyone who opens the widget: a feed for staff or signed-in visitors shows none.
      for (const access of [["staff"], ["users"]]) {
        await admin("PATCH", `/sources/${feedId}`, { access });
        const shown = await shownTexts(widgetId);
        expect(shown.main, access[0]).not.toContain(CIE);
        expect(shown.en ?? [], access[0]).toEqual([]);
        expect(await feedItems(), access[0]).toEqual([]);
        await drain();
      }
      // Public again (also with another tag): checked again at once, then shown as before.
      await admin("PATCH", `/sources/${feedId}`, { access: ["public", "staff"] });
      expect(await waiting()).toBe(1);
      await drain();
      expect(await shownTexts(widgetId)).toEqual(before);
    } finally {
      await admin("PATCH", `/sources/${feedId}`, { access: ["public"] });
      await drain();
    }
  });

  it("gives each language the widget offers its own list, flags and notice, and no list to a language it does not offer", async () => {
    await sharedFeed();
    const lengths = (c: { suggestions?: string[]; suggestionsQuotesReady?: boolean[] }) => [c.suggestions?.length, c.suggestionsQuotesReady?.length];
    const italian = (await shownTexts(widgetId)).main;
    // The same assistant (main texts in Italian, an English version) on an English widget: English is the main
    // language there, with the feed's English item; Italian is offered with the typed list and the Italian items.
    const en = await config((await widget(assistantId, { defaultLocale: "en" })).id);
    expect(en.mainLocale).toBe("en");
    expect(en.assistant.suggestions).toEqual([CIE_EN]);
    expect(en.texts.it.suggestions).toEqual(italian);
    expect(lengths(en.assistant)).toEqual([1, 1]);
    expect(lengths(en.texts.it)).toEqual([italian.length, italian.length]);
    expect(Object.keys(en.languages).sort()).toEqual(["en", "it"]);
    for (const l of ["en", "it"]) expect(en.languages[l].quotesNotice).toEqual(expect.any(String));
    // An assistant without an English version: its widgets do not offer English, so the feed's English item never shows.
    const b = await admin("POST", "/assistants", { name: "Solo italiano", modelAlias: "standard", mainLanguage: "it", sourceIds: [manual], suggestionSources: { feedSourceId: feedId, verifiedAnswers: false } }, 201);
    await drain();
    const it = await config((await widget(b.id, { defaultLocale: "it" })).id);
    expect(it.assistant.suggestions).toContain(CIE);
    expect(it.texts).toEqual({});
    expect(Object.keys(it.languages)).toEqual(["it"]);
    // Its German widget: German has nothing of its own, so it shows none; Italian is offered with its own list.
    const de = await config((await widget(b.id, { defaultLocale: "de" })).id);
    expect(de.assistant.suggestions).toEqual([]);
    expect(Object.keys(de.texts)).toEqual(["it"]);
    expect(de.texts.it.suggestions).toEqual(it.assistant.suggestions);
    expect(Object.keys(de.languages).sort()).toEqual(["de", "it"]);
    expect(JSON.stringify([it, de])).not.toContain(CIE_EN);
    // Off the feed again, so that the tests below count only the first assistant's checks.
    await admin("PATCH", `/assistants/${b.id}`, { suggestionSources: { feedSourceId: null, verifiedAnswers: false } });
    await drain();
  });

  it("lists the main texts' items in the language each widget shows them in, as the public config does", async () => {
    await sharedFeed();
    type Item = { text: string; shown: { model: boolean } };
    type List = { language: string | null; main: boolean; items: Item[] };
    // No main language: the main texts take each widget's language.
    const c = await admin("POST", "/assistants", { name: "Senza lingua", modelAlias: "standard", sourceIds: [manual], suggestions: [NIDO], suggestionSources: { feedSourceId: feedId, verifiedAnswers: false } }, 201);
    const it = await widget(c.id, { defaultLocale: "it" });
    await drain();
    const mainLists = async () => ((await view(c.id)).lists as List[]).filter((l) => l.main);
    const shownIn = (l: List) => l.items.filter((i) => i.shown.model).map((i) => i.text);
    // One widget: one list, not named, as that widget shows it.
    let lists = await mainLists();
    expect(lists.map((l) => l.language)).toEqual([null]);
    expect(shownIn(lists[0]!)).toEqual((await shownTexts(it.id)).main);
    expect(shownIn(lists[0]!)).toContain(CIE);
    // A widget in English too: one list per language, each named and as its widget shows it.
    const en = await widget(c.id, { defaultLocale: "en" });
    lists = await mainLists();
    expect(lists.map((l) => l.language)).toEqual(["en", "it"]);
    expect(shownIn(lists[0]!)).toEqual((await shownTexts(en.id)).main);
    expect(shownIn(lists[0]!)).toEqual([NIDO, CIE_EN]);
    expect(shownIn(lists[1]!)).toEqual((await shownTexts(it.id)).main);
    // Off the feed again, so that the tests below count only the first assistant's checks.
    await admin("PATCH", `/assistants/${c.id}`, { suggestionSources: { feedSourceId: null, verifiedAnswers: false } });
    await drain();
  });

  it("lists the items a widget shows in its own language when the assistant has no version of it", async () => {
    await sharedFeed();
    // Main texts in Italian, an English widget, no English version: that widget's main list takes the English items.
    const c = await admin("POST", "/assistants", { name: "Solo italiano, sito inglese", modelAlias: "standard", mainLanguage: "it", sourceIds: [manual], suggestions: [NIDO], suggestionSources: { feedSourceId: feedId, verifiedAnswers: false } }, 201);
    const en = await widget(c.id, { defaultLocale: "en" });
    await drain();
    expect((await shownTexts(en.id)).main).toEqual([CIE_EN]);
    const lists = (await view(c.id)).lists as { language: string | null; items: { text: string; itemId?: string; shown: { model: boolean } }[] }[];
    const english = lists.find((l) => l.language === "en");
    expect(english?.items.map((i) => [i.text, typeof i.itemId, i.shown.model])).toEqual([[CIE_EN, "string", true]]);
    // Off the feed again, so that the tests below count only the first assistant's checks.
    await admin("PATCH", `/assistants/${c.id}`, { suggestionSources: { feedSourceId: null, verifiedAnswers: false } });
    await drain();
  });

  it("keeps a hidden item hidden, also after the next read brings it back; shows it again on request", async () => {
    await sharedFeed();
    const itemOf = async (text: string) => (await view(assistantId)).lists.flatMap((l: { items: { text: string; itemId?: string }[] }) => l.items).find((i: { text: string; itemId?: string }) => i.text === text && i.itemId);
    const cie = await itemOf(CIE);
    await admin("PATCH", `/assistants/${assistantId}/suggestions/${cie.itemId}`, { hidden: true });
    expect((await shownTexts(widgetId)).main).not.toContain(CIE);
    feedVersion = 2; // a changed read brings it again
    await sync(feedId);
    await drain();
    expect((await itemOf(CIE)).hidden).toBe(true);
    expect((await shownTexts(widgetId)).main).not.toContain(CIE);
    // Another assistant cannot reach the item.
    const other = await admin("POST", "/assistants", { name: "Other" }, 201);
    await admin("PATCH", `/assistants/${other.id}/suggestions/${cie.itemId}`, { hidden: false }, 404);
    await admin("PATCH", `/assistants/${assistantId}/suggestions/${cie.itemId}`, { hidden: false });
    expect((await shownTexts(widgetId)).main).toContain(CIE);
    // The audit log names the change after the assistant; a test of a feed's settings like one of an API's.
    expect(auditAction("PATCH", "/v1/admin/assistants/:id/suggestions/:itemId")).toEqual({ action: "assistants.hide-suggestion", targetType: "assistants", targetParam: "id" });
    expect(auditAction("POST", "/v1/admin/sources/test-feed")?.action).toBe("sources.test");
  });

  it("keeps a hidden item hidden while the feed leaves it out, and when the feed lists it again", async () => {
    await sharedFeed();
    const itemOf = async (text: string) => (await view(assistantId)).lists.flatMap((l: { items: { text: string; itemId?: string }[] }) => l.items).find((i: { text: string; itemId?: string }) => i.text === text && i.itemId);
    const cie = await itemOf(CIE);
    await admin("PATCH", `/assistants/${assistantId}/suggestions/${cie.itemId}`, { hidden: true });
    leaving = 412;
    feedVersion = 3;
    await sync(feedId);
    const kept = await sql<{ hidden: boolean }[]>`SELECT hidden FROM suggestion_items WHERE source_id = ${feedId} AND external_id = 'node/412'`;
    expect(kept.map((r) => r.hidden)).toEqual([true]);
    leaving = null;
    feedVersion = 4;
    await sync(feedId);
    await drain();
    expect(await itemOf(CIE)).toMatchObject({ itemId: cie.itemId, hidden: true });
    expect((await shownTexts(widgetId)).main).not.toContain(CIE);
    await admin("PATCH", `/assistants/${assistantId}/suggestions/${cie.itemId}`, { hidden: false });
  });

  it("asks with the validators of the last read: a 304 keeps its items current without reading them, hidden ones too", async () => {
    await sharedFeed();
    const multa = (await view(assistantId)).lists.flatMap((l: { items: { text: string; itemId?: string }[] }) => l.items).find((i: { text: string; itemId?: string }) => i.text === MULTA && i.itemId);
    await admin("PATCH", `/assistants/${assistantId}/suggestions/${multa.itemId}`, { hidden: true });
    await sync(feedId);
    await sql`UPDATE suggestion_items SET seen_at = now() - interval '3 days' WHERE source_id = ${feedId}`;
    // A hidden item the feed no longer lists: not in the last read, so a 304 does not bring it back.
    await sql`
      INSERT INTO suggestion_items (id, tenant_id, origin, source_id, external_id, language, text, rank, hidden, seen_at)
      VALUES (${newId("sgi")}, ${tenantId}, 'feed', ${feedId}, 'node/gone', 'it', 'Una pagina tolta dal portale', 9, true, now() - interval '5 days')`;
    requests = [];
    await sync(feedId);
    expect(requests.map((r) => r.status)).toEqual([304, 304]);
    const stale = await sql<{ external_id: string }[]>`SELECT external_id FROM suggestion_items WHERE source_id = ${feedId} AND seen_at < now() - interval '1 day'`;
    expect(stale.map((r) => r.external_id)).toEqual(["node/gone"]);
    expect((await admin("GET", `/sources/${feedId}`)).status).toBe("succeeded");
    await sql`DELETE FROM suggestion_items WHERE source_id = ${feedId} AND external_id = 'node/gone'`;
    await admin("PATCH", `/assistants/${assistantId}/suggestions/${multa.itemId}`, { hidden: false });
  });

  it("reads a feed in full after an item is hidden and another shown again, as many as before: one the feed left out goes", async () => {
    const version = feedVersion;
    try {
      const feed = (await admin("POST", "/sources", { name: "Ricercati a turno", type: "suggestions", url: FEED_URL, feed: { language: "it" } }, 201)).id;
      await sync(feed);
      const a = await admin("POST", "/assistants", { name: "Turno", mainLanguage: "it", suggestionSources: { feedSourceId: feed, verifiedAnswers: false } }, 201);
      const item = async (node: number) => (await sql<{ id: string }[]>`SELECT id FROM suggestion_items WHERE source_id = ${feed} AND external_id = ${`node/${node}`}`)[0]?.id;
      const hide = async (node: number, hidden: boolean) => admin("PATCH", `/assistants/${a.id}/suggestions/${await item(node)}`, { hidden });
      const shown = async () =>
        (await sql<{ external_id: string }[]>`SELECT external_id FROM suggestion_items WHERE source_id = ${feed} AND NOT hidden ORDER BY external_id`).map((r) => r.external_id);
      // The identity card is hidden, then the feed leaves it out: it stays, hidden.
      await hide(412, true);
      leaving = 412;
      feedVersion = 20;
      await sync(feed);
      const before = await shown();
      expect(before).not.toContain("node/412");
      // The nursery is hidden and the identity card shown again: as many items show as after that read.
      await hide(500, true);
      await hide(412, false);
      expect((await shown()).length).toBe(before.length);
      requests = [];
      await sync(feed);
      expect(requests.map((r) => r.status)).toEqual([200, 200]);
      expect(await item(412)).toBeUndefined();
      expect(await shown()).toEqual(before.filter((x) => x !== "node/500"));
      // Nothing changed since that read: its validators count again.
      requests = [];
      await sync(feed);
      expect(requests.map((r) => r.status)).toEqual([304, 304]);
    } finally {
      leaving = null;
      feedVersion = version;
    }
  });

  it("keeps a feed's items for 7 days while it is down or answers an empty list, then drops them", async () => {
    await sharedFeed();
    feedState = "down";
    await expect(sync(feedId)).rejects.toThrow();
    let src = await admin("GET", `/sources/${feedId}`);
    expect(src.status).toBe("failed");
    expect(src.lastError).toMatch(/500/);
    expect((await shownTexts(widgetId)).en).toEqual([CIE_EN]);

    feedState = "empty";
    await expect(sync(feedId)).rejects.toThrow(/no items/);
    src = await admin("GET", `/sources/${feedId}`);
    expect(src.lastError).toMatch(/no items/);
    expect((await shownTexts(widgetId)).en).toEqual([CIE_EN]);

    // Eight days without a good read: the items go, and the assistants showing the feed check again.
    feedState = "down";
    await drain();
    await sql`UPDATE suggestion_items SET seen_at = now() - interval '8 days' WHERE source_id = ${feedId}`;
    // Off the lists at once, before a read drops them.
    expect(await shownTexts(widgetId)).toEqual({ main: [NIDO, "Una domanda senza risposta nelle fonti"], en: null });
    await expect(sync(feedId)).rejects.toThrow();
    expect((await sql`SELECT 1 FROM suggestion_items WHERE source_id = ${feedId} AND NOT hidden`).length).toBe(0);
    expect(await drain()).toBe(1);
    expect(await shownTexts(widgetId)).toEqual({ main: [NIDO, "Una domanda senza risposta nelle fonti"], en: null });
    feedState = "ok";
  });

  it("takes a deleted feed off the assistants that show it, as a new version", async () => {
    await sharedFeed();
    const before = (await admin("GET", `/assistants/${assistantId}`)).version;
    await admin("DELETE", `/sources/${feedId}`, undefined, 204);
    const after = await admin("GET", `/assistants/${assistantId}`);
    expect(after.suggestionSources.feedSourceId).toBeNull();
    expect(after.version).toBe(before + 1);
  });

  it("suggests the verified answers cited for the most visitors over 30 days, at least 3, by language, in the team's words", async () => {
    const answersSrc = (await admin("POST", "/sources", { name: "Risposte verificate", type: "answers" }, 201)).id;
    const put = (question: string, answer: string, extra: Record<string, unknown> = {}) => admin("PUT", `/sources/${answersSrc}/answers`, { question, answer, ...extra });
    const tari = await put("Come si paga la TARI?\ncome pago la tassa rifiuti", "Con il modello F24 inviato a casa.");
    const waste = await put("How do I pay the waste tax?", "With the F24 form sent to your home.");
    const town = await put("Dove si trova il municipio?", "In piazza Garibaldi 1.");
    const asked = await put("quando apre anagrafe", "Dal lunedì al venerdì, 9-12.", { fromVisitor: true });
    const old = await put("Orari della biblioteca comunale", "Dal martedì al sabato.");
    expect(asked.questionFromVisitor).toBe(true);
    const a = await admin(
      "POST",
      "/assistants",
      { name: "Tributi", modelAlias: "quotes", mainLanguage: "it", sourceIds: [answersSrc], texts: { en: { greeting: "Hello" } }, suggestionSources: { feedSourceId: null, verifiedAnswers: true } },
      201,
    );
    const w = await widget(a.id, { defaultLocale: "it" });
    const docOf = async (id: string) => (await sql<{ document_id: string }[]>`SELECT document_id FROM verified_answers WHERE id = ${id}`)[0]!.document_id;
    /** One answer citing the verified answer, in a conversation of the visitor, `days` ago. */
    const cite = async (answerId: string, visitor: string, days = 1) => {
      const conv = newId("conv");
      await sql`
        INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind, created_at)
        VALUES (${conv}, ${tenantId}, ${a.id}, ${w.id}, ${visitor}, 'anonymous', now() - make_interval(days => ${days}))`;
      const citations = [{ index: 1, documentId: await docOf(answerId), title: "Q", url: null, snippet: "A", verified: true }];
      await sql`
        INSERT INTO messages (id, tenant_id, conversation_id, role, content, status, citations, created_at)
        VALUES (${newId("msg")}, ${tenantId}, ${conv}, 'assistant', 'A', 'complete', ${sql.json(citations)}, now() - make_interval(days => ${days}))`;
    };
    for (const v of ["anon:1", "anon:2", "anon:3"]) {
      await cite(tari.id, v);
      await cite(waste.id, v);
      await cite(asked.id, v);
      await cite(old.id, v, 40);
    }
    // One visitor asking ten times counts once.
    for (let i = 0; i < 10; i++) await cite(town.id, "anon:9");
    await drain();
    expect(await shownTexts(w.id)).toEqual({ main: ["Come si paga la TARI?"], en: ["How do I pay the waste tax?"] });
    const v = await view(a.id);
    expect(v.lists.find((l: { main: boolean }) => l.main).items).toEqual([expect.objectContaining({ text: "Come si paga la TARI?", origin: "answers", quotesReady: true, shown: { model: true, quotes: true } })]);

    // A visitor's words count once a person rewrites the first line.
    await put("Quando apre l'ufficio anagrafe?", "Dal lunedì al venerdì, 9-12.", { id: asked.id });
    await drain();
    expect((await shownTexts(w.id)).main).toEqual(["Come si paga la TARI?", "Quando apre l'ufficio anagrafe?"]);

    // Imported answers are checked again too.
    await admin("POST", `/sources/${answersSrc}/answers/import`, { items: [{ question: "Dove si ritira il bidone dell'umido?", answer: "All'ecocentro comunale." }] });
    expect(await drain()).toBe(1);

    // Off: none.
    await admin("PATCH", `/assistants/${a.id}`, { suggestionSources: { feedSourceId: null, verifiedAnswers: false } });
    await drain();
    expect(await shownTexts(w.id)).toEqual({ main: [], en: null });
    expect((await sql`SELECT 1 FROM suggestion_items WHERE assistant_id = ${a.id}`).length).toBe(0);
  });

  it("suggests only verified answers anyone may read (public, also with other tags), never a staff-only or signed-in one", async () => {
    // Each question is answered by a public page, so only where the answer comes from keeps it off.
    const staff = (await admin("POST", "/sources", { name: "Risposte interne", type: "answers", access: ["staff"] }, 201)).id;
    const users = (await admin("POST", "/sources", { name: "Area riservata", type: "answers", access: ["users"] }, 201)).id;
    const open = (await admin("POST", "/sources", { name: "Risposte", type: "answers" }, 201)).id;
    const both = (await admin("POST", "/sources", { name: "Risposte anche interne", type: "answers", access: ["public", "staff"] }, 201)).id;
    const vpn = await admin("PUT", `/sources/${staff}/answers`, { question: "Iscrizione all'asilo nido da casa con la VPN dei dipendenti", answer: "Con la VPN aziendale." });
    const login = await admin("PUT", `/sources/${users}/answers`, { question: "Richiedere la carta d'identità elettronica con lo SPID", answer: "Dall'area riservata." });
    const card = await admin("PUT", `/sources/${open}/answers`, { question: "Richiedere la carta d'identità elettronica", answer: "All'anagrafe su appuntamento." });
    const parking = await admin("PUT", `/sources/${both}/answers`, { question: STADIO, answer: "Allo sportello dello stadio." });
    const a = await admin("POST", "/assistants", { name: "Accessi", mainLanguage: "it", sourceIds: [manual, staff, users, open, both], suggestionSources: { feedSourceId: null, verifiedAnswers: true } }, 201);
    const w = await widget(a.id, { defaultLocale: "it" });
    for (const answer of [vpn, login, card, parking]) {
      const [doc] = await sql<{ document_id: string }[]>`SELECT document_id FROM verified_answers WHERE id = ${answer.id}`;
      for (const v of ["user:emp1", "user:emp2", "user:emp3"]) {
        const conv = newId("conv");
        await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conv}, ${tenantId}, ${a.id}, ${w.id}, ${v}, 'user')`;
        await sql`
          INSERT INTO messages (id, tenant_id, conversation_id, role, content, status, citations)
          VALUES (${newId("msg")}, ${tenantId}, ${conv}, 'assistant', 'A', 'complete', ${sql.json([{ index: 1, documentId: doc!.document_id, title: "Q", url: null, snippet: "A", verified: true }])})`;
      }
    }
    await drain();
    // Both cited by as many visitors: their order is not the point.
    expect([...(await shownTexts(w.id)).main].sort()).toEqual([STADIO, "Richiedere la carta d'identità elettronica"].sort());
    const items = (await view(a.id)).lists.flatMap((l: { items: { text: string }[] }) => l.items.map((i) => i.text));
    expect(items).not.toContain("Iscrizione all'asilo nido da casa con la VPN dei dipendenti");
    expect(items).not.toContain("Richiedere la carta d'identità elettronica con lo SPID");
  });

  it("stops suggesting a verified answer as soon as its source is no longer public or read, it is marked a visitor's words or deleted, before the check runs", async () => {
    const open = (await admin("POST", "/sources", { name: "Risposte aperte", type: "answers" }, 201)).id;
    const closing = (await admin("POST", "/sources", { name: "Risposte da chiudere", type: "answers" }, 201)).id;
    const KEPT = "Come si rinnova il passaporto?";
    const GONE = "Dove si paga il bollo auto?";
    const CLOSED = "Come si consulta il fascicolo del dipendente?";
    const MARKED = "Quando passa il camion della differenziata?";
    const kept = await admin("PUT", `/sources/${open}/answers`, { question: KEPT, answer: "In questura su appuntamento." });
    const gone = await admin("PUT", `/sources/${open}/answers`, { question: GONE, answer: "In tabaccheria o online." });
    const closed = await admin("PUT", `/sources/${closing}/answers`, { question: CLOSED, answer: "Dall'area riservata." });
    const marked = await admin("PUT", `/sources/${open}/answers`, { question: MARKED, answer: "Il martedì e il venerdì mattina." });
    const a = await admin("POST", "/assistants", { name: "Revoche", mainLanguage: "it", sourceIds: [open, closing], suggestionSources: { feedSourceId: null, verifiedAnswers: true } }, 201);
    const w = await widget(a.id, { defaultLocale: "it" });
    for (const answer of [kept, gone, closed, marked]) {
      const [doc] = await sql<{ document_id: string }[]>`SELECT document_id FROM verified_answers WHERE id = ${answer.id}`;
      for (const v of ["anon:r1", "anon:r2", "anon:r3"]) {
        const conv = newId("conv");
        await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conv}, ${tenantId}, ${a.id}, ${w.id}, ${v}, 'anonymous')`;
        await sql`
          INSERT INTO messages (id, tenant_id, conversation_id, role, content, status, citations)
          VALUES (${newId("msg")}, ${tenantId}, ${conv}, 'assistant', 'A', 'complete', ${sql.json([{ index: 1, documentId: doc!.document_id, title: "Q", url: null, snippet: "A", verified: true }])})`;
      }
    }
    await drain();
    const shown = async () => [...(await shownTexts(w.id)).main].sort();
    const waiting = async () => (await sql`SELECT 1 FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' AND payload->>'assistantId' = ${a.id}`).length;
    expect(await shown()).toEqual([CLOSED, GONE, KEPT, MARKED].sort());
    // For signed-in visitors only: off a fresh config while the check it asked for still waits.
    await admin("PATCH", `/sources/${closing}`, { access: ["users"] });
    expect(await waiting()).toBe(1);
    expect(await shown()).toEqual([GONE, KEPT, MARKED].sort());
    // Marked a visitor's words again: the same.
    await admin("PUT", `/sources/${open}/answers`, { id: marked.id, question: MARKED, answer: "Il martedì e il venerdì mattina.", questionFromVisitor: true });
    expect(await shown()).toEqual([GONE, KEPT].sort());
    // Deleted: the same.
    expect((await req("DELETE", `/v1/admin/sources/${open}/answers/${gone.id}`)).status).toBe(204);
    expect(await shown()).toEqual([KEPT]);
    await drain();
    expect(await shown()).toEqual([KEPT]);
    // A source the assistant no longer reads: the same.
    await admin("PATCH", `/assistants/${a.id}`, { sourceIds: [closing] });
    expect(await waiting()).toBe(1);
    expect(await shown()).toEqual([]);
    await drain();
  });

  it("stops suggesting a verified answer's earlier wording as soon as its first question line is rewritten; other edits keep it", async () => {
    const src = (await admin("POST", "/sources", { name: "Risposte riscritte", type: "answers" }, 201)).id;
    const OLD = "Come si chiede il contrassegno per i disabili?";
    const NEW = "Come si richiede il contrassegno disabili?";
    const answer = await admin("PUT", `/sources/${src}/answers`, { question: OLD, answer: "All'ufficio mobilità, con il certificato medico." });
    const a = await admin("POST", "/assistants", { name: "Riscritte", mainLanguage: "it", sourceIds: [src], suggestionSources: { feedSourceId: null, verifiedAnswers: true } }, 201);
    const w = await widget(a.id, { defaultLocale: "it" });
    const [doc] = await sql<{ document_id: string }[]>`SELECT document_id FROM verified_answers WHERE id = ${answer.id}`;
    for (const v of ["anon:w1", "anon:w2", "anon:w3"]) {
      const conv = newId("conv");
      await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conv}, ${tenantId}, ${a.id}, ${w.id}, ${v}, 'anonymous')`;
      await sql`
        INSERT INTO messages (id, tenant_id, conversation_id, role, content, status, citations)
        VALUES (${newId("msg")}, ${tenantId}, ${conv}, 'assistant', 'A', 'complete', ${sql.json([{ index: 1, documentId: doc!.document_id, title: "Q", url: null, snippet: "A", verified: true }])})`;
    }
    await drain();
    const shown = async () => (await shownTexts(w.id)).main;
    expect(await shown()).toEqual([OLD]);
    // The answer and another way of asking change, the first line not: it stays, before and after the check.
    await admin("PUT", `/sources/${src}/answers`, { id: answer.id, question: `${OLD}
Contrassegno disabili`, answer: "All'ufficio mobilità, con il certificato del medico legale." });
    expect(await shown()).toEqual([OLD]);
    expect(await drain()).toBe(1);
    expect(await shown()).toEqual([OLD]);
    // The first line rewritten: the earlier wording is off a fresh config at once, the new one on after the check.
    await admin("PUT", `/sources/${src}/answers`, { id: answer.id, question: NEW, answer: "All'ufficio mobilità, con il certificato del medico legale." });
    expect(await shown()).toEqual([]);
    expect(await drain()).toBe(1);
    expect(await shown()).toEqual([NEW]);
    // Hidden, then rewritten: the console lists neither wording until the check, then the new one, still hidden.
    const NEWER = "Dove si chiede il contrassegno disabili?";
    const listed = async () =>
      (await view(a.id)).lists.flatMap((l: { items: { text: string; itemId?: string; hidden?: boolean }[] }) => l.items).filter((i: { itemId?: string }) => i.itemId).map((i: { text: string; hidden?: boolean }) => ({ text: i.text, hidden: i.hidden }));
    const item = (await view(a.id)).lists.flatMap((l: { items: { text: string; itemId?: string }[] }) => l.items).find((i: { text: string; itemId?: string }) => i.text === NEW && i.itemId);
    await admin("PATCH", `/assistants/${a.id}/suggestions/${item.itemId}`, { hidden: true });
    await admin("PUT", `/sources/${src}/answers`, { id: answer.id, question: NEWER, answer: "All'ufficio mobilità, con il certificato del medico legale." });
    expect(await listed()).toEqual([]);
    expect(await drain()).toBe(1);
    expect(await listed()).toEqual([{ text: NEWER, hidden: true }]);
    expect(await shown()).toEqual([]);
  });

  it("checks a suggestion against what anyone may read: a page for staff only never makes it ready for quotes", async () => {
    const TRAVEL = "Rimborso delle spese di trasferta";
    const internal = (await admin("POST", "/sources", { name: "Intranet", type: "manual", access: ["staff"] }, 201)).id;
    await admin("PUT", `/sources/${internal}/documents`, { title: TRAVEL, content: "Il rimborso delle spese di trasferta si chiede con il modulo interno entro trenta giorni." });
    const a = await admin("POST", "/assistants", { name: "Intranet", modelAlias: "quotes", mainLanguage: "it", sourceIds: [manual, internal], suggestions: [TRAVEL, NIDO] }, 201);
    const w = await widget(a.id, { defaultLocale: "it" });
    await drain();
    expect((await shownTexts(w.id)).main).toEqual([NIDO]);
    const main = (await view(a.id)).lists.find((l: { main: boolean }) => l.main);
    expect(main.items.find((i: { text: string }) => i.text === TRAVEL)).toMatchObject({ answered: false, quotesReady: false });
  });

  it("loads the checks and items of all assistants at once as it loads them one by one", async () => {
    // Two assistants on one feed (each with its own typed question), besides those with verified answers above.
    const shared = (await admin("POST", "/sources", { name: "Ricercati", type: "suggestions", url: FEED_URL }, 201)).id;
    feedVersion = 10;
    await sync(shared);
    const ALONE = "Una domanda di un solo assistente";
    for (const [name, typed] of [["Uno", ALONE], ["Due", CIE]] as const) {
      await admin("POST", "/assistants", { name, mainLanguage: "it", sourceIds: [manual], suggestions: [typed], suggestionSources: { feedSourceId: shared, verifiedAnswers: false } }, 201);
    }
    await drain();
    const all = await listAssistants(sql, tenantId);
    const [items, checks] = await Promise.all([loadItemsOf(sql, all), loadChecksOf(sql, tenantId, all.map((a) => a.id))]);
    const texts = new Set<string>();
    for (const a of all) for (const c of await candidatesOf(sql, a)) texts.add(c.text);
    for (const a of all) {
      expect(items.get(a.id), a.name).toEqual(await loadItems(sql, a));
      const one = await loadChecks(sql, tenantId, a.id);
      expect(checks.get(a.id)!.checkedAt, a.name).toEqual(one.checkedAt);
      for (const t of texts) expect(checks.get(a.id)!.get(t), `${a.name}: ${t}`).toEqual(one.get(t));
    }
    // Not trivially equal: several assistants with feed items, one with verified answers, checks of each its own.
    const by = (name: string) => all.find((a) => a.name === name)!;
    const origins = (name: string) => new Set(items.get(by(name).id)!.map((i) => i.origin));
    expect([...origins("Uno")]).toEqual(["feed"]);
    expect([...origins("Due")]).toEqual(["feed"]);
    expect([...origins("Accessi")]).toEqual(["answers"]);
    expect(checks.get(by("Uno").id)!.get(ALONE)).toBeDefined();
    expect(checks.get(by("Due").id)!.get(ALONE)).toBeUndefined();
    expect(checks.get(by("Uno").id)!.checkedAt).not.toBeNull();
  });

  it("checks again when a read only reorders a feed, bringing an item into the first 20 of its language", async () => {
    many = Array.from({ length: 22 }, (_, i) => ({ id: `m/${i + 1}`, lang: "it", title: `Servizio comunale ${String.fromCharCode(65 + i)}`, data: { rank: i + 1 } }));
    const feed = (await admin("POST", "/sources", { name: "Tanti", type: "suggestions", url: `http://127.0.0.1:${FEED_PORT}/many` }, 201)).id;
    await sync(feed);
    await admin("POST", "/assistants", { name: "Reorder", mainLanguage: "it", sourceIds: [manual], suggestionSources: { feedSourceId: feed, verifiedAnswers: false } }, 201);
    await drain();
    await sync(feed);
    expect(await drain()).toBe(0);
    // The last one moves to the top; every text stays the same.
    many = many.map((x) => (x.id === "m/22" ? { ...x, data: { rank: 0 } } : x));
    await sync(feed);
    expect(await drain()).toBe(1);
  });

  it("takes items of equal rank in the list's order, and checks again when a read only reorders them", async () => {
    many = Array.from({ length: 21 }, (_, i) => ({ id: `t/${i + 1}`, lang: "it", title: `Ufficio comunale ${String.fromCharCode(65 + i)}`, data: { rank: 1 } }));
    const feed = (await admin("POST", "/sources", { name: "Pari merito", type: "suggestions", url: `http://127.0.0.1:${FEED_PORT}/many` }, 201)).id;
    await sync(feed);
    const a = await admin("POST", "/assistants", { name: "Ties", mainLanguage: "it", sourceIds: [manual], suggestionSources: { feedSourceId: feed, verifiedAnswers: false } }, 201);
    await drain();
    const checked = async () => {
      const row = (await listAssistants(sql, tenantId)).find((x) => x.id === a.id)!;
      return (await candidatesOf(sql, row)).filter((c) => c.origin === "feed").map((c) => c.text);
    };
    // The first 20 in the list's order: the last one is neither checked nor shown.
    expect(await checked()).toEqual(many.slice(0, 20).map((x) => x.title));
    // The last one moves to the top, at the same rank.
    many = [many[20]!, ...many.slice(0, 20)];
    await sync(feed);
    expect(await drain()).toBe(1);
    expect(await checked()).toEqual(many.slice(0, 20).map((x) => x.title));
  });

  it("reads a feed in full after its saved headers change, not with the validators of the earlier ones", async () => {
    const feed = (await admin("POST", "/sources", { name: "Con chiave", type: "suggestions", url: FEED_URL, feed: { headers: { "X-Api-Key": "one" } } }, 201)).id;
    await sync(feed);
    requests = [];
    await sync(feed);
    expect(requests.map((r) => r.status)).toEqual([304, 304]);
    await admin("PATCH", `/sources/${feed}`, { feed: { headers: { "X-Api-Key": "two" } } });
    requests = [];
    await sync(feed);
    expect(requests.map((r) => r.status)).toEqual([200, 200]);
  });

  it("asks for the check with the items it stores: when asking fails, the next read stores them and asks again", async () => {
    const feed = (await admin("POST", "/sources", { name: "Ricercati ancora", type: "suggestions", url: FEED_URL }, 201)).id;
    await admin("POST", "/assistants", { name: "Retry", mainLanguage: "it", sourceIds: [manual], suggestionSources: { feedSourceId: feed, verifiedAnswers: false } }, 201);
    await drain();
    await sql.unsafe(`CREATE FUNCTION no_checks() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'queue unavailable'; END $$`);
    await sql.unsafe(`CREATE TRIGGER no_checks BEFORE INSERT ON jobs FOR EACH ROW WHEN (NEW.type = 'check_suggestions') EXECUTE FUNCTION no_checks()`);
    try {
      await expect(sync(feed)).rejects.toThrow(/queue unavailable/);
    } finally {
      await sql.unsafe("DROP TRIGGER no_checks ON jobs; DROP FUNCTION no_checks()");
    }
    await sync(feed);
    expect(await drain()).toBe(1);
  });
});
