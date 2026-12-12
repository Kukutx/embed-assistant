/**
 * A message that only asks for a person is handed over at once (1.0.47): no safety check, search or model call, the
 * same handoff as the tool gives, and a run recorded as such. Messages that also ask something, decline a person, come
 * with files or would get the handoff message in another language keep the model's path. The detector needs no
 * database; the runs need TEST_DATABASE_URL (the schema is dropped and recreated) and are skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { asksForPerson, onlyAsksForPerson } from "../src/runs/personRequest.js";
import { noteFailover, noteHelperUsage } from "../src/runs/timings.js";
import { HANDOFF_TOOL } from "../src/runs/tools.js";
import { createServices } from "../src/services.js";

/** Every knowledge search of a run, whoever starts it (the turn's search, a follow-up's, the model's own). */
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

describe("a message that only asks for a person", () => {
  it("is a request with nothing else, in the languages the server has texts for", () => {
    for (const t of [
      "Vorrei parlare con una persona dell'ufficio",
      "vorrei parlare con un operatore",
      "operatore per favore",
      "Buongiorno, vorrei parlare con un operatore umano, grazie.",
      "posso parlare con qualcuno?",
      "mi passi un operatore?",
      "È possibile parlare con un operatore?",
      "I want to talk to a human",
      "Can I speak with someone, please?",
      "operator please",
      "human agent",
      "Quiero hablar con una persona",
      "Je voudrais parler à un conseiller",
      "Est-ce que je peux parler à quelqu’un ?",
      "Je voudrais parler à une personne",
      "Je voudrais parler à une conseillère",
      "Je voudrais parler à une vraie personne",
      "Ich möchte mit einem Mitarbeiter sprechen",
      "Ich möchte mit einer Person sprechen",
      "Quero falar com um atendente",
      "operatore per favore grazie",
      "voglio un operatore",
      "转人工",
      "我要人工客服",
      "你好，请帮我转人工，谢谢",
      "请问可以转人工吗",
      "我要人工服务，麻烦了",
      "可以跟真人聊吗？",
      "オペレーターと話したいです",
      "すみません、担当者に繋いでください",
    ]) expect(onlyAsksForPerson(t), t).toBe(true);
  });

  it("is not one that also asks, says or names something else", () => {
    for (const t of [
      "Vorrei parlare con un operatore: quali documenti servono per il passaporto?",
      "Non funziona, posso parlare con qualcuno?",
      "Quando posso parlare con un operatore?",
      "Come posso parlare con un operatore?",
      "vorrei parlare con un operatore per la TARI",
      "vorrei parlare con un operatore dell'ufficio anagrafe",
      "vorrei parlare con un operatore, il mio numero è [phone]",
      "operatore 3",
      // A negation next to the request says something more ("not now").
      "vorrei parlare con un operatore, non adesso",
      "I want to talk to a human, not now",
      "I want to talk to a human about my order",
      "转人工，护照要什么材料？",
      "人工客服电话是多少",
      "パスポートについて担当者と相談したい",
      // In person or at the counter: a visit, which an answer may need to explain.
      "Posso parlare con qualcuno di persona?",
      "È possibile parlare con un operatore allo sportello?",
      "Can I talk to someone in person?",
      "Quiero hablar con alguien en persona",
      "Je voudrais parler à quelqu'un en personne",
      "Ich möchte persönlich mit einem Mitarbeiter sprechen",
      "Quero falar pessoalmente com um atendente",
      // Languages without server texts: the model tells the visitor in theirs.
      "상담원 연결해 주세요",
      "Vreau să vorbesc cu un operator",
      "оператор пожалуйста",
      "konsultant",
      "proszę konsultant",
    ]) {
      expect(asksForPerson(t), t).toBe(true);
      expect(onlyAsksForPerson(t), t).toBe(false);
    }
  });

  it("is not a negation, nor a message that asks for nobody", () => {
    for (const t of [
      "Non voglio parlare con un operatore",
      "I don't want to talk to a human",
      "Ich möchte nicht mit einem Menschen sprechen",
      "Ich möchte nicht mit einer Person sprechen",
      "我不要人工客服",
      "オペレーターと話したくない",
      "How do I pay the waste tax?",
      "operatore ecologico orari",
      // Thanks without a please: thanking an operator, not asking for one.
      "grazie operatore",
      "non voglio un operatore",
      "",
    ]) expect(onlyAsksForPerson(t), t).toBe(false);
    // French "personne" with no article after "à" is nobody, with or without "ne": no request at all.
    for (const t of ["Je ne veux parler à personne", "Je veux parler à personne", "je peux parler à personne ?", "Je ne veux parler avec personne"]) {
      expect(asksForPerson(t), t).toBe(false);
    }
  });
});

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";
// Without asking first (1.0.47 `confirm: false`): handed over at once, exactly as before; asking first is in handoffConfirm.test.ts.
const HANDOFF = { enabled: true, message: "Un operatore ti risponderà al più presto.", url: "https://www.comune.example/contatti", label: null, confirm: false };

/** The assistant's model: hands over when asked for a person (as models do), then answers what else was asked. */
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
    } else if (req.tools?.some((t) => t.name === HANDOFF_TOOL) && /operat|оператор/i.test(req.question) && !/\bnon\b/i.test(req.question)) {
      yield { type: "tool_call", call: { id: `call-${this.calls.length}`, name: HANDOFF_TOOL, input: { reason: "wants a person" } } };
    } else yield { type: "text", text: "Risposta." };
    yield { type: "usage", inputTokens: 1000, outputTokens: 50 };
  }
}

/** The helper model (safety check, rewriting, suggestions, the team's summary): counts each kind of call. */
class HelperModel implements ChatModel {
  readonly id = "helper";
  readonly provider = "test";
  readonly model = "helper";
  readonly kinds: string[] = [];
  /** Run while the team's summary is written (another server ending the run meanwhile). */
  onSummary: (() => Promise<unknown>) | null = null;
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const kind = /Summarize a support conversation/.test(req.system) ? "summary" : /standalone search query/.test(req.system) ? "rewrite" : /follow-up questions/.test(req.system) ? "suggestions" : "check";
    this.kinds.push(kind);
    if (kind === "summary") await this.onSummary?.();
    yield { type: "text", text: kind === "summary" ? "- Il visitatore chiede un operatore" : kind === "rewrite" ? "carta d'identità" : kind === "suggestions" ? "" : "{}" };
    yield { type: "usage", inputTokens: 40, outputTokens: 8 };
  }
}

type Ev = { type: string; data: Record<string, any> };

describe.skipIf(!DB)("handing a request for a person over at once (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  const answer = new AnswerModel();
  const helper = new HelperModel();
  const sites: Record<string, { assistantId: string; widgetId: string }> = {};

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; origin?: string | null; raw?: Uint8Array; type?: string } = {}) =>
    app.request(path, {
      method,
      headers: {
        ...(opts.origin === null ? {} : { origin: ORIGIN }),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.raw ? { "content-type": opts.type ?? "application/octet-stream" } : {}),
      },
      body: opts.raw ? opts.raw : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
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
  /** Asks and waits for the run's events, to its end. */
  const ask = async (token: string, conv: string, content: string, more: { attachmentIds?: string[]; context?: { locale: string } } = {}) => {
    const run = (await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content, ...more } }), 202)).run.id as string;
    const text = await (await req("GET", `/v1/runs/${run}/events`, { token })).text();
    const events = text
      .split("\n\n")
      .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
      .filter((l): l is string => !!l)
      .map((l) => JSON.parse(l.slice(6)) as Ev);
    const [row] = await sql<
      { deployment_id: string | null; input_tokens: number; output_tokens: number; retrieval_query: string | null; source_count: number | null; unanswered: boolean | null; timings: Record<string, unknown>; status: string }[]
    >`SELECT deployment_id, input_tokens, output_tokens, retrieval_query, source_count, unanswered, timings, status FROM runs WHERE id = ${run}`;
    return { run, events, row: row!, types: events.map((e) => e.type), of: (type: string) => events.find((e) => e.type === type) };
  };
  /** What the models were asked, and how many knowledge searches ran, during `fn`. */
  const counting = async <T>(fn: () => Promise<T>) => {
    const answers = answer.calls.length;
    const helpers = helper.kinds.length;
    const searches = searched.length;
    const out = await fn();
    return { out, answerCalls: answer.calls.length - answers, helperCalls: helper.kinds.slice(helpers), searches: searched.length - searches };
  };

  beforeAll(async () => {
    sql = createSql(DB!, 8);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const c = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    const models = new ModelRegistry(
      { deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], quotes: ["extractive"] } },
      { onHelperUsage: (d, i, o) => noteHelperUsage(d, i, o), onFailover: (from, err, h) => noteFailover(from, err, h ? "helper" : "answer") },
    );
    models.register(answer, ["standard"]);
    models.register(helper, ["fast"]);
    s = createServices(c, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const src = await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Ufficio anagrafe", content: "# Ufficio anagrafe\n\nUna persona dell'ufficio riceve su appuntamento. Il passaporto si chiede in questura." }, 200);
    await admin("POST", "/webhooks", { url: "https://hooks.example.com/m-ai-a", events: ["handoff.requested", "message.completed"] }, 201);
    // Every helper call there is: a safety check, rewriting follow-ups, suggestions.
    const common = { sourceIds: [src.id], mainLanguage: "it", queryRewrite: true, followUps: true, guardrails: { moderation: true } };
    const setups: Record<string, Record<string, unknown>> = {
      main: { modelAlias: "standard", handoff: HANDOFF, guardrails: { moderation: true, blockedTerms: ["adesso"] } },
      off: { modelAlias: "standard", handoff: { ...HANDOFF, enabled: false } },
      quotes: { modelAlias: "quotes", handoff: HANDOFF },
    };
    for (const [site, extra] of Object.entries(setups)) {
      const a = await admin("POST", "/assistants", { name: `Assistente ${site}`, ...common, ...extra }, 201);
      const w = await admin("POST", "/widgets", { assistantId: a.id, name: `Sito ${site}`, allowedOrigins: [ORIGIN], features: { attachments: true } }, 201);
      sites[site] = { assistantId: a.id, widgetId: w.widget.id };
    }
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("hands a request alone over with no model call and no search, as the tool hands it over", async () => {
    const token = await session("main");
    const conv = await conversation(token);
    const { out: direct, answerCalls, helperCalls, searches } = await counting(() => ask(token, conv, "Vorrei parlare con una persona dell'ufficio"));
    expect(answerCalls).toBe(0);
    expect(searches).toBe(0);
    // No safety check, no rewriting, no suggestions: only the summary the team gets with a new request.
    expect(helperCalls).toEqual(["summary"]);
    expect(direct.types).toEqual(["run.started", "message.started", "handoff.requested", "message.completed", "run.completed"]);
    expect(direct.row).toMatchObject({ status: "completed", deployment_id: null, retrieval_query: null, source_count: null, unanswered: false });
    expect(direct.row.timings).toMatchObject({ retrievalMs: null, rewriteMs: null, firstTokenMs: null });
    // Its only tokens are the summary's.
    expect([direct.row.input_tokens, direct.row.output_tokens]).toEqual([40, 8]);
    expect(direct.of("run.completed")!.data).toEqual({ usage: { inputTokens: 40, outputTokens: 8 }, answerMode: null });
    expect(direct.of("message.completed")!.data).toMatchObject({ message: { role: "assistant", content: "", citations: [], status: "complete" }, answerMode: null });
    // Stored with no mode of its own: not an answer that quotes.
    expect(direct.of("message.completed")!.data.message.mode ?? null).toBeNull();
    const [stored0] = await sql<{ answer_mode: string | null }[]>`SELECT answer_mode FROM messages WHERE id = ${direct.of("message.started")!.data.messageId}`;
    expect(stored0!.answer_mode).toBeNull();

    // The same handoff the tool gives, on a message that also asks something.
    const viaTool = await ask(token, await conversation(token), "Vorrei parlare con un operatore: quali documenti servono per il passaporto?");
    expect(viaTool.types).toContain("tool.started");
    expect(direct.of("handoff.requested")!.data).toEqual(viaTool.of("handoff.requested")!.data);
    expect(direct.of("handoff.requested")!.data).toEqual({ message: HANDOFF.message, url: HANDOFF.url, lang: "it" });

    // Operators in the Inbox: the conversation waits there, with the visitor's words as the reason.
    const waiting = (await admin("GET", "/conversations?handoff=waiting", undefined, 200)).items as { id: string; handoffReason: string | null }[];
    expect(waiting.find((x) => x.id === conv)).toMatchObject({ handoffReason: "Vorrei parlare con una persona dell'ufficio" });
    // The widget's history: the question and one answer without text, nothing that repeats the handoff message.
    const stored = (await json(req("GET", `/v1/conversations/${conv}/messages`, { token }), 200)).items as { role: string; content: string }[];
    expect(stored.map((m) => [m.role, m.content])).toEqual([
      ["user", "Vorrei parlare con una persona dell'ufficio"],
      ["assistant", ""],
    ]);
    // The answer's details: handed off, no model, no passages, no tools.
    const trace = (await admin("GET", `/conversations/${conv}/runs`, undefined, 200)).items[0];
    expect(trace).toMatchObject({ handoff: true, deploymentId: null, retrievalQuery: null, sources: [], tools: [], usage: { inputTokens: 40, outputTokens: 8 } });

    // Asked again while the request is open: the team is not notified again, so nothing at all is spent.
    const again = await counting(() => ask(token, conv, "operatore per favore"));
    expect([again.answerCalls, again.helperCalls, again.searches]).toEqual([0, [], 0]);
    expect([again.out.row.input_tokens, again.out.row.output_tokens]).toEqual([0, 0]);
    expect(again.out.of("handoff.requested")!.data).toEqual(direct.of("handoff.requested")!.data);
  });

  it("sends the team the request and the answer as webhooks, as for a handoff by the tool", async () => {
    const token = await session("main");
    const conv = await conversation(token);
    const r = await ask(token, conv, "Posso parlare con qualcuno?");
    // The answer's webhook is queued after the run's end.
    let bodies: { type: string; data: Record<string, any> }[] = [];
    for (let i = 0; i < 100 && !bodies.some((b) => b.type === "message.completed" && b.data.runId === r.run); i++) {
      if (i) await new Promise((ok) => setTimeout(ok, 20));
      bodies = (await sql<{ body: string }[]>`SELECT payload->>'body' AS body FROM jobs WHERE type = 'deliver_webhook'`).map((x) => JSON.parse(x.body));
    }
    const handoff = bodies.find((b) => b.type === "handoff.requested" && b.data.conversation.id === conv)!.data;
    expect(handoff).toMatchObject({ trigger: "assistant", reason: "Posso parlare con qualcuno?", summary: "- Il visitatore chiede un operatore" });
    expect(handoff.transcript.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([["user", "Posso parlare con qualcuno?"]]);
    const done = bodies.find((b) => b.type === "message.completed" && b.data.runId === r.run)!.data;
    expect(done).toMatchObject({ answer: { content: "" }, tools: [], sourceCount: 0, deploymentId: null, guardrail: null, usage: { inputTokens: 40, outputTokens: 8 } });
  });

  it("keeps the model's path for a message that also asks something, so its answer is not lost", async () => {
    const token = await session("main");
    const r = await counting(async () => ask(token, await conversation(token), "Vorrei parlare con un operatore: quali documenti servono per il passaporto?"));
    expect(r.answerCalls).toBe(2);
    expect(r.searches).toBeGreaterThan(0);
    expect(r.out.types).toEqual(expect.arrayContaining(["retrieval.completed", "tool.started", "handoff.requested", "tool.completed"]));
    expect(r.out.row.retrieval_query).not.toBeNull();
    expect(r.out.of("message.completed")!.data.message.content).toBe("Servono un documento e due foto.");
  });

  it("does not hand over a message that declines a person", async () => {
    const token = await session("main");
    const r = await counting(async () => ask(token, await conversation(token), "Non voglio parlare con un operatore"));
    expect(r.answerCalls).toBe(1);
    expect(r.out.types).not.toContain("handoff.requested");
    expect(r.out.of("message.completed")!.data.message.content).toBe("Risposta.");
  });

  it("does not hand over when the assistant offers no handoff", async () => {
    const token = await session("off");
    const conv = await conversation(token);
    const r = await counting(() => ask(token, conv, "Vorrei parlare con un operatore"));
    expect(r.answerCalls).toBe(1);
    expect(r.out.types).not.toContain("handoff.requested");
    expect(r.out.of("message.completed")!.data.message.content).toBe("Risposta.");
    expect((await json(req("GET", `/v1/conversations/${conv}`, { token }), 200)).handoffRequestedAt ?? null).toBeNull();
  });

  it("leaves it to the model when the handoff message is in another language, or the visitor attached a file", async () => {
    const token = await session("main");
    // Russian has no server texts: the model says in Russian that the team was notified (the visitor wrote in Russian
    // before; "operator please" alone shows no language).
    const russian = await conversation(token);
    await ask(token, russian, "Как получить паспорт в Италии?");
    expect(onlyAsksForPerson("operator please")).toBe(true);
    const foreign = await counting(() => ask(token, russian, "operator please"));
    expect(foreign.answerCalls).toBe(2);
    expect(foreign.out.types).toEqual(expect.arrayContaining(["tool.started", "handoff.requested"]));
    // Words of a language without server texts, too short to tell which: the model too.
    const words = await counting(async () => ask(token, await conversation(token), "оператор пожалуйста"));
    expect(words.answerCalls).toBe(2);
    expect(words.out.types).toEqual(expect.arrayContaining(["tool.started", "handoff.requested"]));

    const conv = await conversation(token);
    const file = await json(req("POST", `/v1/conversations/${conv}/attachments?name=nota.txt`, { token, raw: new TextEncoder().encode("Pratica di residenza"), type: "text/plain" }), 201);
    const withFile = await counting(() => ask(token, conv, "operatore per favore", { attachmentIds: [file.id] }));
    expect(withFile.answerCalls).toBe(2);
    expect(withFile.out.types).toEqual(expect.arrayContaining(["tool.started", "handoff.requested"]));
  });

  it("keeps the model's path for a visit in person or at the counter", async () => {
    const token = await session("main");
    const inPerson = await counting(async () => ask(token, await conversation(token), "Posso parlare con qualcuno di persona?"));
    expect(inPerson.answerCalls).toBe(1);
    expect(inPerson.out.types).not.toContain("handoff.requested");
    expect(inPerson.out.of("message.completed")!.data.message.content).toBe("Risposta.");
    const counter = await counting(async () => ask(token, await conversation(token), "È possibile parlare con un operatore allo sportello?"));
    expect(counter.answerCalls).toBe(2);
    expect(counter.out.types).toEqual(expect.arrayContaining(["retrieval.completed", "tool.started", "handoff.requested"]));
  });

  it("refuses a request for a person with a blocked term, as any message with one", async () => {
    const token = await session("main");
    const conv = await conversation(token);
    expect(onlyAsksForPerson("vorrei parlare con un operatore adesso")).toBe(true);
    const r = await counting(() => ask(token, conv, "vorrei parlare con un operatore adesso"));
    expect([r.answerCalls, r.searches]).toEqual([0, 0]);
    expect(r.out.types).not.toContain("handoff.requested");
    const [run] = await sql<{ guardrail: string | null }[]>`SELECT guardrail FROM runs WHERE id = ${r.out.run}`;
    expect(run!.guardrail).toBe("term");
    expect((await json(req("GET", `/v1/conversations/${conv}`, { token }), 200)).handoffRequestedAt ?? null).toBeNull();
  });

  it("writes nothing more once another server ended the run meanwhile", async () => {
    const token = await session("main");
    const conv = await conversation(token);
    helper.onSummary = () => sql`UPDATE runs SET status = 'failed', finished_at = now(), error_code = 'executor_lost' WHERE conversation_id = ${conv} AND finished_at IS NULL`;
    let r: Awaited<ReturnType<typeof ask>>;
    try {
      r = await ask(token, conv, "operatore per favore");
    } finally {
      helper.onSummary = null;
    }
    // The answer is stored before the run's end is written; then nothing more is.
    const types = async () => (await sql<{ type: string }[]>`SELECT type FROM run_events WHERE run_id = ${r.run} ORDER BY seq`).map((x) => x.type);
    for (let i = 0; i < 100 && !(await types()).includes("message.completed"); i++) await new Promise((ok) => setTimeout(ok, 20));
    await new Promise((ok) => setTimeout(ok, 300));
    expect(await types()).toEqual(["run.started", "message.started", "handoff.requested", "message.completed"]);
    const [run] = await sql<{ status: string; error_code: string | null }[]>`SELECT status, error_code FROM runs WHERE id = ${r.run}`;
    expect(run).toEqual({ status: "failed", error_code: "executor_lost" });
    const done = await sql`SELECT 1 FROM jobs WHERE type = 'deliver_webhook' AND payload->>'body' LIKE ${`%"runId":"${r.run}"%`}`;
    expect(done).toHaveLength(0);
  });

  it("records the run's timings as any run's: its length, and whether the daily budget was used up", async () => {
    const token = await session("main");
    const plain = await ask(token, await conversation(token), "operatore per favore");
    expect(plain.row.timings).toMatchObject({ firstTokenMs: null, extractive: "none", totalMs: expect.any(Number) });

    // A widget whose daily budget is used up: its runs count as quotes because of the budget (the capacity report).
    const w = (await admin("POST", "/widgets", { assistantId: sites.main!.assistantId, name: "Sito senza budget", allowedOrigins: [ORIGIN], dailyTokenBudget: 100 }, 201)).widget;
    const [{ tenant_id: tenantId }] = await sql<{ tenant_id: string }[]>`SELECT tenant_id FROM widgets WHERE id = ${w.id}`;
    const spentConv = newId("cnv");
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${spentConv}, ${tenantId}, ${sites.main!.assistantId}, ${w.id}, 'anon:x', 'anonymous')`;
    await sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, input_tokens, output_tokens)
              VALUES (${newId("run")}, ${tenantId}, ${spentConv}, ${w.id}, 'msg_x', 'completed', 'standard', 1, 100, 50)`;
    sites.spent = { assistantId: sites.main!.assistantId, widgetId: w.id };
    const spentToken = await session("spent");
    const budget = await counting(async () => ask(spentToken, await conversation(spentToken), "operatore per favore"));
    expect(budget.answerCalls).toBe(0);
    expect(budget.out.types).toContain("handoff.requested");
    expect(budget.out.row.timings).toMatchObject({ firstTokenMs: null, extractive: "budget", totalMs: expect.any(Number) });
  });

  it("hands over without a search when only quotes answer too", async () => {
    const token = await session("quotes");
    const r = await counting(async () => ask(token, await conversation(token), "operatore per favore"));
    expect([r.answerCalls, r.searches]).toEqual([0, 0]);
    expect(r.out.types).toEqual(["run.started", "message.started", "handoff.requested", "message.completed", "run.completed"]);
    expect(r.out.row).toMatchObject({ deployment_id: null, retrieval_query: null, unanswered: false });
  });
});
