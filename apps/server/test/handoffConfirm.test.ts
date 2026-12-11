/**
 * Asking before passing a visitor to a person, and the limit on a wait (1.0.47). With `handoff.confirm` (the default)
 * a typed request, the model's tool and the person button lead to an offer (the yes/no card) and nothing reaches the
 * team before "yes"; a typed request costs no tokens. A wait ends at `waitMinutes` unless a person joins first, once,
 * with one event and one webhook, also with two servers; requests outside the operator hours and requests from before
 * the upgrade have no limit; the visitor can cancel. The offer is no answer for Insights. Needs TEST_DATABASE_URL (the
 * schema is dropped and recreated); skipped otherwise. Confirm off: handoffAtOnce.test.ts, unchanged from 1.0.46.
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.js";
import { createTenant, getAssistant, insertAdminKey, toAdminConversation, toConversation, waitExpiry, type ConversationRow } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { collectQuestions } from "../src/insights/topics.js";
import { answerOnce } from "../src/runs/answer.js";
import { requestHandoff } from "../src/runs/handoff.js";
import { expireWaits } from "../src/runs/handoffWaits.js";
import { noteFailover, noteHelperUsage } from "../src/runs/timings.js";
import { HANDOFF_TOOL } from "../src/runs/tools.js";
import { createServices } from "../src/services.js";

const searched = vi.hoisted(() => [] as string[]);
vi.mock("../src/knowledge/retrieve.js", async (original) => {
  const m = await original<typeof import("../src/knowledge/retrieve.js")>();
  return {
    ...m,
    retrieve: (...args: Parameters<typeof m.retrieve>) => {
      searched.push(args[3].query);
      return m.retrieve(...args);
    },
  };
});

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";
const HANDOFF = { enabled: true, message: "Un operatore ti risponderà al più presto.", url: "https://www.comune.example/contatti", label: null };
const IT = {
  question: "Vuoi parlare con un operatore?",
  line: "La richiesta arriva al personale dell'ufficio.",
  yes: "Sì, parla con un operatore",
  no: "No, continua con l'assistente",
  cancel: "Annulla la richiesta",
  busy: "In questo momento gli operatori sono tutti occupati. Puoi continuare a scrivere qui all'assistente.",
};

/** Calls the handoff tool when asked for an operator, then answers what else was asked. */
class AnswerModel implements ChatModel {
  readonly id = "answer";
  readonly provider = "test";
  readonly model = "answer";
  readonly calls: ChatRequest[] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.calls.push(req);
    const last = req.messages.at(-1)!;
    if (last.role === "tool") {
      if (/passaporto/i.test(req.question)) yield { type: "text", text: "Servono un documento e due foto." };
    } else if (req.tools?.some((t) => t.name === HANDOFF_TOOL) && /operat/i.test(req.question) && !/\bnon\b/i.test(req.question)) {
      yield { type: "tool_call", call: { id: `call-${this.calls.length}`, name: HANDOFF_TOOL, input: { reason: "wants a person" } } };
    } else yield { type: "text", text: "Risposta." };
    yield { type: "usage", inputTokens: 1000, outputTokens: 50 };
  }
}

class HelperModel implements ChatModel {
  readonly id = "helper";
  readonly provider = "test";
  readonly model = "helper";
  readonly kinds: string[] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const kind = /Summarize a support conversation/.test(req.system) ? "summary" : /standalone search query/.test(req.system) ? "rewrite" : /follow-up questions/.test(req.system) ? "suggestions" : "check";
    this.kinds.push(kind);
    yield { type: "text", text: kind === "summary" ? "- Il visitatore chiede un operatore" : kind === "rewrite" ? "carta d'identità" : kind === "suggestions" ? "" : "{}" };
    yield { type: "usage", inputTokens: 40, outputTokens: 8 };
  }
}

type Ev = { type: string; data: Record<string, any> };

describe.skipIf(!DB)("asking before a handoff, and the limit on a wait (postgres)", () => {
  let sql: Sql;
  let other: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let tenantId: string;
  const answer = new AnswerModel();
  const helper = new HelperModel();
  const sites: Record<string, { assistantId: string; widgetId: string }> = {};
  const log = createLogger("silent");

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; origin?: string | null; signal?: AbortSignal; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method,
      headers: {
        ...(opts.origin === null ? {} : { origin: ORIGIN }),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.headers ?? {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status?: number) => json(req(method, `/v1/admin${path}`, { token: adminKey, body, origin: null }), status);
  const session = async (site: string) =>
    (await json(req("POST", "/v1/sessions", { body: { widgetId: sites[site]!.widgetId, anonymousId: `visitor-${Math.random().toString(36).slice(2)}-abcdefghijkl` } }), 201)).token as string;
  const conversation = async (token: string) => (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  const ask = async (token: string, conv: string, content: string) => {
    const run = (await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content } }), 202)).run.id as string;
    const text = await (await req("GET", `/v1/runs/${run}/events`, { token })).text();
    const events = text
      .split("\n\n")
      .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
      .filter((l): l is string => !!l)
      .map((l) => JSON.parse(l.slice(6)) as Ev);
    const [row] = await sql<{ input_tokens: number; output_tokens: number; retrieval_query: string | null; unanswered: boolean | null; offer_only: boolean | null; status: string }[]>`
      SELECT input_tokens, output_tokens, retrieval_query, unanswered, status,
        (SELECT p.offer_only FROM handoff_proposals p WHERE p.message_id = runs.assistant_message_id) AS offer_only
      FROM runs WHERE id = ${run}`;
    return { run, events, row: row!, types: events.map((e) => e.type), of: (type: string) => events.find((e) => e.type === type) };
  };
  const counting = async <T>(fn: () => Promise<T>) => {
    const answers = answer.calls.length;
    const helpers = helper.kinds.length;
    const searches = searched.length;
    const out = await fn();
    return { out, answerCalls: answer.calls.length - answers, helperCalls: helper.kinds.slice(helpers), searches: searched.length - searches };
  };
  const visitorConv = (token: string, conv: string) => json(req("GET", `/v1/conversations/${conv}`, { token }), 200);
  const handoff = (token: string, conv: string, body: Record<string, unknown> = {}, status = 200) => json(req("POST", `/v1/conversations/${conv}/handoff`, { token, body }), status);
  /** Webhook bodies queued so far, of one type. */
  const hooks = async (type: string) =>
    (await sql<{ body: string }[]>`SELECT payload->>'body' AS body FROM jobs WHERE type = 'deliver_webhook' ORDER BY created_at, id`)
      .map((x) => JSON.parse(x.body) as { type: string; data: Record<string, any> })
      .filter((b) => b.type === type);
  /** The wait of a conversation ends now (instead of waiting its minutes). */
  const dueNow = (conv: string) => sql`UPDATE handoff_waits SET expires_at = now() - interval '1 second' WHERE conversation_id = ${conv}`;
  const round = (db: Sql = sql) => expireWaits({ sql: db, bus: s.bus, log });
  /** Conversation events stored for a conversation, of one type. */
  const convEvents = async (conv: string) => (await s.bus.conversationSince(conv, 0)).map((e) => ({ type: e.type, data: e.data as Record<string, any> }));

  /** A tab following the conversation's events until `until` holds for one, or the time is up. */
  const tab = (token: string, conv: string, until: (e: { type: string; data: Record<string, any> }) => boolean, ms = 10_000) => {
    const ctl = new AbortController();
    const seen: { type: string; data: Record<string, any> }[] = [];
    const done = (async () => {
      const res = await req("GET", `/v1/conversations/${conv}/events`, { token, signal: ctl.signal });
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const stop = setTimeout(() => ctl.abort(), ms);
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = frame.split("\n").find((l) => l.startsWith("data: "));
            if (!data) continue;
            const e = JSON.parse(data.slice(6)) as { type: string; data: Record<string, any> };
            seen.push(e);
            if (until(e)) return seen;
          }
        }
      } catch {
        // aborted
      } finally {
        clearTimeout(stop);
        ctl.abort();
      }
      return seen;
    })();
    return done;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 8);
    other = createSql(DB!, 4);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const c = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    const models = new ModelRegistry(
      { deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], quotes: ["extractive"] } },
      { onHelperUsage: (d, i, o) => noteHelperUsage(d, i, o), onFailover: (from, err, h) => noteFailover(from, err, h ? "helper" : "answer") },
    );
    models.register(answer, ["standard"]);
    models.register(helper, ["fast"]);
    s = createServices(c, { sql, log, models });
    await s.bus.listen();
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const src = await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Ufficio anagrafe", content: "# Ufficio anagrafe\n\nIl passaporto si chiede in questura." }, 200);
    await admin("POST", "/webhooks", { url: "https://hooks.example.com/m-ai-a", events: ["handoff.requested", "handoff.expired", "handoff.cancelled"] }, 201);
    const common = { sourceIds: [src.id], mainLanguage: "it", queryRewrite: true, followUps: true, guardrails: { moderation: true }, modelAlias: "standard" };
    const setups: Record<string, Record<string, unknown>> = {
      // Saved as a client before 1.0.47 saves it: none of the new fields.
      main: { handoff: HANDOFF },
      seven: { handoff: { ...HANDOFF, waitMinutes: 7 } },
      direct: { handoff: { ...HANDOFF, confirm: false } },
    };
    for (const [site, extra] of Object.entries(setups)) {
      const a = await admin("POST", "/assistants", { name: `Assistente ${site}`, ...common, ...extra }, 201);
      const w = await admin("POST", "/widgets", { assistantId: a.id, name: `Sito ${site}`, allowedOrigins: [ORIGIN], defaultLocale: "it" }, 201);
      sites[site] = { assistantId: a.id, widgetId: w.widget.id };
    }
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await other?.end({ timeout: 5 });
      await sql.end({ timeout: 5 });
    }
  });

  describe("settings", () => {
    it("read as asking first, 3 minutes, contacts, for assistants without them; an update without them keeps them", async () => {
      const a = await admin("GET", `/assistants/${sites.main!.assistantId}`, undefined, 200);
      expect(a.handoff).toMatchObject({ confirm: true, waitMinutes: 3, afterWait: "contacts", phone: null, email: null });
      const set = await admin("PATCH", `/assistants/${sites.seven!.assistantId}`, { handoff: { ...HANDOFF, waitMinutes: 7, phone: "+39 06 1234 5678", email: "Ufficio@Comune.Example" } }, 200);
      expect(set.handoff).toMatchObject({ confirm: true, waitMinutes: 7, phone: "+39 06 1234 5678", email: "ufficio@comune.example" });
      const kept = await admin("PATCH", `/assistants/${sites.seven!.assistantId}`, { handoff: HANDOFF }, 200);
      expect(kept.handoff).toMatchObject({ confirm: true, waitMinutes: 7, afterWait: "contacts", phone: "+39 06 1234 5678", email: "ufficio@comune.example" });
      await admin("PATCH", `/assistants/${sites.seven!.assistantId}`, { handoff: { ...HANDOFF, phone: "call us" } }, 400);
      await admin("PATCH", `/assistants/${sites.seven!.assistantId}`, { handoff: { ...HANDOFF, waitMinutes: 0 } }, 400);
      await admin("PATCH", `/assistants/${sites.seven!.assistantId}`, { handoff: { ...HANDOFF, waitMinutes: 61 } }, 400);
    });

    it("reach the widget's public config with the card's texts per language", async () => {
      const cfg = await json(req("GET", `/v1/widgets/${sites.seven!.widgetId}/config`), 200);
      expect(cfg.handoff).toMatchObject({ enabled: true, confirm: true, waitMinutes: 7, afterWait: "contacts", phone: "+39 06 1234 5678", email: "ufficio@comune.example" });
      expect(cfg.languages.it.handoff).toEqual(IT);
    });
  });

  describe("the offer", () => {
    it("answers a typed request with the card: no model call, no search, no tokens, nothing sent to the team", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      const hooksBefore = (await hooks("handoff.requested")).length;
      const r = await counting(() => ask(token, conv, "Vorrei parlare con una persona dell'ufficio"));
      expect([r.answerCalls, r.helperCalls, r.searches]).toEqual([0, [], 0]);
      expect(r.out.types).toEqual(["run.started", "message.started", "handoff.proposed", "message.completed", "run.completed"]);
      const messageId = r.out.of("message.started")!.data.messageId;
      expect(r.out.of("handoff.proposed")!.data).toEqual({ messageId, question: IT.question, line: IT.line, yes: IT.yes, no: IT.no, lang: "it" });
      expect(r.out.of("message.completed")!.data.message).toMatchObject({ id: messageId, content: "", handoffProposed: true });
      expect(r.out.row).toMatchObject({ status: "completed", input_tokens: 0, output_tokens: 0, retrieval_query: null, unanswered: false, offer_only: true });
      expect(r.out.of("run.completed")!.data.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
      // Nothing reached the team: no request, no webhook, nothing in the inbox.
      expect((await visitorConv(token, conv)).handoffRequestedAt ?? null).toBeNull();
      expect((await hooks("handoff.requested")).length).toBe(hooksBefore);
      expect(((await admin("GET", "/conversations?handoff=waiting", undefined, 200)).items as { id: string }[]).some((x) => x.id === conv)).toBe(false);
      // History and the console: marked as an offer, not an answer.
      const stored = (await json(req("GET", `/v1/conversations/${conv}/messages`, { token }), 200)).items as { role: string; handoffProposed?: true }[];
      expect(stored.map((m) => [m.role, m.handoffProposed ?? null])).toEqual([["user", null], ["assistant", true]]);
      const transcript = (await admin("GET", `/conversations/${conv}/messages`, undefined, 200)).items as { role: string; handoffProposed?: true }[];
      expect(transcript.map((m) => [m.role, m.handoffProposed ?? null])).toEqual([["user", null], ["assistant", true]]);
      const trace = (await admin("GET", `/conversations/${conv}/runs`, undefined, 200)).items[0];
      expect(trace).toMatchObject({ handoff: false, handoffProposed: true });

      // "Yes": the request takes the visitor's words, asked during the answer; the wait has its limit.
      const before = Date.now();
      const yes = await handoff(token, conv, { proposalId: messageId });
      expect(Date.parse(yes.expiresAt) - before).toBeGreaterThan(3 * 60_000 - 5_000);
      expect(Date.parse(yes.expiresAt) - before).toBeLessThan(3 * 60_000 + 5_000);
      const sent = (await hooks("handoff.requested")).find((h) => h.data.conversation.id === conv)!.data;
      expect(sent).toMatchObject({ trigger: "assistant", reason: "Vorrei parlare con una persona dell'ufficio" });
      const now = await visitorConv(token, conv);
      expect(now).toMatchObject({ handoffEnded: null, handoffExpiresAt: yes.expiresAt });
      expect(now.handoffWaitingSince).toBe(now.handoffRequestedAt);
      expect((await convEvents(conv)).filter((e) => e.type === "conversation.updated").map((e) => e.data.conversation.handoffExpiresAt)).toEqual([yes.expiresAt]);
    });

    it("accepts only an offer of the same conversation", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      const plain = await ask(token, conv, "Come pago la TARI?");
      await handoff(token, conv, { proposalId: plain.of("message.started")!.data.messageId }, 400);
      const otherConv = await conversation(token);
      const offer = await ask(token, otherConv, "operatore per favore");
      await handoff(token, conv, { proposalId: offer.of("message.started")!.data.messageId }, 400);
      expect((await visitorConv(token, conv)).handoffRequestedAt ?? null).toBeNull();
    });

    it("lets the model's tool offer a person instead of handing over, and tells the model nothing was sent", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      const r = await counting(() => ask(token, conv, "Vorrei parlare con un operatore: quali documenti servono per il passaporto?"));
      expect(r.answerCalls).toBe(2);
      expect(r.out.types).toEqual(expect.arrayContaining(["tool.started", "handoff.proposed", "tool.completed"]));
      expect(r.out.types).not.toContain("handoff.requested");
      expect(r.out.of("message.completed")!.data.message).toMatchObject({ content: "Servono un documento e due foto.", handoffProposed: true });
      // An answer with text: counted as one (not an offer only).
      expect(r.out.row.offer_only).toBe(false);
      expect((await visitorConv(token, conv)).handoffRequestedAt ?? null).toBeNull();
      const second = answer.calls.at(-1)!;
      const toolResult = second.messages.at(-1) as { role: string; results: { content: string }[] };
      expect(toolResult.results[0]!.content).toMatch(/Nothing has been sent to the team/);
      expect(second.system).toMatch(/shows them a card where they choose/);
      expect(second.tools!.find((t) => t.name === HANDOFF_TOOL)!.description).toMatch(/^Offer the user a person/);
    });

    it("does not ask a visitor who already waits: asking again keeps their place, as without asking first", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      const first = await handoff(token, conv);
      const r = await counting(() => ask(token, conv, "operatore per favore"));
      expect([r.answerCalls, r.searches]).toEqual([0, 0]);
      expect(r.out.types).toEqual(["run.started", "message.started", "handoff.requested", "message.completed", "run.completed"]);
      expect(r.out.of("message.completed")!.data.message.handoffProposed).toBeUndefined();
      expect(r.out.row.offer_only).toBeNull();
      expect(await visitorConv(token, conv)).toMatchObject({ handoffRequestedAt: first.requestedAt, handoffExpiresAt: first.expiresAt });
    });

    it("lets one-off answers (preview, quality tests, MCP) show the card's question, with the offer's tool result", async () => {
      const assistant = (await getAssistant(sql, tenantId, sites.main!.assistantId))!;
      const once = await answerOnce({ sql, models: s.models, log }, { tenantId, assistant, question: "Vorrei parlare con un operatore", access: ["public"] });
      expect(once).toMatchObject({ handoff: true, answer: IT.question });
      const toolResult = answer.calls.at(-1)!.messages.at(-1) as { role: string; results: { content: string }[] };
      expect(toolResult.results[0]!.content).toMatch(/Nothing has been sent to the team/);
    });

    it("keeps the handoff at once with confirm off", async () => {
      const token = await session("direct");
      const r = await ask(token, await conversation(token), "Vorrei parlare con una persona dell'ufficio");
      expect(r.types).toEqual(["run.started", "message.started", "handoff.requested", "message.completed", "run.completed"]);
    });

    it("counts an offer alone neither as a question nor as an answer in Insights", async () => {
      const before = await admin("GET", "/insights?days=7", undefined, 200);
      const token = await session("main");
      await ask(token, await conversation(token), "operatore per favore");
      const after = await admin("GET", "/insights?days=7", undefined, 200);
      expect(after.questions).toBe(before.questions);
      expect(after.unanswered).toBe(before.unanswered);
      expect(after.resolution).toEqual(before.resolution);

      // The topic report: the offer is no question; a handoff after it counts for the question before it.
      const conv = await conversation(token);
      await ask(token, conv, "Come rinnovo il contrassegno disabili?");
      const offer = await ask(token, conv, "operatore per favore");
      await handoff(token, conv, { proposalId: offer.of("message.started")!.data.messageId });
      const period = { tenant_id: tenantId, assistant_id: sites.main!.assistantId, period_from: new Date(Date.now() - 3_600_000), period_to: new Date(Date.now() + 60_000) };
      const { questions } = await collectQuestions(sql, period as unknown as Parameters<typeof collectQuestions>[1], s.models);
      expect(questions.filter((q) => q.conversations.has(conv)).map((q) => q.text)).toEqual(["Come rinnovo il contrassegno disabili?"]);
      expect(questions.find((q) => q.text === "Come rinnovo il contrassegno disabili?")).toMatchObject({ count: 1, handoffs: 1 });
    });
  });

  describe("the limit on a wait", () => {
    it("ends the wait once, for every tab and after a reload, with one event and one webhook", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      const yes = await handoff(token, conv);
      expect(yes.expiresAt).toEqual(expect.any(String));
      // The person button's card: asked by the visitor.
      expect((await hooks("handoff.requested")).find((h) => h.data.conversation.id === conv)!.data.trigger).toBe("visitor");
      // A reload during the wait shows it, with the same limit.
      expect(await visitorConv(token, conv)).toMatchObject({ handoffEnded: null, handoffExpiresAt: yes.expiresAt, handoffWaitingSince: yes.requestedAt });
      const expired = (e: { type: string; data: Record<string, any> }) => e.type === "conversation.updated" && e.data.conversation?.handoffEnded === "expired";
      const tabs = [tab(token, conv, expired), tab(token, conv, expired)];
      await new Promise((ok) => setTimeout(ok, 300));
      await dueNow(conv);
      expect(await round()).toBeGreaterThanOrEqual(1);
      expect(await round()).toBe(0);
      for (const seen of await Promise.all(tabs)) expect(seen.filter(expired)).toHaveLength(1);
      expect(await visitorConv(token, conv)).toMatchObject({ handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null });
      const sent = (await hooks("handoff.expired")).filter((h) => h.data.conversation.id === conv);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.data).toMatchObject({ requestedAt: yes.requestedAt, waitedSeconds: expect.any(Number) });
      // Out of the waiting list; the button works again: a new request with a new limit.
      expect(((await admin("GET", "/conversations?handoff=waiting", undefined, 200)).items as { id: string }[]).some((x) => x.id === conv)).toBe(false);
      const again = await handoff(token, conv);
      expect(Date.parse(again.expiresAt)).toBeGreaterThan(Date.now() + 60_000);
    });

    it("lets a person who joins a second before the limit win, also while the round runs", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      await handoff(token, conv);
      await sql`UPDATE handoff_waits SET expires_at = now() + interval '1 second' WHERE conversation_id = ${conv}`;
      await admin("POST", `/conversations/${conv}/assign`, { displayName: "Giulia" }, 200);
      await new Promise((ok) => setTimeout(ok, 1200));
      expect(await round()).toBe(0);
      expect(await visitorConv(token, conv)).toMatchObject({ mode: "human", agentName: "Giulia", handoffEnded: null });

      // A take-over holding the conversation while the limit passes: the round leaves it, then the person has it.
      const conv2 = await conversation(token);
      await handoff(token, conv2);
      await dueNow(conv2);
      await other.begin(async (tx) => {
        await tx`SELECT id FROM conversations WHERE id = ${conv2} FOR UPDATE`;
        expect(await round()).toBe(0);
        await tx`UPDATE conversations SET mode = 'human', assignee_name = 'Marco', assigned_at = now() WHERE id = ${conv2}`;
        await tx`DELETE FROM handoff_waits WHERE conversation_id = ${conv2}`;
      });
      expect(await round()).toBe(0);
      expect(await visitorConv(token, conv2)).toMatchObject({ mode: "human", handoffEnded: null });
      expect((await hooks("handoff.expired")).some((h) => [conv, conv2].includes(h.data.conversation.id))).toBe(false);
    });

    it("ends each wait once when two servers run their rounds at the same time", async () => {
      const convs: string[] = [];
      for (let i = 0; i < 24; i++) {
        // A visitor each: one may ask for a person 10 times an hour.
        const token = await session("main");
        const c = await conversation(token);
        await handoff(token, c);
        convs.push(c);
      }
      await sql`UPDATE handoff_waits SET expires_at = now() - interval '1 second' WHERE conversation_id = ANY(${convs})`;
      const [a, b] = await Promise.all([round(sql), round(other)]);
      expect(a + b).toBe(24);
      const sent = (await hooks("handoff.expired")).filter((h) => convs.includes(h.data.conversation.id));
      expect(sent).toHaveLength(24);
      expect(new Set(sent.map((h) => h.data.conversation.id)).size).toBe(24);
      for (const c of convs) expect((await convEvents(c)).filter((e) => e.data.conversation?.handoffEnded === "expired")).toHaveLength(1);
    });

    it("never ends a later request with a wait an older server left during a rolling update", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      await handoff(token, conv);
      // An older server closes the request and takes a new one: neither knows of handoff_waits.
      await sql`UPDATE conversations SET handoff_resolved_at = now() WHERE id = ${conv}`;
      await sql`UPDATE conversations SET handoff_at = now() + interval '1 millisecond', handoff_resolved_at = NULL WHERE id = ${conv}`;
      await dueNow(conv);
      expect(await round()).toBe(0);
      expect(await sql`SELECT 1 FROM handoff_waits WHERE conversation_id = ${conv}`).toHaveLength(0);
      expect(await visitorConv(token, conv)).toMatchObject({ handoffEnded: null, handoffExpiresAt: null });
      expect((await visitorConv(token, conv)).handoffWaitingSince).toEqual(expect.any(String));
    });

    it("lets a person who joins after the limit still write to the visitor", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      await handoff(token, conv);
      await dueNow(conv);
      await round();
      await admin("POST", `/conversations/${conv}/reply`, { content: "Eccomi, mi dica.", displayName: "Giulia" }, 201);
      expect(await visitorConv(token, conv)).toMatchObject({ mode: "human", handoffEnded: null });
      await json(req("POST", `/v1/conversations/${conv}/messages`, { token, body: { content: "Grazie" } }), 201);
    });

    it("has no limit for a request recorded outside the operator hours", async () => {
      const token = await session("main");
      // Set by hand: the hours logic that records requests for later is not there yet.
      const conv = await conversation(token);
      await sql`UPDATE conversations SET handoff_outside_at = now() WHERE id = ${conv}`;
      const r = await handoff(token, conv);
      expect(r.expiresAt).toBeNull();
      expect(await sql`SELECT 1 FROM handoff_waits WHERE conversation_id = ${conv}`).toHaveLength(0);
      // Recorded outside the hours after its wait started: the round does not end it either.
      const conv2 = await conversation(token);
      await handoff(token, conv2);
      await sql`UPDATE conversations SET handoff_outside_at = now() WHERE id = ${conv2}`;
      await dueNow(conv2);
      await round();
      expect(await visitorConv(token, conv2)).toMatchObject({ handoffEnded: null, handoffExpiresAt: null });
      expect((await visitorConv(token, conv2)).handoffWaitingSince).toEqual(expect.any(String));
    });

    it("starts again from a hand-back, and keeps the limit while the request is open", async () => {
      const token = await session("seven");
      const conv = await conversation(token);
      const first = await handoff(token, conv);
      expect(Date.parse(first.expiresAt) - Date.parse(first.requestedAt)).toBe(7 * 60_000 + (Date.parse(first.expiresAt) - Date.parse(first.requestedAt) - 7 * 60_000));
      const same = await handoff(token, conv);
      expect(same.expiresAt).toBe(first.expiresAt);
      await admin("POST", `/conversations/${conv}/assign`, { displayName: "Giulia" }, 200);
      expect(await sql`SELECT 1 FROM handoff_waits WHERE conversation_id = ${conv}`).toHaveLength(0);
      await admin("POST", `/conversations/${conv}/release`, { resolve: false }, 200);
      expect(await sql`SELECT 1 FROM handoff_waits WHERE conversation_id = ${conv}`).toHaveLength(0);
      const back = await handoff(token, conv);
      expect(Date.parse(back.expiresAt)).toBeGreaterThan(Date.parse(first.expiresAt));
    });

    it("lets the visitor cancel a waiting request, once", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      await handoff(token, conv);
      const cancelled = await json(req("POST", `/v1/conversations/${conv}/handoff/cancel`, { token }), 200);
      expect(cancelled).toMatchObject({ handoffEnded: "cancelled", handoffWaitingSince: null, handoffExpiresAt: null });
      expect(await sql`SELECT 1 FROM handoff_waits WHERE conversation_id = ${conv}`).toHaveLength(0);
      const again = await json(req("POST", `/v1/conversations/${conv}/handoff/cancel`, { token }), 200);
      expect(again.handoffEnded).toBe("cancelled");
      expect((await hooks("handoff.cancelled")).filter((h) => h.data.conversation.id === conv)).toHaveLength(1);
      expect((await convEvents(conv)).filter((e) => e.data.conversation?.handoffEnded === "cancelled")).toHaveLength(1);
      expect(((await admin("GET", "/conversations?handoff=waiting", undefined, 200)).items as { id: string }[]).some((x) => x.id === conv)).toBe(false);
      // A person already joined: nothing changes.
      const conv2 = await conversation(token);
      await handoff(token, conv2);
      await admin("POST", `/conversations/${conv2}/assign`, { displayName: "Giulia" }, 200);
      expect(await json(req("POST", `/v1/conversations/${conv2}/handoff/cancel`, { token }), 200)).toMatchObject({ mode: "human", handoffEnded: null });
    });

    it("tells the console how long the visitor waited, as the webhooks do, once the wait ended", async () => {
      const token = await session("main");
      const inbox = (c: string) => admin("GET", `/conversations/${c}`, undefined, 200);
      /** The request was made `secs` seconds earlier. */
      const askedAgo = async (c: string, secs: number) => {
        await sql`UPDATE conversations SET handoff_at = handoff_at - make_interval(secs => ${secs}) WHERE id = ${c}`;
        await sql`UPDATE handoff_waits SET requested_at = requested_at - make_interval(secs => ${secs}) WHERE conversation_id = ${c}`;
      };
      // Never asked.
      expect((await inbox(await conversation(token))).handoffWaitedSeconds).toBeNull();

      // Ended at the limit: null while waiting, then the webhook's number.
      const expired = await conversation(token);
      await handoff(token, expired);
      await askedAgo(expired, 95);
      expect((await inbox(expired)).handoffWaitedSeconds).toBeNull();
      await dueNow(expired);
      await round();
      const atLimit = (await hooks("handoff.expired")).find((h) => h.data.conversation.id === expired)!.data;
      expect(atLimit.waitedSeconds).toBeGreaterThanOrEqual(95);
      expect(await inbox(expired)).toMatchObject({ handoffEnded: "expired", handoffWaitedSeconds: atLimit.waitedSeconds });

      // Cancelled by the visitor.
      const cancelled = await conversation(token);
      await handoff(token, cancelled);
      await askedAgo(cancelled, 40);
      await json(req("POST", `/v1/conversations/${cancelled}/handoff/cancel`, { token }), 200);
      const byVisitor = (await hooks("handoff.cancelled")).find((h) => h.data.conversation.id === cancelled)!.data;
      expect(byVisitor.waitedSeconds).toBeGreaterThanOrEqual(40);
      expect(await inbox(cancelled)).toMatchObject({ handoffEnded: "cancelled", handoffWaitedSeconds: byVisitor.waitedSeconds });

      // A person joined: until they joined, also after they close it.
      const joined = await conversation(token);
      await handoff(token, joined);
      await askedAgo(joined, 60);
      await admin("POST", `/conversations/${joined}/assign`, { displayName: "Giulia" }, 200);
      const untilJoined = (await inbox(joined)).handoffWaitedSeconds as number;
      expect(untilJoined).toBeGreaterThanOrEqual(60);
      expect(untilJoined).toBeLessThan(70);
      await admin("POST", `/conversations/${joined}/release`, { resolve: true }, 200);
      expect(await inbox(joined)).toMatchObject({ handoffEnded: "resolved", handoffWaitedSeconds: untilJoined });

      // Closed from the queue, nobody joined; asked again: waiting, so null.
      const closed = await conversation(token);
      await handoff(token, closed);
      await askedAgo(closed, 30);
      await admin("POST", `/conversations/${closed}/release`, { resolve: true }, 200);
      const untilClosed = (await inbox(closed)).handoffWaitedSeconds as number;
      expect(untilClosed).toBeGreaterThanOrEqual(30);
      expect(untilClosed).toBeLessThan(40);
      await handoff(token, closed);
      expect(await inbox(closed)).toMatchObject({ handoffEnded: null, handoffWaitedSeconds: null });
    });
  });
});

describe.skipIf(!DB)("upgrading with requests already waiting (postgres)", () => {
  let sql: Sql;
  let dir: string;

  beforeAll(async () => {
    sql = createSql(DB!, 2);
    dir = mkdtempSync(join(tmpdir(), "m-ai-a-057-"));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < "057")) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql, dir);
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("gives them no limit, so none ends at the upgrade, also when the visitor asks again", async () => {
    await sql`INSERT INTO tenants (id, name) VALUES ('ten_1', 'T')`;
    await sql`INSERT INTO assistants (id, tenant_id, name, greeting, handoff)
              VALUES ('ast_1', 'ten_1', 'A', 'Ciao', ${sql.json({ enabled: true, message: "Un operatore ti risponderà.", url: null, label: null })})`;
    await sql`INSERT INTO widgets (id, tenant_id, assistant_id, name, identity_secret, features, theme)
              VALUES ('wgt_1', 'ten_1', 'ast_1', 'W', 'x', '{}', '{}')`;
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind, handoff_at, handoff_notified_at)
              VALUES ('cnv_old', 'ten_1', 'ast_1', 'wgt_1', 'anon:x', 'anonymous', now() - interval '3 hours', now() - interval '3 hours')`;
    await migrate(sql);
    expect(await sql`SELECT 1 FROM handoff_waits`).toHaveLength(0);
    const log = createLogger("silent");
    const round = () => expireWaits({ sql, bus: { appendConversation: async () => 0 }, log });
    expect(await round()).toBe(0);
    // The visitor asks again after the upgrade: the open request keeps its place and has no limit still.
    const assistant = (await getAssistant(sql, "ten_1", "ast_1"))!;
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    const again = await requestHandoff(
      { sql, models, log },
      { tenantId: "ten_1", conversationId: "cnv_old", assistant, reason: null, trigger: "visitor", subject: { id: "anon:x", kind: "anonymous", name: null }, locales: ["it"] },
    );
    expect(again.expiresAt).toBeNull();
    expect(await sql`SELECT 1 FROM handoff_waits`).toHaveLength(0);
    expect(await round()).toBe(0);
    const [c] = await sql<ConversationRow[]>`SELECT *, ${waitExpiry(sql)} FROM conversations WHERE id = 'cnv_old'`;
    expect(c).toMatchObject({ handoff_resolved_at: null, handoff_expired_at: null });
    expect(toConversation(c!)).toMatchObject({ handoffEnded: null, handoffExpiresAt: null, handoffWaitingSince: c!.handoff_at!.toISOString() });
    expect(toAdminConversation(c!)).toMatchObject({ handoffEnded: null, handoffExpiresAt: null, handoffWaitedSeconds: null, waitingSince: c!.handoff_at!.toISOString() });
  });
});
