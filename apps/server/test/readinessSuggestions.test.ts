/**
 * The readiness items for suggested questions (1.0.43, plan row 44): a typed question with no answer in the sources
 * (`suggestions_answered`), a feed failing for more than a day (`suggestions_feed`), and a language left without
 * suggested questions while answers are only quotes (`suggestions_quotes`). The API part runs against Postgres
 * (TEST_DATABASE_URL; the schema is dropped and recreated).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadinessItem } from "@embed-assistant/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey, setSourceStatus } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { publicTexts } from "../src/i18n/versions.js";
import type { JobRow } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel } from "../src/models/types.js";
import { evaluate, FEED_FAILING_HOURS, type ReadinessContext, type ReadinessFeed, type ReadinessSuggestionList } from "../src/readiness/checks.js";
import { feedOf, suggestionLists } from "../src/readiness/readiness.js";
import { createServices } from "../src/services.js";
import { checkSuggestionsJob } from "../src/suggestions/check.js";
import { FEED_KEEP_DAYS } from "../src/suggestions/feed.js";
import type { ItemCandidate } from "../src/suggestions/lists.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";

/** A widget that passes every other computed check, with these suggested questions. */
function ready(lists: ReadinessSuggestionList[], feed: ReadinessFeed | null = null): ReadinessContext {
  return {
    widget: {
      id: "wgt_1",
      allowedOrigins: [ORIGIN],
      privacyUrl: "https://www.comune.example/privacy",
      privacyUrls: {},
      privacyAck: { enabled: false, texts: {}, reaskDays: null },
      features: { history: true, storage: "local", voice: false, attachments: false, feedback: true },
      access: "everyone",
    },
    assistant: {
      id: "ast_1",
      modelAlias: "standard",
      disclaimer: null,
      disclaimers: {},
      sourceIds: ["src_1"],
      groundedOnly: true,
      handoff: { enabled: true, url: "https://www.comune.example/contatti" },
      moderation: true,
      promptInjection: true,
      redactPii: true,
      memory: false,
      clientTools: false,
    },
    dataFlows: { models: ["k-main"], actions: [], mcpServers: [], webhooks: [], weeklyDigest: false },
    template: null,
    tags: new Set(),
    retentionDays: 90,
    sources: [{ id: "src_1", name: "Sito", status: "succeeded", lastIngestedAt: new Date() }],
    languageModel: true,
    writers: [{ id: "mdl_1", name: "Main", connected: true, marking: "upstream", key: "k-main" }],
    writerKeys: ["k-main"],
    firstModel: { key: "k-main", name: "Main" },
    connections: [],
    answerMaxTokens: 4096,
    suites: [{ id: "evs_1", name: "Orari", caseCount: 3, lastRun: { status: "completed", total: 10, passed: 9, createdAt: new Date(), modelAlias: "standard", firstModel: { key: "k-main", name: "Main" } } }],
    operators: 1,
    handoffWebhooks: 0,
    evalPassPercent: 80,
    languages: { widget: "it", installation: "en", assistant: "it", interfaces: ["it", "en"], assistantVersions: {}, widgetVersions: {} },
    suggestions: { lists, feed },
  };
}
const itemOf = (ctx: ReadinessContext, id: string): ReadinessItem | undefined => evaluate(ctx, new Map()).find((i) => i.id === id);
/** One language's list: typed questions with what the check found, and what each mode shows. */
const list = (language: string, typed: [string, boolean | null][], model: string[] = [], quotes: string[] = []): ReadinessSuggestionList => ({
  language,
  typed: typed.map(([text, answered]) => ({ text, answered })),
  model,
  quotes,
});
const HOUR = 3_600_000;
const feed = (failingHours: number | null, lastReadAt: Date | null = new Date("2026-12-01T08:00:00Z")): ReadinessFeed => ({ id: "src_feed", name: "Più cercati", lastReadAt, failingHours });

describe("readiness: suggested questions", () => {
  it("say nothing for a widget without suggested questions or a feed", () => {
    const items = evaluate(ready([list("it", [])]), new Map());
    expect(items.filter((i) => i.id.startsWith("suggestions_"))).toEqual([]);
  });

  it("are advice, computed, never confirmed by hand, and open the assistant or Knowledge", () => {
    const ctx = ready([list("it", [["Orari dell'anagrafe", true]], ["Orari dell'anagrafe"], ["Orari dell'anagrafe"])], feed(null));
    expect(itemOf(ctx, "suggestions_answered")).toMatchObject({ severity: "advice", state: "ok", manual: false, confirmable: false, fix: { page: "assistants", id: "ast_1" }, params: { count: 1 } });
    expect(itemOf(ctx, "suggestions_feed")).toMatchObject({ severity: "advice", state: "ok", confirmable: false, fix: { page: "knowledge", id: "src_feed" }, params: { source: "Più cercati", lastReadAt: "2026-12-01T08:00:00.000Z" } });
    expect(itemOf(ctx, "suggestions_quotes")).toMatchObject({ severity: "advice", state: "ok", confirmable: false, fix: { page: "assistants", id: "ast_1" }, params: { languages: ["it"] } });
  });

  it("a typed question the sources do not answer: one line per language the widget offers", () => {
    const ctx = ready([
      list("it", [
        ["Orari dell'anagrafe", true],
        ["Una domanda senza risposta", false],
      ]),
      list("en", [["A question nobody answers", false]]),
      list("de", [["Öffnungszeiten", true]]),
    ]);
    expect(itemOf(ctx, "suggestions_answered")).toMatchObject({
      state: "todo",
      reason: "no_answer",
      params: {
        lines: [
          { language: "it", texts: ["Una domanda senza risposta"] },
          { language: "en", texts: ["A question nobody answers"] },
        ],
      },
    });
  });

  it("a typed question not checked yet is not known to be answered", () => {
    expect(itemOf(ready([list("it", [["Orari dell'anagrafe", true]]), list("en", [["Opening hours", null], ["Fees", null]])]), "suggestions_answered")).toMatchObject({
      state: "todo",
      reason: "not_checked",
      params: { count: 2 },
    });
    // A known gap comes first.
    expect(itemOf(ready([list("it", [["Orari", null], ["Tributi", false]])]), "suggestions_answered")).toMatchObject({ reason: "no_answer", params: { lines: [{ language: "it", texts: ["Tributi"] }] } });
  });

  it("a feed that fails: said once its reads have failed for a day; a shorter outage loses nothing", () => {
    expect(itemOf(ready([], feed(FEED_FAILING_HOURS - 1)), "suggestions_feed")).toMatchObject({ state: "ok" });
    expect(itemOf(ready([], feed(FEED_FAILING_HOURS)), "suggestions_feed")).toMatchObject({
      state: "todo",
      reason: "failing",
      params: { source: "Più cercati", lastReadAt: "2026-12-01T08:00:00.000Z", keepDays: FEED_KEEP_DAYS },
    });
    expect(itemOf(ready([], feed(30, null)), "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing", params: { lastReadAt: null } });
    // Only with a feed.
    expect(itemOf(ready([list("it", [["Orari", true]])]), "suggestions_feed")).toBeUndefined();
  });

  it("how long a feed has failed: since its last good read, or since it was added when it never read", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    const row = { id: "src_feed", name: "Più cercati", type: "suggestions" as const, created_at: new Date(now - 72 * HOUR) };
    expect(feedOf([{ ...row, status: "succeeded", last_ingested_at: new Date(now - 2 * HOUR) }], "src_feed", now)).toEqual({ id: "src_feed", name: "Più cercati", lastReadAt: new Date(now - 2 * HOUR), failingHours: null });
    expect(feedOf([{ ...row, status: "failed", last_ingested_at: new Date(now - 30 * HOUR) }], "src_feed", now)?.failingHours).toBe(30);
    expect(feedOf([{ ...row, status: "failed", last_ingested_at: null }], "src_feed", now)?.failingHours).toBe(72);
    // None named, or not a feed.
    expect(feedOf([{ ...row, status: "failed", last_ingested_at: null }], null, now)).toBeNull();
    expect(feedOf([{ ...row, type: "api", status: "failed", last_ingested_at: null }], "src_feed", now)).toBeNull();
  });

  it("a language left without suggested questions while answers are only quotes", () => {
    const ctx = ready([
      list("it", [["Orari", true]], ["Orari"], ["Orari"]),
      list("en", [["Opening hours", true]], ["Opening hours"], []),
      // A language with nothing to suggest is not one that lost its questions.
      list("de", [], [], []),
    ]);
    expect(itemOf(ctx, "suggestions_quotes")).toMatchObject({ state: "todo", reason: "none_left", params: { languages: ["en"] } });
    expect(itemOf(ready([list("it", [], [], [])]), "suggestions_quotes")).toBeUndefined();
  });

  it("reads the lists as the public config chooses them, only in the languages the widget offers", () => {
    const shown = publicTexts({
      assistant: {
        main: { name: "Comune", greeting: "Ciao", suggestions: ["Orari", "Tributi", "Orari"], placeholder: null, disclaimer: null, handoffLabel: null },
        texts: { en: { suggestions: ["Opening hours"] }, ru: { suggestions: ["Часы работы"] } },
        mainLanguage: "it",
      },
      widget: { defaultLocale: "it", texts: {} },
      defaultLanguage: "en",
    });
    const checked: Record<string, { answered: boolean; quotesReady: boolean }> = {
      Orari: { answered: true, quotesReady: true },
      Tributi: { answered: false, quotesReady: false },
      "Opening hours": { answered: true, quotesReady: false },
      "Iscrizione asilo nido": { answered: true, quotesReady: true },
    };
    const item = (text: string, language: string): ItemCandidate => ({ text, origin: "feed", itemId: `sgi_${text}`, language, targetUrl: null, hidden: false });
    const lists = suggestionLists(shown, { get: (t) => checked[t] }, [item("Iscrizione asilo nido", "it"), item("Пропуск", "ru")]);
    expect(lists).toEqual([
      { language: "it", typed: [{ text: "Orari", answered: true }, { text: "Tributi", answered: false }], model: ["Orari", "Tributi", "Iscrizione asilo nido"], quotes: ["Orari", "Iscrizione asilo nido"] },
      { language: "en", typed: [{ text: "Opening hours", answered: true }], model: ["Opening hours"], quotes: [] },
    ]);
  });
});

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

describe.skipIf(!DB)("readiness: suggested questions over the API", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let tenantId: string;

  const admin = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const itemIn = async (widgetId: string, id: string): Promise<ReadinessItem | undefined> => (await admin("GET", `/widgets/${widgetId}/readiness`)).items.find((i: ReadinessItem) => i.id === id);
  const drain = async () => {
    const jobs = await sql<JobRow[]>`SELECT * FROM jobs WHERE type = 'check_suggestions' AND status = 'queued' ORDER BY created_at`;
    for (const j of jobs) {
      await checkSuggestionsJob({ sql, models: s.models, log: s.log }, j);
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${j.id}`;
    }
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    // `standard`: a language model answers. No embeddings: keyword search only.
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"] } }, {});
    models.register(new Writer(), ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
  });
  afterAll(async () => {
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("reads the checks of the typed questions, the lists of each mode and the feed's reads, in the languages the widget offers", async () => {
    const site = (await admin("POST", "/sources", { name: "Sito", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${site}/documents`, { title: "Iscrizione all'asilo nido", content: "L'iscrizione all'asilo nido si fa online a maggio." });
    const a = await admin(
      "POST",
      "/assistants",
      {
        name: "Comune",
        mainLanguage: "it",
        sourceIds: [site],
        suggestions: ["Iscrizione all'asilo nido", "Una domanda senza risposta nelle fonti"],
        // Russian has no interface: no widget offers its list.
        texts: { en: { suggestions: ["Stadium parking permit"] }, ru: { suggestions: ["Вопрос без ответа"] } },
      },
      201,
    );
    const w = (await admin("POST", "/widgets", { assistantId: a.id, name: "Sito", allowedOrigins: [ORIGIN], defaultLocale: "it" }, 201)).widget;

    // Before the check: not known; while answers are only quotes nothing would show (fail closed).
    expect(await itemIn(w.id, "suggestions_answered")).toMatchObject({ state: "todo", reason: "not_checked", params: { count: 3 } });
    expect(await itemIn(w.id, "suggestions_quotes")).toMatchObject({ state: "todo", reason: "none_left", params: { languages: ["it", "en"] } });
    expect(await itemIn(w.id, "suggestions_feed")).toBeUndefined();

    await drain();
    expect(await itemIn(w.id, "suggestions_answered")).toMatchObject({
      state: "todo",
      reason: "no_answer",
      severity: "advice",
      params: {
        lines: [
          { language: "it", texts: ["Una domanda senza risposta nelle fonti"] },
          { language: "en", texts: ["Stadium parking permit"] },
        ],
      },
      fix: { page: "assistants", id: a.id },
    });
    // Italian keeps the question the sources answer; English has none left.
    expect(await itemIn(w.id, "suggestions_quotes")).toMatchObject({ state: "todo", reason: "none_left", params: { languages: ["en"] } });

    // A feed: fine until its reads have failed for a day, counted from its last good read or, never read, from when it was added.
    const f = (await admin("POST", "/sources", { name: "Più cercati", type: "suggestions", url: "https://www.comune.example/api/ricerche_popolari" }, 201)).id;
    await admin("PATCH", `/assistants/${a.id}`, { suggestionSources: { feedSourceId: f, verifiedAnswers: false } });
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok", params: { source: "Più cercati", lastReadAt: null } });
    await setSourceStatus(sql, tenantId, f, "failed", "HTTP 500");
    await sql`UPDATE knowledge_sources SET last_ingested_at = now() - interval '2 hours' WHERE id = ${f}`;
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok" });
    const [{ at }] = await sql<{ at: Date }[]>`UPDATE knowledge_sources SET last_ingested_at = now() - interval '30 hours' WHERE id = ${f} RETURNING last_ingested_at AS at`;
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing", params: { source: "Più cercati", lastReadAt: at!.toISOString(), keepDays: FEED_KEEP_DAYS }, fix: { page: "knowledge", id: f } });
    await sql`UPDATE knowledge_sources SET last_ingested_at = NULL, created_at = now() - interval '2 days' WHERE id = ${f}`;
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing", params: { lastReadAt: null } });
    await setSourceStatus(sql, tenantId, f, "succeeded");
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok" });

    // Fixed: the English question rewritten as one the sources answer.
    await admin("PATCH", `/assistants/${a.id}`, { texts: { en: { suggestions: ["Iscrizione all'asilo nido"] }, ru: { suggestions: ["Вопрос без ответа"] } } });
    await drain();
    expect(await itemIn(w.id, "suggestions_quotes")).toMatchObject({ state: "ok", params: { languages: ["it", "en"] } });
    expect(await itemIn(w.id, "suggestions_answered")).toMatchObject({ reason: "no_answer", params: { lines: [{ language: "it", texts: ["Una domanda senza risposta nelle fonti"] }] } });
  });
});
