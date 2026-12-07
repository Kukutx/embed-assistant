/**
 * Findings of the second readiness review, each kept as a test: an AI notice that says "AI" only in a heading in
 * capitals, a confirmation that covers what the person was shown, the data-protection review and the sites and
 * feedback comments, and the models a confirmation or a quality-test run records. The API part runs against
 * Postgres (TEST_DATABASE_URL; the schema is dropped and recreated).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadinessItem } from "@embed-assistant/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import type { JobRow } from "../src/knowledge/jobs.js";
import { FetchBlockedError } from "../src/knowledge/safeFetch.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { type ChatChunk, type ChatModel, type ChatRequest, ModelError } from "../src/models/types.js";
import { saysAi } from "../src/readiness/aiNotice.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";

/** A model of a console connection: answers with its id, or fails as set. */
class Model implements ChatModel {
  readonly provider = "openai-compatible";
  readonly baseUrl = "https://api.example.com/v1";
  readonly model: string;
  fail: (() => Error) | null = null;
  constructor(readonly id: string) {
    this.model = `m-${id}`;
  }
  available() {
    return true;
  }
  async *stream(_r: ChatRequest): AsyncIterable<ChatChunk> {
    if (this.fail) throw this.fail();
    yield { type: "text", text: `Risposta di ${this.id}.` };
  }
}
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
  /** Confirms the item as the panel does: with the fingerprint of what it shows. */
  const confirm = async (widgetId: string, check: string, note: string | null = null) => admin("POST", `/widgets/${widgetId}/readiness/confirm`, { check, note, fingerprint: (await item(widgetId, check)).fingerprint });
  const widget = async (assistant: Record<string, unknown>) => {
    const a = await admin("POST", "/assistants", assistant, 201);
    return { a, w: (await admin("POST", "/widgets", { assistantId: a.id, name: String(assistant.name), allowedOrigins: [ORIGIN] }, 201)).widget };
  };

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
    await s?.executor.shutdown(1000);
    await sql?.end({ timeout: 5 });
  });

  it("a confirmation covers the notice the person was shown, not one saved while the dialog was open", async () => {
    const { a, w } = await widget({ name: "Toctou", disclaimer: "Servizio a cura del Comune." });
    // The panel (and the confirm dialog) show this text.
    const shown = await item(w.id, "ai_disclosure");
    expect(shown).toMatchObject({ state: "todo", reason: "custom_text", params: { text: "Servizio a cura del Comune." }, fingerprint: expect.any(String) });
    // Meanwhile, another tab or another admin saves another text without AI words.
    await admin("PATCH", `/assistants/${a.id}`, { disclaimer: "Le risposte sono indicative." });
    // The confirmation of what was shown is refused: nothing is recorded.
    const r = await call("POST", `/widgets/${w.id}/readiness/confirm`, { check: "ai_disclosure", note: "Testo verificato", fingerprint: shown.fingerprint });
    expect([r.status, r.body.error.details]).toEqual([409, { reason: "changed", state: "todo" }]);
    const after = await item(w.id, "ai_disclosure");
    expect(after, `confirmed for "${after.params.text}", which the person never saw`).toMatchObject({ state: "todo", confirmation: null, params: { text: "Le risposte sono indicative." } });
    // Without what was shown, nothing is confirmed either.
    expect((await call("POST", `/widgets/${w.id}/readiness/confirm`, { check: "ai_disclosure", note: "x" })).status).toBe(400);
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
