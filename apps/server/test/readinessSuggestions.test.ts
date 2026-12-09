/**
 * The readiness items for suggested questions (1.0.43, plan row 44): a typed question with no answer in the sources
 * (`suggestions_answered`), a feed failing for more than a day (`suggestions_feed`), and a language left without
 * suggested questions while answers are only quotes (`suggestions_quotes`). The API part runs against Postgres
 * (TEST_DATABASE_URL; the schema is dropped and recreated).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadinessItem } from "@m-ai-a/protocol";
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
import { evaluate, FEED_EXPIRY_WARNING_HOURS, FEED_FAILING_HOURS, type ReadinessContext, type ReadinessFeed, type ReadinessSuggestionList } from "../src/readiness/checks.js";
import { feedOf, suggestionLists } from "../src/readiness/readiness.js";
import { createServices } from "../src/services.js";
import { checkSuggestionsJob } from "../src/suggestions/check.js";
import { FEED_KEEP_DAYS, FEED_SYNC_HOURS } from "../src/suggestions/feed.js";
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
      paused: null,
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
/** One language's list: typed questions with what the check found, what each mode shows, and how many are not checked. */
const list = (language: string, typed: [string, boolean | null][], model: string[] = [], quotes: string[] = [], unchecked = 0): ReadinessSuggestionList => ({
  language,
  typed: typed.map(([text, answered]) => ({ text, answered })),
  model,
  quotes,
  unchecked,
});
const HOUR = 3_600_000;
const READ = new Date("2026-12-01T08:00:00Z");
const feed = (failingHours: number | null, lastReadAt: Date | null = READ, itemsLeftHours: number | null = lastReadAt ? 100 : null, syncHours: number | null = FEED_SYNC_HOURS): ReadinessFeed => ({
  id: "src_feed",
  name: "Più cercati",
  lastReadAt,
  failingHours,
  itemsLeftHours,
  syncHours,
});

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

  it("applies to a widget with typed questions in any of its languages, not only in all of them", () => {
    expect(itemOf(ready([list("it", [["Orari", true]], ["Orari"], ["Orari"]), list("en", [])]), "suggestions_answered")).toMatchObject({ state: "ok", params: { count: 1 } });
  });

  it("not for an assistant without knowledge sources: there is nothing to check its questions on", () => {
    const ctx = { ...ready([list("it", [["Orari", false]], ["Orari"], [])], feed(null)), sources: [] };
    expect(itemOf(ctx, "suggestions_answered")).toBeUndefined();
    expect(itemOf(ctx, "suggestions_quotes")).toBeUndefined();
    // The feed is read all the same.
    expect(itemOf(ctx, "suggestions_feed")).toMatchObject({ state: "ok" });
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

  it("a feed that fails: said once its reads have failed for a day since the first failure; a shorter outage loses nothing", () => {
    expect(itemOf(ready([], feed(FEED_FAILING_HOURS - 1)), "suggestions_feed")).toMatchObject({ state: "ok" });
    // A daily feed whose read failed once is read again a day later: not said before that read has failed too.
    expect(itemOf(ready([], feed(FEED_SYNC_HOURS)), "suggestions_feed")).toMatchObject({ state: "ok" });
    expect(itemOf(ready([], feed(FEED_FAILING_HOURS)), "suggestions_feed")).toMatchObject({
      state: "todo",
      reason: "failing",
      params: { source: "Più cercati", lastReadAt: "2026-12-01T08:00:00.000Z", keepDays: FEED_KEEP_DAYS },
    });
    expect(itemOf(ready([], feed(30, null)), "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing", params: { lastReadAt: null } });
    // Read every 48 hours: one failed read waits 48 hours for the next; said once that one has failed too.
    expect(itemOf(ready([], feed(30, READ, 100, 48)), "suggestions_feed")).toMatchObject({ state: "ok" });
    expect(itemOf(ready([], feed(48, READ, 100, 48)), "suggestions_feed")).toMatchObject({ state: "ok" });
    expect(itemOf(ready([], feed(49, READ, 100, 48)), "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing" });
    // Read more often than daily, or only by hand: a day and an hour.
    for (const syncHours of [6, null]) {
      expect(itemOf(ready([], feed(FEED_FAILING_HOURS - 1, READ, 100, syncHours)), "suggestions_feed")).toMatchObject({ state: "ok" });
      expect(itemOf(ready([], feed(FEED_FAILING_HOURS, READ, 100, syncHours)), "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing" });
    }
    // Only with a feed.
    expect(itemOf(ready([list("it", [["Orari", true]])]), "suggestions_feed")).toBeUndefined();
  });

  it("a feed's items about to stop showing, or gone, whatever its status: a feed synced by hand", () => {
    const until = "2026-12-08T08:00:00.000Z";
    expect(itemOf(ready([], feed(null, READ, FEED_EXPIRY_WARNING_HOURS + 1)), "suggestions_feed")).toMatchObject({ state: "ok" });
    expect(itemOf(ready([], feed(null, READ, FEED_EXPIRY_WARNING_HOURS)), "suggestions_feed")).toMatchObject({
      state: "todo",
      reason: "expiring",
      params: { source: "Più cercati", lastReadAt: "2026-12-01T08:00:00.000Z", until, keepDays: FEED_KEEP_DAYS },
    });
    expect(itemOf(ready([], feed(null, READ, 0)), "suggestions_feed")).toMatchObject({ state: "todo", reason: "expired", params: { until } });
    // Gone comes before failing; failing before about to go.
    expect(itemOf(ready([], feed(FEED_FAILING_HOURS + 200, READ, -10)), "suggestions_feed")).toMatchObject({ reason: "expired" });
    expect(itemOf(ready([], feed(FEED_FAILING_HOURS, READ, 5)), "suggestions_feed")).toMatchObject({ reason: "failing" });
  });

  it("how long a feed has failed: since its first failed read after the last good one; how long its items still show", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    const row = { id: "src_feed", name: "Più cercati", type: "suggestions" as const, failing_since: null, sync_interval_hours: 24 };
    expect(feedOf([{ ...row, status: "succeeded", last_ingested_at: new Date(now - 2 * HOUR) }], "src_feed", now)).toEqual({
      id: "src_feed",
      name: "Più cercati",
      lastReadAt: new Date(now - 2 * HOUR),
      failingHours: null,
      itemsLeftHours: FEED_KEEP_DAYS * 24 - 2,
      syncHours: 24,
    });
    expect(feedOf([{ ...row, status: "succeeded", last_ingested_at: null, sync_interval_hours: 48 }], "src_feed", now)?.syncHours).toBe(48);
    expect(feedOf([{ ...row, status: "failed", last_ingested_at: new Date(now - 40 * HOUR), failing_since: new Date(now - 30 * HOUR) }], "src_feed", now)?.failingHours).toBe(30);
    // Read daily: the read after a day failed a moment ago. Not a day of failures.
    expect(feedOf([{ ...row, status: "failed", last_ingested_at: new Date(now - 25 * HOUR), failing_since: new Date(now - 60_000) }], "src_feed", now)?.failingHours).toBeCloseTo(1 / 60);
    // Being read again (after failures): not counted as failing meanwhile.
    expect(feedOf([{ ...row, status: "running", last_ingested_at: null, failing_since: new Date(now - 48 * HOUR) }], "src_feed", now)?.failingHours).toBeNull();
    expect(feedOf([{ ...row, status: "queued", last_ingested_at: null, failing_since: new Date(now - 48 * HOUR) }], "src_feed", now)?.failingHours).toBeNull();
    // Never read: no items to lose. Read 8 days ago by hand: its items are gone a day.
    expect(feedOf([{ ...row, status: "failed", last_ingested_at: null, failing_since: new Date(now - 72 * HOUR) }], "src_feed", now)).toMatchObject({ failingHours: 72, itemsLeftHours: null });
    expect(feedOf([{ ...row, status: "succeeded", last_ingested_at: new Date(now - 8 * 24 * HOUR) }], "src_feed", now)?.itemsLeftHours).toBe(-24);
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
    // A language whose questions come only from a feed.
    expect(itemOf(ready([list("it", [], ["Iscrizione asilo nido"], [])]), "suggestions_quotes")).toMatchObject({ state: "todo", reason: "none_left", params: { languages: ["it"] } });
  });

  it("before the check has seen them, a language without quotes is not known to have none", () => {
    const waiting = list("en", [["Opening hours", null]], ["Opening hours"], [], 1);
    expect(itemOf(ready([list("it", [["Orari", true]], ["Orari"], ["Orari"]), waiting]), "suggestions_quotes")).toMatchObject({ state: "todo", reason: "not_checked", params: { languages: ["en"] } });
    // A known gap comes first.
    expect(itemOf(ready([list("it", [["Orari", false]], ["Orari"], []), waiting]), "suggestions_quotes")).toMatchObject({ reason: "none_left", params: { languages: ["it"] } });
    // Some not checked, but some ready already: the language keeps questions.
    expect(itemOf(ready([list("it", [["Orari", true], ["Tributi", null]], ["Orari", "Tributi"], ["Orari"], 1)]), "suggestions_quotes")).toMatchObject({ state: "ok" });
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
    const hidden = { ...item("Una domanda nascosta", "it"), hidden: true };
    const lists = suggestionLists(shown, { get: (t) => checked[t] }, [item("Iscrizione asilo nido", "it"), item("Una domanda nuova", "it"), hidden, item("Пропуск", "ru")]);
    expect(lists).toEqual([
      // The new item is not checked yet (the hidden one never shows): not shown in either mode.
      { language: "it", typed: [{ text: "Orari", answered: true }, { text: "Tributi", answered: false }], model: ["Orari", "Tributi", "Iscrizione asilo nido"], quotes: ["Orari", "Iscrizione asilo nido"], unchecked: 1 },
      { language: "en", typed: [{ text: "Opening hours", answered: true }], model: ["Opening hours"], quotes: [], unchecked: 0 },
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
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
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

    // Before the check: not known; while answers are only quotes nothing would show yet (fail closed).
    expect(await itemIn(w.id, "suggestions_answered")).toMatchObject({ state: "todo", reason: "not_checked", params: { count: 3 } });
    expect(await itemIn(w.id, "suggestions_quotes")).toMatchObject({ state: "todo", reason: "not_checked", params: { languages: ["it", "en"] } });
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

    // A feed: fine until its reads have failed for a day, counted from the first failed read since the last good one.
    const f = (await admin("POST", "/sources", { name: "Più cercati", type: "suggestions", url: "https://www.comune.example/api/ricerche_popolari" }, 201)).id;
    await admin("PATCH", `/assistants/${a.id}`, { suggestionSources: { feedSourceId: f, verifiedAnswers: false } });
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok", params: { source: "Più cercati", lastReadAt: null } });
    // Read daily: the read after 30 hours fails a moment ago.
    const [{ at }] = await sql<{ at: Date }[]>`UPDATE knowledge_sources SET last_ingested_at = now() - interval '30 hours' WHERE id = ${f} RETURNING last_ingested_at AS at`;
    await setSourceStatus(sql, tenantId, f, "failed", "HTTP 500");
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok" });
    // Failing for 26 hours: said. Being read again, it is not counted; a later failure keeps when they started.
    await sql`UPDATE knowledge_sources SET failing_since = now() - interval '26 hours' WHERE id = ${f}`;
    await setSourceStatus(sql, tenantId, f, "running");
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok" });
    await setSourceStatus(sql, tenantId, f, "failed", "HTTP 500");
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing", params: { source: "Più cercati", lastReadAt: at!.toISOString(), keepDays: FEED_KEEP_DAYS }, fix: { page: "knowledge", id: f } });
    await sql`UPDATE knowledge_sources SET last_ingested_at = NULL WHERE id = ${f}`;
    await setSourceStatus(sql, tenantId, f, "failed", "HTTP 500");
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing", params: { lastReadAt: null } });
    await setSourceStatus(sql, tenantId, f, "succeeded");
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok" });
    expect((await sql`SELECT failing_since FROM knowledge_sources WHERE id = ${f}`)[0]!.failing_since).toBeNull();
    // Read every 48 hours: one failed read is not said until the next one, 48 hours later, has failed too.
    await admin("PATCH", `/sources/${f}`, { syncIntervalHours: 48 });
    await setSourceStatus(sql, tenantId, f, "failed", "HTTP 500");
    await sql`UPDATE knowledge_sources SET failing_since = now() - interval '30 hours' WHERE id = ${f}`;
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok" });
    await sql`UPDATE knowledge_sources SET failing_since = now() - interval '50 hours' WHERE id = ${f}`;
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "todo", reason: "failing" });
    await setSourceStatus(sql, tenantId, f, "succeeded");
    // Synced only by hand: its items show 7 days after the last good read, whatever its status.
    const [{ gone }] = await sql<{ gone: Date }[]>`
      UPDATE knowledge_sources SET sync_interval_hours = NULL, last_ingested_at = now() - interval '6 days 12 hours' WHERE id = ${f}
      RETURNING last_ingested_at + interval '7 days' AS gone`;
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "todo", reason: "expiring", params: { until: gone!.toISOString(), keepDays: FEED_KEEP_DAYS } });
    await sql`UPDATE knowledge_sources SET last_ingested_at = now() - interval '8 days' WHERE id = ${f}`;
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "todo", reason: "expired" });
    await setSourceStatus(sql, tenantId, f, "succeeded");
    expect(await itemIn(w.id, "suggestions_feed")).toMatchObject({ state: "ok" });

    // Fixed: the English question rewritten as one the sources answer.
    await admin("PATCH", `/assistants/${a.id}`, { texts: { en: { suggestions: ["Iscrizione all'asilo nido"] }, ru: { suggestions: ["Вопрос без ответа"] } } });
    await drain();
    expect(await itemIn(w.id, "suggestions_quotes")).toMatchObject({ state: "ok", params: { languages: ["it", "en"] } });
    expect(await itemIn(w.id, "suggestions_answered")).toMatchObject({ reason: "no_answer", params: { lines: [{ language: "it", texts: ["Una domanda senza risposta nelle fonti"] }] } });
  });

  it("reads the feed's items as the public config does: a language whose suggestions come only from the feed", async () => {
    const site = (await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201)).id;
    await admin("PUT", `/sources/${site}/documents`, { title: "Iscrizione al trasporto scolastico", content: "L'iscrizione al trasporto scolastico si fa online entro luglio." });
    const f = (await admin("POST", "/sources", { name: "Ricercati", type: "suggestions", url: "https://www.comune.example/api/ricercati" }, 201)).id;
    // Items as a read would store them (the address is never reached).
    for (const [n, language, text] of [[1, "it", "Iscrizione al trasporto scolastico"], [2, "en", "School bus enrolment"]] as const) {
      await sql`INSERT INTO suggestion_items (id, tenant_id, origin, source_id, external_id, language, text, rank) VALUES (${`sgi_r${n}`}, ${tenantId}, 'feed', ${f}, ${`node/${n}`}, ${language}, ${text}, ${n})`;
    }
    const a = await admin(
      "POST",
      "/assistants",
      { name: "Trasporti", mainLanguage: "it", sourceIds: [site], texts: { en: { name: "Transport", greeting: "Hello" } }, suggestionSources: { feedSourceId: f, verifiedAnswers: false } },
      201,
    );
    const w = (await admin("POST", "/widgets", { assistantId: a.id, name: "Trasporti", allowedOrigins: [ORIGIN], defaultLocale: "it" }, 201)).widget;
    await drain();
    // No typed question: only the feed's items. The Italian one is answered, the English one is not.
    expect(await itemIn(w.id, "suggestions_answered")).toBeUndefined();
    expect(await itemIn(w.id, "suggestions_quotes")).toMatchObject({ state: "ok", params: { languages: ["it"] } });
    // Once the main texts have suggested questions, the English version lacks them: its only item shows to nobody.
    await admin("PATCH", `/assistants/${a.id}`, { suggestions: ["Orari degli uffici"] });
    await drain();
    const lacking = { state: "todo", reason: "missing", params: { lines: [{ language: "en", texts: ["suggestions"] }] } };
    expect(await itemIn(w.id, "assistant_languages")).toMatchObject(lacking);
    // Answered by the sources, the feed's English item gives the English version suggested questions of its own.
    await admin("PUT", `/sources/${site}/documents`, { title: "School bus enrolment", content: "School bus enrolment is done online by July." });
    await drain();
    expect((await itemIn(w.id, "assistant_languages"))?.params?.lines).toBeUndefined();
    // Hidden by the team, it shows to nobody again.
    await admin("PATCH", `/assistants/${a.id}/suggestions/sgi_r2`, { hidden: true });
    expect(await itemIn(w.id, "assistant_languages")).toMatchObject(lacking);
  });
});
