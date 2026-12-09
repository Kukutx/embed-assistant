/**
 * Findings of the later readiness reviews, each kept as a test: an AI notice that says "AI" only in a heading in
 * capitals, or with a name in capitals in a language without case; a confirmation that covers what the person was
 * shown, never replaces a newer one and is not stored for a widget being deleted, deletes that keep confirmations
 * when they fail, and those an older version left after a rollback, removed at start-up (not while no widget is
 * loaded, as in a restore); what the data-protection review covers (sites, feedback comments, an action that sends
 * the visitor's identity, the aliases an Insights report may use, search models a pause may let in), and that fewer
 * models keep it; and the model a confirmation or a quality-test run records. The API part runs against Postgres
 * (TEST_DATABASE_URL; the schema is dropped and recreated).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadinessItem } from "@embed-assistant/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { prepareDatabase } from "../src/db/startup.js";
import { createTenant, deleteAssistant, deleteWidget, insertAdminKey } from "../src/db/store.js";
import { runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import type { JobRow } from "../src/knowledge/jobs.js";
import { FetchBlockedError } from "../src/knowledge/safeFetch.js";
import { createLogger } from "../src/lib/log.js";
import { modelKey, ModelRegistry } from "../src/models/registry.js";
import { type ChatChunk, type ChatModel, type ChatRequest, ModelError } from "../src/models/types.js";
import { saysAi } from "../src/readiness/aiNotice.js";
import { confirmItem, receivingModels } from "../src/readiness/readiness.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";

/** A model of a console connection: answers with its id, or fails as set. */
class Model implements ChatModel {
  readonly provider = "openai-compatible";
  readonly model: string;
  fail: (() => Error) | null = null;
  /** Calls it answers before it fails (null: every one). */
  answers: number | null = null;
  /** Run as a call starts (an admin editing the connection meanwhile). */
  onCall: (() => void) | null = null;
  constructor(
    readonly id: string,
    readonly baseUrl = "https://api.example.com/v1",
    readonly privateOverride?: boolean,
    model?: string,
  ) {
    this.model = model ?? `m-${id}`;
  }
  available() {
    return true;
  }
  async *stream(_r: ChatRequest): AsyncIterable<ChatChunk> {
    this.onCall?.();
    if (this.fail) throw this.fail();
    if (this.answers !== null && this.answers-- <= 0) throw new ModelError("connection refused", true);
    yield { type: "text", text: `Risposta di ${this.id}.` };
  }
}
const quotesOnly = () => new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"] } });
/** How a client fails when the address guard refuses the address its name resolved to (for now). */
const guardRefusal = () =>
  Object.assign(new ModelError("connection failed: fetch failed", true), { cause: new TypeError("fetch failed", { cause: new FetchBlockedError("blocked address: a name resolves to a private or reserved network") }) });
const request = (): ChatRequest => ({ system: "s", messages: [{ role: "user", content: "q" }], question: "q", sources: [], maxOutputTokens: 10, signal: AbortSignal.timeout(5000) });

describe("AI notice: a heading in capitals", () => {
  it("does not count the preposition AI in a heading in capitals as a word for AI", () => {
    for (const text of [
      "AVVISO AI CITTADINI: le risposte del servizio sono indicative.",
      "SPORTELLO AI CITTADINI – Le informazioni sono indicative, verificale sul sito.",
      "Informazioni utili. COMUNICAZIONE AI VISITATORI DEL SITO.",
    ])
      expect(saysAi(text), text).toBe(false);
  });

  it("still counts AI, IA and KI written in capitals in an ordinary text", () => {
    for (const text of ["Assistente AI del Comune: le risposte possono contenere errori.", "Le risposte sono generate da AI. LEGGI LE CONDIZIONI.", "Réponses de l'IA.", "Antworten der KI prüfen."])
      expect(saysAi(text), text).toBe(true);
  });

  it("counts AI next to an acronym such as a model's name: no heading", () => {
    for (const text of ["Les réponses sont générées par l’IA GPT-4.", "Our AI API generates these answers.", "Risposte scritte da un sistema di AI LLM."])
      expect(saysAi(text), text).toBe(true);
  });

  it("counts AI with a name in capitals in a language without case; a text all in capitals still says nothing", () => {
    for (const text of ["本回答由 AI GPT-4 生成，请核实。", "回答由 AI 生成，基于 GPT 模型。"]) expect(saysAi(text), text).toBe(true);
    for (const text of ["RIVOLGERSI AI SERVIZI DEMOGRAFICI PER INFORMAZIONI.", "ANSWERS ARE GENERATED BY AI, PLEASE CHECK THEM."]) expect(saysAi(text), text).toBe(false);
  });
});

describe("data-protection review: the models that may receive visitors' text", () => {
  it("covers an alias of the tenant's assistants or runs that an Insights report may analyse with, not one it never chooses", () => {
    const r = quotesOnly();
    r.register(new Model("cloud"), ["standard", "fast"]);
    const lan = new Model("lan", "http://gpu:8000/v1");
    r.register(lan, ["onprem"]);
    const other = new Model("other");
    r.register(other, ["premium"]);
    const keys = receivingModels(r.asConfigured(), "standard", ["standard", "onprem", "premium"]);
    // onprem may see questions fast and standard may not: a report of the tenant may choose it.
    expect(keys).toContain(modelKey(lan));
    // premium sees no more than fast: never chosen, so changing it reopens nothing.
    expect(keys).not.toContain(modelKey(other));
  });

  it("covers the search models a pause of the private model may let in", () => {
    const r = new ModelRegistry({
      deployments: [{ id: "extractive", provider: "builtin-extractive" }],
      aliases: { standard: ["extractive"], fast: ["extractive"], private: ["extractive"] },
      embeddings: { id: "emb", baseUrl: "https://emb.example.com/v1", model: "e", private: true },
    });
    r.register(new Model("dpa", "https://dpa.example.com/v1", true), ["private"]);
    r.register(new Model("gpu", "http://gpu:8000/v1"), ["private"]);
    // Now the model on this network answers: trusted embeddings are not used.
    expect(r.searchFor("private").embeddings).toBeNull();
    // Once it is paused the trusted one answers, and they are: the review covers them already.
    expect(receivingModels(r.asConfigured(), "private", [])).toContain(modelKey({ id: "emb", provider: "search", model: "e", baseUrl: "https://emb.example.com/v1" }));
  });
});

describe.skipIf(!DB)("second readiness review: API (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key: string;
  let tenantId: string;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const admin = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await call(method, path, body);
    expect(r.status, `${method} ${path} ${JSON.stringify(r.body)}`).toBe(status);
    return r.body;
  };
  const item = async (widgetId: string, id: string): Promise<ReadinessItem> => (await admin("GET", `/widgets/${widgetId}/readiness`)).items.find((i: ReadinessItem) => i.id === id);
  /** Confirms the item as the panel does: with the fingerprint and revision of what it shows. */
  const confirm = async (widgetId: string, check: string, note: string | null = null) => {
    const shown = await item(widgetId, check);
    return admin("POST", `/widgets/${widgetId}/readiness/confirm`, { check, note, fingerprint: shown.fingerprint, revision: shown.revision });
  };
  /** Withdraws the confirmation the item shows now, or the one of `shown`. */
  const withdraw = async (widgetId: string, check: string, shown?: ReadinessItem) =>
    call("POST", `/widgets/${widgetId}/readiness/withdraw`, { check, revision: (shown ?? (await item(widgetId, check))).revision });
  const widget = async (assistant: Record<string, unknown>) => {
    const a = await admin("POST", "/assistants", assistant, 201);
    return { a, w: (await admin("POST", "/widgets", { assistantId: a.id, name: String(assistant.name), allowedOrigins: [ORIGIN] }, 201)).widget };
  };

  /** Runs `fn` with an admin key of a new tenant. */
  const asTenant = async <T>(name: string, fn: (tenant: string) => Promise<T>): Promise<T> => {
    const tenant = await createTenant(sql, name);
    const k = generateAdminKey();
    await insertAdminKey(sql, tenant, "test", k.hash, k.prefix);
    const own = key;
    key = k.key;
    try {
      return await fn(tenant);
    } finally {
      key = own;
    }
  };
  const confirmations = async (widgetId: string) => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM readiness_confirmations WHERE widget_id = ${widgetId}`)[0]!.n;
  /** Runs one quality-test run of the assistant's suite with these cases, one at a time; its recorded model. */
  const evalRun = async (tenant: string, assistantId: string, questions: string[], before?: (runId: string, caseIds: string[]) => Promise<void>) => {
    const suite = await admin("POST", "/evals", { name: `Prova ${questions.length}`, assistantId }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: questions.map((question) => ({ question })) }, 201);
    const caseIds = (await sql<{ id: string }[]>`SELECT id FROM eval_cases WHERE suite_id = ${suite.id} ORDER BY created_at, id`).map((c) => c.id);
    const runId = `evr_${suite.id}`;
    await sql`INSERT INTO eval_runs (id, tenant_id, suite_id, assistant_id, assistant_version, status, total, created_at)
      VALUES (${runId}, ${tenant}, ${suite.id}, ${assistantId}, 1, 'queued', ${questions.length}, now())`;
    await before?.(runId, caseIds);
    await runEvalJob({ sql, models: s.models, log: s.log, limits: { concurrency: 1 } }, { id: `job_${runId}`, payload: { runId } } as unknown as JobRow);
    const [run] = await sql<{ status: string; first_model: { id: string; model: string; key: string } | null }[]>`SELECT status, first_model FROM eval_runs WHERE id = ${runId}`;
    expect(run!.status).toBe("completed");
    return run!.first_model;
  };
  const answerer = { followUps: false, queryRewrite: false, groundedOnly: false, guardrails: { moderation: false, promptInjection: false } };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
  });
  afterAll(async () => {
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql?.end({ timeout: 5 });
    }
  });

  it("a confirmation covers the notice the person was shown, not one saved while the dialog was open", async () => {
    const { a, w } = await widget({ name: "Toctou", disclaimer: "Servizio a cura del Comune." });
    // The panel (and the confirm dialog) show this text.
    const shown = await item(w.id, "ai_disclosure");
    expect(shown).toMatchObject({ state: "todo", reason: "custom_text", params: { text: "Servizio a cura del Comune." }, fingerprint: expect.any(String) });
    // Meanwhile, another tab or another admin saves another text without AI words.
    await admin("PATCH", `/assistants/${a.id}`, { disclaimer: "Le risposte sono indicative." });
    // The confirmation of what was shown is refused: nothing is recorded.
    const r = await call("POST", `/widgets/${w.id}/readiness/confirm`, { check: "ai_disclosure", note: "Testo verificato", fingerprint: shown.fingerprint, revision: shown.revision });
    expect([r.status, r.body.error.details]).toEqual([409, { reason: "changed", state: "todo" }]);
    const after = await item(w.id, "ai_disclosure");
    expect(after, `confirmed for "${after.params.text}", which the person never saw`).toMatchObject({ state: "todo", confirmation: null, params: { text: "Le risposte sono indicative." } });
    // Without what was shown, nothing is confirmed either.
    expect((await call("POST", `/widgets/${w.id}/readiness/confirm`, { check: "ai_disclosure", note: "x", revision: shown.revision })).status).toBe(400);
    // Read again, it is confirmed for the text now shown.
    await confirm(w.id, "ai_disclosure", "Testo verificato");
    expect(await item(w.id, "ai_disclosure")).toMatchObject({ state: "confirmed", fingerprint: null });
  });

  it("the data-protection review opens again when the widget goes on another site or collects feedback comments", async () => {
    const { w } = await widget({ name: "Siti" });
    await confirm(w.id, "privacy_review", "Parere DPO");
    await admin("PATCH", `/widgets/${w.id}`, { allowedOrigins: [ORIGIN, "https://www.altro-ente.example"] });
    expect((await item(w.id, "privacy_review")).state, "another site").toBe("todo");
  });

  it("feedback comments (free text kept with the message) reopen the review", async () => {
    const { w } = await widget({ name: "Feedback" });
    await admin("PATCH", `/widgets/${w.id}`, { features: { ...w.features, feedback: false } });
    await confirm(w.id, "privacy_review", "Parere DPO");
    await admin("PATCH", `/widgets/${w.id}`, { features: { ...w.features, feedback: true } });
    expect((await item(w.id, "privacy_review")).state, "feedback on").toBe("todo");
  });

  it("the data-protection and minors reviews hold while the address guard refuses a configured model for now", async () => {
    const tenant = await createTenant(sql, "Guard");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenant, "test", k.hash, k.prefix);
    const own = key;
    key = k.key;
    try {
      const first = new Model("mdl_first");
      const next = new Model("mdl_next");
      s.models.setTenantDeployments(tenant, [
        { model: first, aliases: ["standard"] },
        { model: next, aliases: ["standard"] },
      ]);
      const { w } = await widget({ name: "Guard", modelAlias: "standard", templateId: "public-services" });
      await confirm(w.id, "privacy_review", "Parere DPO");
      await confirm(w.id, "minors_safeguards", "Verificato");
      // A call where the guard refuses the address the first model's name resolved to: the next one answers.
      first.fail = guardRefusal;
      let text = "";
      for await (const { chunk } of s.models.forTenant(tenant).stream("standard", request())) if (chunk.type === "text") text += chunk.text;
      expect(text).toBe("Risposta di mdl_next.");
      // Configured as before: nothing to review again.
      expect((await item(w.id, "privacy_review")).state).toBe("confirmed");
      expect((await item(w.id, "minors_safeguards")).state).toBe("confirmed");
    } finally {
      key = own;
    }
  });

  it("an action that starts sending the signed-in visitor's identity reopens the review; saving it unchanged does not", async () => {
    const action = await admin("POST", "/actions", { name: "stato_domanda", title: "Stato domanda", description: "Lo stato di una domanda.", url: "https://api.comune.example/domande" }, 201);
    const { w } = await widget({ name: "Identita", actionIds: [action.id] });
    await confirm(w.id, "privacy_review", "Parere DPO");
    await admin("PATCH", `/actions/${action.id}`, { requireUser: true });
    expect((await item(w.id, "privacy_review")).state, "identity sent").toBe("todo");
    await confirm(w.id, "privacy_review", "Parere DPO");
    await admin("PATCH", `/actions/${action.id}`, { title: "Stato della domanda", requireUser: true });
    expect((await item(w.id, "privacy_review")).state, "saved unchanged").toBe("confirmed");
  });

  it("the review covers the aliases of the tenant's runs and assistants that an Insights report may use", async () => {
    await asTenant("Analisi", async (tenant) => {
      s.models.setTenantDeployments(tenant, [
        { model: new Model("lan", "http://gpu:8000/v1"), aliases: ["onprem"] },
        { model: new Model("lan2", "http://gpu2:8000/v1"), aliases: ["onprem2"] },
      ]);
      const { a, w } = await widget({ name: "Analisi" });
      await confirm(w.id, "privacy_review", "Parere DPO");
      // A run of this assistant under another alias, within the longest report period.
      await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES ('cnv_analisi', ${tenant}, ${a.id}, ${w.id}, 'anon:test', 'anonymous')`;
      await sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version)
        VALUES ('run_analisi', ${tenant}, 'cnv_analisi', ${w.id}, 'msg_analisi', 'completed', 'onprem', 1)`;
      expect((await item(w.id, "privacy_review")).state, "a run's alias").toBe("todo");
      await confirm(w.id, "privacy_review", "Parere DPO");
      // Another assistant's alias.
      await admin("POST", "/assistants", { name: "Altro", modelAlias: "onprem2" }, 201);
      expect((await item(w.id, "privacy_review")).state, "an assistant's alias").toBe("todo");
    });
  });

  it("fewer models, or a run's alias out of the report period, keep the review; a new model reopens it", async () => {
    await asTenant("Periodo", async (tenant) => {
      const lan = { model: new Model("lanp", "http://gpu:8000/v1"), aliases: ["onprem"] };
      s.models.setTenantDeployments(tenant, [lan, { model: new Model("lanq", "http://gpu2:8000/v1"), aliases: ["onprem2"] }]);
      const { a, w } = await widget({ name: "Periodo" });
      await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES ('cnv_periodo', ${tenant}, ${a.id}, ${w.id}, 'anon:test', 'anonymous')`;
      const run = (id: string, alias: string, days: number) => sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, created_at)
        VALUES (${id}, ${tenant}, 'cnv_periodo', ${w.id}, ${`msg_${id}`}, 'completed', ${alias}, 1, now() - make_interval(days => ${days}))`;
      await run("run_p1", "onprem", 89);
      await confirm(w.id, "privacy_review", "Parere DPO");
      // The run leaves the longest report period: its alias's model no longer receives the questions.
      await sql`UPDATE runs SET created_at = now() - interval '91 days' WHERE id = 'run_p1'`;
      expect(await item(w.id, "privacy_review"), "aged out").toMatchObject({ state: "confirmed", confirmation: { outdated: false } });
      // A model it did not cover reopens it.
      await run("run_p2", "onprem2", 1);
      expect(await item(w.id, "privacy_review"), "a new model").toMatchObject({ state: "todo", confirmation: { outdated: true } });
      await confirm(w.id, "privacy_review", "Parere DPO");
      // One disconnected: fewer, still confirmed; with another change too, open again.
      s.models.setTenantDeployments(tenant, [lan]);
      expect((await item(w.id, "privacy_review")).state, "disconnected").toBe("confirmed");
      await admin("PATCH", `/widgets/${w.id}`, { allowedOrigins: [ORIGIN, "https://www.altro-ente.example"] });
      expect((await item(w.id, "privacy_review")).state, "fewer models and another site").toBe("todo");
    });
  });

  it("a confirmation never replaces one stored after the item was read", async () => {
    const { w } = await widget({ name: "Ultima" });
    const read = await item(w.id, "privacy_review");
    expect(read.revision).toBe(0);
    // Another admin confirms meanwhile.
    expect(await confirmItem(sql, tenantId, w.id, "privacy_review", "Altro", "Parere DPO", read.fingerprint!, read.revision)).toMatchObject({ by: "Altro" });
    // This one read none: kept as stored.
    expect(await confirmItem(sql, tenantId, w.id, "privacy_review", "Io", null, read.fingerprint!, read.revision)).toBeNull();
    expect(await item(w.id, "privacy_review")).toMatchObject({ state: "confirmed", confirmation: { by: "Altro", note: "Parere DPO" }, revision: 1 });
    // Through the API: what was shown is confirmed already.
    expect((await call("POST", `/widgets/${w.id}/readiness/confirm`, { check: "privacy_review", fingerprint: read.fingerprint, revision: read.revision })).body.error.details).toEqual({ reason: "not_open", state: "confirmed" });
    // One read as it is now: replaced; read before another replaced it: kept.
    expect(await confirmItem(sql, tenantId, w.id, "privacy_review", "Io", null, "fp-nuovo", 1)).toMatchObject({ by: "Io" });
    expect(await confirmItem(sql, tenantId, w.id, "privacy_review", "Tardi", null, "fp-tardi", 1)).toBeNull();
  });

  it("a confirmation read before a withdrawal does not bring it back", async () => {
    const { w } = await widget({ name: "Ritiro" });
    // A revision that was never shown: refused, nothing recorded.
    const first = await item(w.id, "privacy_review");
    const made = await call("POST", `/widgets/${w.id}/readiness/confirm`, { check: "privacy_review", fingerprint: first.fingerprint, revision: first.revision + 7 });
    expect([made.status, made.body.error.details]).toEqual([409, { reason: "changed", state: "todo" }]);
    expect(await confirmations(w.id)).toBe(0);
    await confirm(w.id, "privacy_review", "Parere DPO");
    // Another site: the confirmation is outdated, and one admin opens the dialog to confirm it again.
    await admin("PATCH", `/widgets/${w.id}`, { allowedOrigins: [ORIGIN, "https://www.altro-ente.example"] });
    const read = await item(w.id, "privacy_review");
    expect(read).toMatchObject({ state: "todo", confirmation: { note: "Parere DPO", outdated: true }, revision: 1 });
    // Meanwhile another admin withdraws it.
    expect((await withdraw(w.id, "privacy_review")).status).toBe(204);
    // The confirmation sent for what was read: refused, nothing recorded.
    const late = await call("POST", `/widgets/${w.id}/readiness/confirm`, { check: "privacy_review", note: "Parere DPO", fingerprint: read.fingerprint, revision: read.revision });
    expect([late.status, late.body.error.details]).toEqual([409, { reason: "changed", state: "todo" }]);
    expect(await item(w.id, "privacy_review")).toMatchObject({ state: "todo", confirmation: null, revision: 2 });

    // Read with none, then confirmed and withdrawn again by someone else: it looks as it was read, the revision tells.
    const none = await item(w.id, "privacy_review");
    await confirm(w.id, "privacy_review", "Altro parere");
    expect((await withdraw(w.id, "privacy_review")).status).toBe(204);
    expect(await item(w.id, "privacy_review")).toMatchObject({ state: "todo", confirmation: null, fingerprint: none.fingerprint, revision: 4 });
    const again = await call("POST", `/widgets/${w.id}/readiness/confirm`, { check: "privacy_review", fingerprint: none.fingerprint, revision: none.revision });
    expect([again.status, again.body.error.details]).toEqual([409, { reason: "changed", state: "todo" }]);

    // Within one request: checked as read, then withdrawn, then written: not stored either.
    expect(await confirmItem(sql, tenantId, w.id, "privacy_review", "Io", null, none.fingerprint!, none.revision)).toBeNull();
    expect(await item(w.id, "privacy_review")).toMatchObject({ state: "todo", confirmation: null, revision: 4 });
    // Read again: confirmed.
    await confirm(w.id, "privacy_review", "Parere DPO");
    expect(await item(w.id, "privacy_review")).toMatchObject({ state: "confirmed", confirmation: { note: "Parere DPO" }, revision: 5 });
  });

  it("a withdrawal withdraws the confirmation that was shown, not one given since", async () => {
    const { w } = await widget({ name: "Mostrata" });
    await confirm(w.id, "privacy_review", "Parere A");
    const shown = await item(w.id, "privacy_review");
    expect(shown).toMatchObject({ state: "confirmed", confirmation: { note: "Parere A" } });
    // Meanwhile another admin withdraws it and confirms it with another opinion.
    expect((await withdraw(w.id, "privacy_review")).status).toBe(204);
    await confirm(w.id, "privacy_review", "Parere B");
    // The withdrawal of what was shown: refused, the confirmation given since is kept.
    const stale = await withdraw(w.id, "privacy_review", shown);
    expect([stale.status, stale.body.error.details]).toEqual([409, { reason: "changed", state: "confirmed" }]);
    expect(await item(w.id, "privacy_review")).toMatchObject({ state: "confirmed", confirmation: { note: "Parere B" } });
    // Read again: withdrawn; withdrawn already: nothing to withdraw.
    const now = await item(w.id, "privacy_review");
    expect((await withdraw(w.id, "privacy_review", now)).status).toBe(204);
    expect((await withdraw(w.id, "privacy_review", now)).status).toBe(404);
    // What is kept of a withdrawn confirmation: its revision, not who or the note.
    const rows = await sql`SELECT confirmed_by, note, fingerprint, recipients, withdrawn, revision FROM readiness_confirmations WHERE widget_id = ${w.id}`;
    expect(rows.map((r) => ({ ...r }))).toEqual([{ confirmed_by: null, note: null, fingerprint: null, recipients: null, withdrawn: true, revision: 4 }]);
  });

  it("a confirmation that waits for a widget being deleted is not stored for it", async () => {
    const { w } = await widget({ name: "Corsa" });
    const shown = await item(w.id, "privacy_review");
    let deleted!: () => void;
    let release!: () => void;
    const isDeleted = new Promise<void>((r) => (deleted = r));
    const hold = new Promise<void>((r) => (release = r));
    const deleting = sql.begin(async (tx) => {
      await deleteWidget(tx, tenantId, w.id);
      deleted();
      await hold;
    });
    await isDeleted;
    const confirming = confirmItem(sql, tenantId, w.id, "privacy_review", "Io", null, shown.fingerprint!, shown.revision);
    // It waits for the delete (without the lock it would store at once).
    const waits = async () => {
      for (let i = 0; i < 150; i++) {
        const [x] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO readiness_confirmations%'`;
        if (x!.n > 0) return "waits";
        await new Promise((r) => setTimeout(r, 20));
      }
      return "timeout";
    };
    const first = await Promise.race([confirming.then(() => "stored"), waits()]);
    release();
    await deleting;
    expect(first).toBe("waits");
    expect(await confirming).toBeNull();
    expect(await confirmations(w.id)).toBe(0);
  });

  it("a delete that fails keeps the confirmations; one that succeeds removes them", async () => {
    const { a, w } = await widget({ name: "Atomico" });
    await confirm(w.id, "privacy_review", "Parere DPO");
    await sql.unsafe("CREATE OR REPLACE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$");
    try {
      for (const [table, del] of [
        ["widgets", () => deleteWidget(sql, tenantId, w.id)],
        ["assistants", () => deleteAssistant(sql, tenantId, a.id)],
      ] as const) {
        await sql.unsafe(`CREATE TRIGGER refuse BEFORE DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_delete()`);
        try {
          await expect(del()).rejects.toThrow("refused");
          expect(await confirmations(w.id), table).toBe(1);
        } finally {
          await sql.unsafe(`DROP TRIGGER refuse ON ${table}`);
        }
      }
    } finally {
      await sql.unsafe("DROP FUNCTION refuse_delete()");
    }
    expect(await deleteAssistant(sql, tenantId, a.id)).toBe(true);
    expect(await confirmations(w.id)).toBe(0);
  });

  it("confirmations of widgets that a version before 1.0.43 deleted after a rollback are removed at start-up", async () => {
    const { w: byWidget } = await widget({ name: "Rollback widget" });
    const { a, w: byAssistant } = await widget({ name: "Rollback assistente" });
    const { w: kept } = await widget({ name: "Resta" });
    for (const w of [byWidget, byAssistant, kept]) await confirm(w.id, "privacy_review", "Parere DPO, verbale 12");
    // Another tenant's, and one for every widget of this tenant (''), which stays.
    const other = await createTenant(sql, "Rollback");
    await sql`INSERT INTO readiness_confirmations (tenant_id, widget_id, check_id, confirmed_by, note)
      VALUES (${other}, 'wgt_rollback', 'privacy_review', 'Rossi', 'Parere DPO'), (${tenantId}, '', 'privacy_review', 'Rossi', null)`;
    try {
      // 1.0.42 deletes the widget, or the assistant with its widgets, and nothing else.
      await sql`DELETE FROM widgets WHERE id = ${byWidget.id}`;
      await sql`DELETE FROM assistants WHERE id = ${a.id}`;
      expect(await confirmations(byWidget.id)).toBe(1);
      const warnings: string[] = [];
      await prepareDatabase(sql, DB!, (w) => warnings.push(w));
      expect(warnings).toEqual(["Removed 3 readiness confirmations of widgets that no longer exist (deleted by a version before 1.0.43, after a rollback)."]);
      expect(await Promise.all([byWidget.id, byAssistant.id, "wgt_rollback", kept.id, ""].map(confirmations))).toEqual([0, 0, 0, 1, 1]);
    } finally {
      await sql`DELETE FROM readiness_confirmations WHERE widget_id = ''`;
    }
  });

  it("a quality-test run records the model that answered most of its cases", async () => {
    await asTenant("Piu", async (tenant) => {
      const a1 = new Model("mdl_a");
      // It answers the first case, then fails: the next one answers the other two.
      a1.answers = 1;
      s.models.setTenantDeployments(tenant, [
        { model: a1, aliases: ["standard"] },
        { model: new Model("mdl_b"), aliases: ["standard"] },
      ]);
      const { a } = await widget({ ...answerer, name: "Piu", modelAlias: "standard" });
      expect((await evalRun(tenant, a.id, ["Orari?", "Dove?", "Quando?"]))?.id).toBe("mdl_b");
    });
  });

  it("a resumed run counts the answers of its earlier attempt", async () => {
    await asTenant("Ripresa", async (tenant) => {
      const earlier = new Model("mdl_prima");
      earlier.fail = () => new ModelError("connection refused", true);
      const next = new Model("mdl_dopo");
      s.models.setTenantDeployments(tenant, [
        { model: earlier, aliases: ["standard"] },
        { model: next, aliases: ["standard"] },
      ]);
      const { a } = await widget({ ...answerer, name: "Ripresa", modelAlias: "standard" });
      const prima = { id: earlier.id, provider: earlier.provider, model: earlier.model, key: modelKey(earlier) };
      // Two of three cases were answered by mdl_prima before the worker stopped; mdl_dopo answers the last.
      const recorded = await evalRun(tenant, a.id, ["Orari?", "Dove?", "Quando?"], async (runId, ids) => {
        for (const caseId of ids.slice(0, 2))
          await sql`INSERT INTO eval_results (run_id, case_id, question, answer, outcome, passed, score, model)
            VALUES (${runId}, ${caseId}, 'q', 'Risposta di mdl_prima.', 'answer', true, 1, ${sql.json(prima)})`;
      });
      expect(recorded?.id).toBe("mdl_prima");
    });
  });

  it("a run whose cases no model answered (all refused) keeps the model that answered first as it started", async () => {
    await asTenant("Rifiuti", async (tenant) => {
      const only = new Model("mdl_unico");
      s.models.setTenantDeployments(tenant, [{ model: only, aliases: ["standard"] }]);
      const { a } = await widget({ ...answerer, name: "Rifiuti", modelAlias: "standard", guardrails: { ...answerer.guardrails, blockedTerms: ["truffa"] } });
      expect(await evalRun(tenant, a.id, ["Una truffa?", "Altra truffa?"])).toMatchObject({ id: "mdl_unico", key: modelKey(only) });
    });
  });

  it("a quality-test run records the model as it was when it answered, not as edited during the run", async () => {
    await asTenant("Modifica", async (tenant) => {
      const old = new Model("mdl_c");
      // The admin edits the connection (same id, another model) while it answers.
      old.onCall = () => s.models.setTenantDeployments(tenant, [{ model: new Model("mdl_c", undefined, undefined, "m-nuovo"), aliases: ["standard"] }]);
      s.models.setTenantDeployments(tenant, [{ model: old, aliases: ["standard"] }]);
      const { a } = await widget({ ...answerer, name: "Modifica", modelAlias: "standard" });
      expect(await evalRun(tenant, a.id, ["Orari?"])).toMatchObject({ id: "mdl_c", model: "m-mdl_c", key: modelKey(old) });
    });
  });

  it("a quality-test run records the model that answered, not the one first in line that failed", async () => {
    const tenant = await createTenant(sql, "Answered");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenant, "test", k.hash, k.prefix);
    const own = key;
    key = k.key;
    try {
      const first = new Model("mdl_down");
      first.fail = () => new ModelError("connection refused", true);
      s.models.setTenantDeployments(tenant, [
        { model: first, aliases: ["standard"] },
        { model: new Model("mdl_up"), aliases: ["standard"] },
      ]);
      const { a } = await widget({ name: "Run", modelAlias: "standard", groundedOnly: false, followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } });
      const suite = await admin("POST", "/evals", { name: "Orari", assistantId: a.id }, 201);
      await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Orari?" }, { question: "Dove?" }] }, 201);
      expect(s.models.forTenant(tenant).firstModel("standard")?.id).toBe("mdl_down");
      await sql`INSERT INTO eval_runs (id, tenant_id, suite_id, assistant_id, assistant_version, status, total, created_at)
        VALUES ('evr_answered', ${tenant}, ${suite.id}, ${a.id}, 1, 'queued', 2, now())`;
      await runEvalJob({ sql, models: s.models, log: s.log }, { id: "job_answered", payload: { runId: "evr_answered" } } as unknown as JobRow);
      const [run] = await sql<{ status: string; first_model: { id: string; key: string } | null }[]>`SELECT status, first_model FROM eval_runs WHERE id = 'evr_answered'`;
      expect(run).toMatchObject({ status: "completed", first_model: { id: "mdl_up" } });
    } finally {
      key = own;
    }
  });
});

describe.skipIf(!DB)("readiness confirmations at start-up while no widget is loaded (postgres)", () => {
  let sql: Sql;

  beforeAll(async () => {
    sql = createSql(DB!, 2);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("keeps every confirmation, as a restore loads them before the widgets", async () => {
    const tenant = await createTenant(sql, "Ripristino");
    await sql`INSERT INTO readiness_confirmations (tenant_id, widget_id, check_id, confirmed_by, note)
      VALUES (${tenant}, 'wgt_a', 'privacy_review', 'Rossi', 'Parere DPO'), (${tenant}, 'wgt_b', 'ai_disclosure', 'Rossi', null), (${tenant}, '', 'privacy_review', 'Rossi', null)`;
    const warnings: string[] = [];
    await prepareDatabase(sql, DB!, (w) => warnings.push(w));
    expect(warnings).toEqual([]);
    expect((await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM readiness_confirmations`)[0]!.n).toBe(3);
  });
});
