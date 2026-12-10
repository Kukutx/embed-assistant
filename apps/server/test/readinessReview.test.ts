/**
 * Findings of the readiness review, each kept as a test: the AI notice words by language, confirmations tied to
 * what they covered, the quality tests and the model that answers first, the days to a model's end date in the
 * viewer's time zone, and who may confirm. The API part runs against Postgres (TEST_DATABASE_URL; the schema is
 * dropped and recreated).
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadinessItem, Role } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, createUser, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { LANGUAGE_FILES, LANGUAGES } from "../src/i18n/languages/index.js";
import { JobWorker } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { availabilityOf, daysUntil, todayIn } from "../src/models/expiry.js";
import { ModelRegistry } from "../src/models/registry.js";
import { AI_SHORT_FORMS, AI_TERMS, saysAi } from "../src/readiness/aiNotice.js";
import { checkById, evaluate, fingerprint, PRIVACY_REVIEW_COVERS, type ReadinessContext, type StoredConfirmation } from "../src/readiness/checks.js";
import { createServices } from "../src/services.js";
import { listTemplates } from "../src/templates/assistants.js";
import { LOCALES, STRINGS } from "../../../packages/widget/src/i18n/index.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";

/** A widget whose computed checks pass, from a template with every safeguard, on a site minors may use. */
function ready(over: Partial<ReadinessContext> = {}): ReadinessContext {
  return {
    widget: {
      id: "wgt_1",
      allowedOrigins: [ORIGIN],
      privacyUrl: "https://www.comune.example/privacy",
      privacyUrls: {},
      privacyAck: { enabled: true, texts: { it: "Ho letto l'[informativa privacy] del Comune" }, reaskDays: null },
      features: { history: true, storage: "local", voice: false, attachments: false, feedback: true },
      access: "everyone",
      paused: null,
    },
    assistant: { id: "ast_1", modelAlias: "standard", disclaimer: null, disclaimers: {}, sourceIds: [], groundedOnly: false, handoff: { enabled: false, url: null }, moderation: true, promptInjection: true, redactPii: true, memory: false, clientTools: false },
    dataFlows: { models: ["k-main", "k-search"], actions: [], mcpServers: [], webhooks: [], weeklyDigest: false },
    template: { id: "public-services", moderation: true, promptInjection: true, redactPii: true },
    tags: new Set(["minors"]),
    retentionDays: 90,
    sources: [],
    languageModel: true,
    writers: [{ id: "mdl_1", name: "Main", connected: true, marking: "upstream", key: "k-main" }],
    writerKeys: ["k-main"],
    firstModel: { key: "k-main", name: "Main" },
    connections: [],
    answerMaxTokens: 4096,
    suites: [],
    operators: 1,
    handoffWebhooks: 0,
    evalPassPercent: 80,
    // One language: the items on texts in other languages do not apply.
    languages: { widget: "it", installation: "en", assistant: null, interfaces: ["it", "en"], assistantVersions: {}, widgetVersions: {} },
    // No suggested questions: their items do not apply.
    suggestions: { lists: [], feed: null },
    ...over,
  };
}
const withAssistant = (a: Partial<ReadinessContext["assistant"]>, over: Partial<ReadinessContext> = {}) => ready({ ...over, assistant: { ...ready().assistant, ...a } });
const itemIn = (ctx: ReadinessContext, id: string, confirmations = new Map<string, StoredConfirmation>()) => evaluate(ctx, confirmations).find((i) => i.id === id)!;
const disclosure = (text: string) => itemIn(withAssistant({ disclaimer: text }), "ai_disclosure");
/** A confirmation given on `ctx` for the item as it was then. */
const confirmedOn = (ctx: ReadinessContext, id: string): Map<string, StoredConfirmation> => {
  const reason = itemIn(ctx, id).reason;
  return new Map([[id, { by: "Anna", at: "2026-12-04T10:00:00.000Z", note: "ok", scope: "widget", fingerprint: fingerprint(checkById(id)!, ctx, reason) }]]);
};

describe("AI notice: says the answers come from AI", () => {
  it("leaves open notices without a word about AI (the reviewer's cases and more)", () => {
    for (const text of [
      // Italian "ai" is the preposition "to the".
      "Le informazioni sono indicative. Per i casi particolari rivolgersi ai Servizi demografici.",
      // An automatic process is not an AI.
      "Conversations are automatically deleted after 90 days.",
      "Stai parlando con un assistente automatico.",
      // Capitals all through say nothing about a short form.
      "PER I CASI PARTICOLARI RIVOLGERSI AI SERVIZI DEMOGRAFICI.",
      // Inside other words, or in small letters.
      "Kit di benvenuto, aiuto e mail del Comune di Thai Binh.",
      "chiedi ai colleghi; die ki-taste",
    ]) {
      const i = disclosure(text);
      expect(`${i.state}:${i.reason}`, text).toBe("todo:custom_text");
    }
  });

  it("finds the full terms in each of the widget's languages, in any case and spacing", () => {
    const says: Record<string, string> = {
      en: "Answers are written by an Artificial  Intelligence and may be wrong.",
      it: "Le risposte sono generate dall'intelligenza artificiale.",
      es: "Las respuestas las genera una inteligencia artificial.",
      fr: "Les réponses sont générées par une intelligence artificielle.",
      de: "Die Antworten stammen von künstlicher Intelligenz.",
      pt: "As respostas são geradas por inteligência artificial.",
      zh: "回答由人工智能生成，可能有误。",
      ja: "回答は人工知能によって生成されます。",
    };
    for (const [lang, text] of Object.entries(says)) expect(`${lang}:${disclosure(text).reason}`).toBe(`${lang}:says_ai`);
    for (const text of ["Sono un assistente virtuale del Comune.", "Ich bin ein Chatbot.", "Je suis un agent conversationnel.", "我是智能客服。", "チャットボットが回答します。"]) {
      expect(disclosure(text).reason, text).toBe("says_ai");
    }
  });

  it("counts the short forms only as words of their own in capitals", () => {
    for (const text of ["Risposte generate dall'IA.", "Antworten der KI prüfen.", "AI answers can be wrong.", "Réponses de l'IA.", "AI 助手为你解答", "ＡＩが回答します。"]) {
      expect(disclosure(text).reason, text).toBe("says_ai");
    }
    expect(AI_SHORT_FORMS).toEqual(["AI", "IA", "KI"]);
    expect(saysAi("rivolgersi ai servizi")).toBe(false);
    expect(saysAi("FAI DA TE")).toBe(false);
  });

  it("passes the product's own notices: the widget's built-in one in every language, the templates', the installation's and the console's default", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const quoted = String.raw`("(?:[^"\\]|\\.)*")`;
    const builtIn = LOCALES.map((l) => STRINGS[l].disclaimerDefault);
    expect(builtIn.length).toBeGreaterThanOrEqual(8);
    for (const t of builtIn) expect(saysAi(t), t).toBe(true);
    for (const lang of ["en", "it", "zh"] as const) for (const t of listTemplates(lang)) if (t.assistant.disclaimer) expect(saysAi(t.assistant.disclaimer), `${t.id} ${lang}`).toBe(true);
    // New assistants and Quick setup start with the installation's language file, and the seed's assistant with its own.
    for (const l of LANGUAGES) for (const t of [LANGUAGE_FILES[l].newAssistant.disclaimer, LANGUAGE_FILES[l].seed.disclaimer]) expect(saysAi(t), `${l}: ${t}`).toBe(true);
    // Before GET /defaults answers, the console's own, in its languages.
    const defaults = ["../static/admin/views/assistants.js", "../static/admin/views/quickstart.js"].map((f) => JSON.parse(new RegExp(`disclaimer: [^\\n]*?tx\\(${quoted}\\)`).exec(read(f))![1]!) as string);
    expect(new Set(defaults).size).toBe(1);
    const translated = ["it", "zh"].map((l) => JSON.parse(read(`../static/admin/i18n/${l}.json`))[defaults[0]!] as string);
    for (const t of [defaults[0]!, ...translated]) expect(saysAi(t), t).toBe(true);
  });

  it("has words for every language the widget speaks", () => {
    expect(LOCALES.length).toBeGreaterThanOrEqual(8);
    for (const lang of LOCALES) expect(AI_TERMS[lang]?.length ?? 0, lang).toBeGreaterThan(0);
  });
});

describe("confirmations hold for what they covered", () => {
  it("the AI notice: its text", () => {
    const ctx = withAssistant({ disclaimer: "Servizio a cura del Comune." });
    const c = confirmedOn(ctx, "ai_disclosure");
    expect(itemIn(ctx, "ai_disclosure", c)).toMatchObject({ state: "confirmed", confirmation: { by: "Anna", outdated: false } });
    // Spaces around it change nothing; another text does.
    expect(itemIn(withAssistant({ disclaimer: "  Servizio a cura del Comune. " }), "ai_disclosure", c).state).toBe("confirmed");
    expect(itemIn(withAssistant({ disclaimer: "Per assistenza scrivere all'URP." }), "ai_disclosure", c)).toMatchObject({ state: "todo", confirmable: true, confirmation: { by: "Anna", outdated: true } });
  });

  it("quotes only: the assistant and its model alias", () => {
    const ctx = ready({ languageModel: false });
    const c = confirmedOn(ctx, "model");
    expect(itemIn(ctx, "model", c).state).toBe("confirmed");
    expect(itemIn(ready({ languageModel: false, assistant: { ...ctx.assistant, modelAlias: "fast" } }), "model", c)).toMatchObject({ state: "todo", confirmation: { outdated: true } });
    expect(itemIn(ready({ languageModel: false, assistant: { ...ctx.assistant, id: "ast_2" } }), "model", c).state).toBe("todo");
  });

  it("the template safeguards: the settings accepted; the item can be accepted at all", () => {
    const ctx = withAssistant({ moderation: false });
    expect(itemIn(ctx, "safeguards", new Map())).toMatchObject({ state: "todo", reason: "off", confirmable: true });
    const c = confirmedOn(ctx, "safeguards");
    expect(itemIn(ctx, "safeguards", c).state).toBe("confirmed");
    // Another safeguard off too, or the template's settings changed: not what was accepted.
    expect(itemIn(withAssistant({ moderation: false, redactPii: false }), "safeguards", c).state).toBe("todo");
    expect(itemIn(withAssistant({ moderation: false }, { template: { id: "public-services", moderation: true, promptInjection: true, redactPii: false } }), "safeguards", c).state).toBe("todo");
    // Other settings changed, the same safeguards: kept.
    expect(itemIn(withAssistant({ moderation: false, disclaimer: "Altro testo" }), "safeguards", c).state).toBe("confirmed");
  });

  describe("the data-protection review: how visitors' data is processed (PRIVACY_REVIEW_COVERS)", () => {
    const ctx = ready();
    const c = confirmedOn(ctx, "privacy_review");
    const { widget: w, assistant: a, dataFlows: f } = ctx;
    const withWidget = (x: Partial<ReadinessContext["widget"]>) => ready({ widget: { ...w, ...x } });
    const withFlows = (x: Partial<ReadinessContext["dataFlows"]>) => ready({ dataFlows: { ...f, ...x } });
    // Each field of the list, with the changes that must open the item again (written here, not read from the list).
    const changes: Record<string, ReadinessContext[]> = {
      assistant: [withAssistant({ id: "ast_2" })],
      allowedOrigins: [withWidget({ allowedOrigins: [ORIGIN, "https://www.altro-ente.example"] }), withWidget({ allowedOrigins: ["https://www.altro-ente.example"] })],
      feedback: [withWidget({ features: { ...w.features, feedback: false } })],
      models: [withFlows({ models: [...f.models, "k-fallback"] }), withFlows({ models: ["k-other", "k-search"] }), withFlows({ models: ["k-main"] })],
      masking: [withAssistant({ redactPii: false })],
      retention: [ready({ retentionDays: 365 }), ready({ retentionDays: null })],
      memory: [withAssistant({ memory: true })],
      handoff: [withAssistant({ handoff: { enabled: true, url: null } }), withAssistant({ handoff: { enabled: false, url: "https://www.comune.example/contatti" } }), ready({ operators: 0 })],
      webhooks: [withFlows({ webhooks: [{ url: "https://crm.example/hook", events: ["message.completed"] }] })],
      privacyNotice: [withWidget({ privacyUrl: "https://www.comune.example/privacy-2" }), withWidget({ privacyUrl: null })],
      history: [withWidget({ features: { ...w.features, history: false } }), withWidget({ features: { ...w.features, storage: "session" } })],
      weeklyDigest: [withFlows({ weeklyDigest: true })],
      actions: [withFlows({ actions: [{ id: "act_1", url: "https://api.comune.example/pratiche" }] })],
      mcpServers: [withFlows({ mcpServers: [{ id: "mcp_1", url: "https://mcp.example/sse" }] })],
      clientTools: [withAssistant({ clientTools: true })],
      attachments: [withWidget({ features: { ...w.features, attachments: true } })],
      voice: [withWidget({ features: { ...w.features, voice: true } })],
      access: [withWidget({ access: "signed-in" })],
    };

    it("covers exactly the fields tested here", () => {
      expect(Object.keys(PRIVACY_REVIEW_COVERS).sort()).toEqual(Object.keys(changes).sort());
    });

    it.each(Object.entries(changes))("opens again when %s changes", (_field, changed) => {
      expect(itemIn(ctx, "privacy_review", c).state).toBe("confirmed");
      for (const x of changed) expect(itemIn(x, "privacy_review", c)).toMatchObject({ state: "todo", confirmation: { by: "Anna", outdated: true } });
    });

    // The acknowledgement before the first question, part of privacyNotice.
    const withAck = (x: Partial<ReadinessContext["widget"]["privacyAck"]>) => withWidget({ privacyAck: { ...w.privacyAck, ...x } });
    it.each([
      ["turned off", withAck({ enabled: false })],
      ["a text changed", withAck({ texts: { it: "Ho letto l'[informativa privacy]" } })],
      ["a language added", withAck({ texts: { ...w.privacyAck.texts, en: "I have read the [privacy notice]" } })],
      ["asked again after some days", withAck({ reaskDays: 180 })],
      ["asked before a search too", withAck({ alsoBefore: ["search"] })],
    ])("opens again when the privacy acknowledgement is %s", (_what, changed) => {
      expect(itemIn(changed, "privacy_review", c)).toMatchObject({ state: "todo", confirmation: { outdated: true } });
    });

    it("the privacy acknowledgement: turned on opens it again; texts kept while it is off, or in another order, do not", () => {
      const off = withAck({ enabled: false });
      const offConfirmed = confirmedOn(off, "privacy_review");
      expect(itemIn(withAck({ enabled: true }), "privacy_review", offConfirmed).state).toBe("todo");
      expect(itemIn(withAck({ enabled: false, texts: { it: "Altro testo, non mostrato" }, reaskDays: 30 }), "privacy_review", offConfirmed).state).toBe("confirmed");
      // A widget confirmed on 1.0.45 keeps its confirmation after the upgrade: the same fingerprint, computed with the
      // 1.0.45 code for this context.
      expect(fingerprint(checkById("privacy_review")!, ready(), null)).toBe("vENzL0xgq5MukYiKroj8YpEMv7wHwIz4yUWikeL-qQA");
      // Nothing else asked before it (1.0.46), said or not: a widget confirmed before keeps its confirmation.
      expect(itemIn(withAck({ alsoBefore: [] }), "privacy_review", c).state).toBe("confirmed");
      const both = confirmedOn(withAck({ alsoBefore: ["search", "conversation"] }), "privacy_review");
      expect(itemIn(withAck({ alsoBefore: ["conversation", "search"] }), "privacy_review", both).state).toBe("confirmed");
      const two = withAck({ texts: { it: "Ho letto l'[informativa privacy]", en: "I have read the [privacy notice]" } });
      expect(itemIn(withAck({ texts: { en: "I have read the [privacy notice]", it: "Ho letto l'[informativa privacy]" } }), "privacy_review", confirmedOn(two, "privacy_review")).state).toBe("confirmed");
    });

    it("holds for everything else: texts, tone, sources, safeguards, the quality tests", () => {
      for (const x of [
        withAssistant({ disclaimer: "Risposte generate dall'intelligenza artificiale." }),
        withAssistant({ sourceIds: ["src_9"], groundedOnly: true, moderation: false, promptInjection: false }),
        ready({ template: null, tags: new Set(), suites: [], writers: [], handoffWebhooks: 3, evalPassPercent: 50 }),
        // The same models in another order.
        withFlows({ models: [...f.models].reverse() }),
      ])
        expect(itemIn(x, "privacy_review", c).state).toBe("confirmed");
      // The same sites in another order.
      const two = withWidget({ allowedOrigins: [ORIGIN, "https://www.altro-ente.example"] });
      expect(itemIn(withWidget({ allowedOrigins: ["https://www.altro-ente.example", ORIGIN] }), "privacy_review", confirmedOn(two, "privacy_review")).state).toBe("confirmed");
    });
  });

  it("minors: the safeguards and the models that may write the answers", () => {
    const ctx = ready();
    const c = confirmedOn(ctx, "minors_safeguards");
    expect(itemIn(ctx, "minors_safeguards", c).state).toBe("confirmed");
    expect(itemIn(withAssistant({ promptInjection: false }), "minors_safeguards", c).state).toBe("todo");
    expect(itemIn(ready({ writerKeys: ["k-2", "k-main"] }), "minors_safeguards", c).state).toBe("todo");
    // A model the address guard refuses, or that failed, for now: still the models configured, still confirmed.
    expect(itemIn(ready({ writers: [] }), "minors_safeguards", c).state).toBe("confirmed");
  });

  it("a confirmation from before fingerprints counts once more only after a person confirms again", () => {
    const ctx = ready();
    const legacy = new Map([["privacy_review", { by: "DPO", at: "2026-12-01T10:00:00.000Z", note: null, scope: "widget" as const, fingerprint: null }]]);
    expect(itemIn(ctx, "privacy_review", legacy)).toMatchObject({ state: "todo", confirmation: { by: "DPO", outdated: true } });
  });

  it("another reason to be open is another item: a confirmation of one does not hold for the other", () => {
    const def = checkById("model")!;
    expect(fingerprint(def, ready(), "quotes_only")).not.toBe(fingerprint(def, ready(), "other"));
  });
});

describe("the model that answers first", () => {
  const registry = (d: Record<string, unknown>) =>
    new ModelRegistry({ deployments: [{ id: "main", provider: "openai-compatible", model: "m1", baseUrl: "http://10.0.0.5:8000/v1", requiresKey: false, ...d }, { id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["main", "extractive"] } });
  const keyOf = (d: Record<string, unknown> = {}) => registry(d).firstModel("standard")!.key;

  it("has a key that changes with the model or the address, not with the API key", () => {
    expect(registry({}).firstModel("standard")).toMatchObject({ id: "main", provider: "openai-compatible", model: "m1" });
    expect(keyOf({ apiKey: "sk-one" })).toBe(keyOf({ apiKey: "sk-two" }));
    expect(keyOf({ model: "m2" })).not.toBe(keyOf());
    expect(keyOf({ baseUrl: "http://10.0.0.6:8000/v1" })).not.toBe(keyOf());
    // Quotes only, when no language model can answer.
    expect(registry({ provider: "anthropic", requiresKey: undefined }).firstModel("standard")).toMatchObject({ id: "extractive" });
    expect(registry({}).describe().find((a) => a.alias === "standard")!.firstModelKey).toBe(keyOf());
  });
});

describe("days to a model's end date", () => {
  it("count from today in the viewer's time zone; an unknown or missing one is UTC", () => {
    // 23:30 UTC on the 7th is already the 8th in Rome.
    const now = new Date("2026-12-07T23:30:00Z");
    expect(todayIn("Europe/Rome", now)).toBe("2026-12-08");
    expect(daysUntil("2026-12-08", now, "Europe/Rome")).toBe(0);
    expect(daysUntil("2026-12-08", now, "UTC")).toBe(1);
    expect(daysUntil("2026-12-08", now)).toBe(1);
    expect(daysUntil("2026-12-08", now, "Nowhere/Nothing")).toBe(1);
    expect(availabilityOf("2026-12-07", 30, now, "Europe/Rome")).toEqual({ availability: "expired", daysLeft: -1 });
    expect(availabilityOf("2026-12-07", 30, now, "UTC")).toEqual({ availability: "expiring", daysLeft: 0 });
  });
});

describe.skipIf(!DB)("readiness review: API (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let tenantId: string;
  let otherKey: string;
  const tokens: Partial<Record<Role, string>> = {};

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  /** A tenant of its own for each scenario: its connections decide which model answers first. */
  const tenant = async (name: string) => {
    const id = await createTenant(sql, name);
    const k = generateAdminKey();
    await insertAdminKey(sql, id, "test", k.hash, k.prefix);
    const admin = async (method: string, path: string, body?: unknown, status = 200) => {
      const r = await call(k.key, method, path, body);
      expect(r.status, `${method} ${path} ${JSON.stringify(r.body)}`).toBe(status);
      return r.body;
    };
    const readiness = async (widgetId: string, id: string, query = ""): Promise<ReadinessItem> => (await admin("GET", `/widgets/${widgetId}/readiness${query}`)).items.find((i: ReadinessItem) => i.id === id);
    const widget = async (assistant: Record<string, unknown>) => {
      const a = await admin("POST", "/assistants", assistant, 201);
      return { a, w: (await admin("POST", "/widgets", { assistantId: a.id, name: String(assistant.name), allowedOrigins: [ORIGIN] }, 201)).widget };
    };
    const connection = (name: string, model: string, extra: Record<string, unknown> = {}) =>
      admin("POST", "/model-connections", { name, provider: "openai-compatible", baseUrl: "https://api.example.com/v1", model, outputMarking: "upstream", ...extra }, 201);
    /** A suite with one case and a run that passed, recorded as a real run records it (the model that answers first now). */
    const passedRun = async (assistantId: string, firstModel: "now" | "none" = "now") => {
      const suite = await admin("POST", "/evals", { name: `Suite ${assistantId}`, assistantId }, 201);
      const cases = await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Orari?" }] }, 201);
      const first = firstModel === "now" ? s.models.forTenant(id).firstModel("standard") : null;
      const runId = `evr_${suite.id}`;
      await sql`INSERT INTO eval_runs (id, tenant_id, suite_id, assistant_id, assistant_version, status, total, created_at, first_model)
        VALUES (${runId}, ${id}, ${suite.id}, ${assistantId}, 1, 'completed', 1, now(), ${first ? sql.json(first as never) : null})`;
      await sql`INSERT INTO eval_results (run_id, case_id, question, answer, outcome, passed, score) VALUES (${runId}, ${(cases.items ?? cases)[0].id}, 'q', 'a', 'answer', true, 1)`;
      return suite;
    };
    /** Confirms the item as the panel does: with the fingerprint and revision of what it shows. */
    const confirm = async (widgetId: string, check: string, note: string | null = null) => {
      const shown = await readiness(widgetId, check);
      return admin("POST", `/widgets/${widgetId}/readiness/confirm`, { check, note, fingerprint: shown.fingerprint, revision: shown.revision });
    };
    return { id, key: k.key, admin, readiness, widget, connection, passedRun, confirm };
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", MODEL_EXPIRY_WARNING_DAYS: "30" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune A");
    const k2 = generateAdminKey();
    await insertAdminKey(sql, await createTenant(sql, "Comune B"), "other", k2.hash, k2.prefix);
    otherKey = k2.key;
    for (const role of ["owner", "admin", "editor", "analyst", "agent", "viewer"] as Role[]) {
      const user = await createUser(sql, tenantId, { email: `${role}@comune.example`, name: role, role });
      tokens[role] = (await redeemLoginCode(sql, await createLoginCode(sql, user!.id), 1, { ip: null, userAgent: null }))!.token;
    }
  });
  afterAll(async () => {
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql?.end({ timeout: 5 });
    }
  });

  it("a confirmed notice opens again when its text changes, keeps who confirmed it, and holds again once confirmed", async () => {
    const t = await tenant("Notice");
    const { a, w } = await t.widget({ name: "Notice", disclaimer: "Servizio a cura del Comune." });
    expect((await t.readiness(w.id, "ai_disclosure")).reason).toBe("custom_text");
    expect(await t.confirm(w.id, "ai_disclosure", "testo v1")).toMatchObject({ note: "testo v1", outdated: false });
    expect(await t.readiness(w.id, "ai_disclosure")).toMatchObject({ state: "confirmed", confirmation: { note: "testo v1", outdated: false } });
    // Another text nobody read.
    await t.admin("PATCH", `/assistants/${a.id}`, { disclaimer: "Per assistenza scrivere all'URP." });
    expect(await t.readiness(w.id, "ai_disclosure")).toMatchObject({ state: "todo", confirmable: true, params: { text: "Per assistenza scrivere all'URP." }, confirmation: { note: "testo v1", outdated: true } });
    await t.confirm(w.id, "ai_disclosure", "testo v2");
    expect(await t.readiness(w.id, "ai_disclosure")).toMatchObject({ state: "confirmed", confirmation: { note: "testo v2", outdated: false } });
    // A text that says it: done by itself, nothing to confirm.
    await t.admin("PATCH", `/assistants/${a.id}`, { disclaimer: "Risposte generate dall'intelligenza artificiale." });
    expect(await t.readiness(w.id, "ai_disclosure")).toMatchObject({ state: "ok", reason: "says_ai", confirmation: null });
  });

  it("refuses a confirmation for an item that is not open, so none waits to close it later", async () => {
    const t = await tenant("Hidden");
    const { a, w } = await t.widget({ name: "Hidden", modelAlias: "standard" });
    await t.connection("Primo", "m-primo");
    expect((await t.readiness(w.id, "model")).state).toBe("ok");
    // The reviewer's case: accepted on an item that is ok, it would have closed "quotes only" later.
    const r = await call(t.key, "POST", `/widgets/${w.id}/readiness/confirm`, { check: "model", note: "test", fingerprint: "x", revision: 0 });
    expect([r.status, r.body.error.details]).toEqual([409, { reason: "not_open", state: "ok" }]);
    expect((await sql`SELECT 1 FROM readiness_confirmations WHERE widget_id = ${w.id}`).length).toBe(0);
    await sql`UPDATE model_connections SET enabled = false WHERE tenant_id = ${t.id}`;
    await s.connections.refresh();
    expect(await t.readiness(w.id, "model")).toMatchObject({ state: "todo", reason: "quotes_only", confirmation: null });
    // Confirmed once: a second confirmation is refused too.
    await t.confirm(w.id, "model", "solo citazioni");
    expect((await call(t.key, "POST", `/widgets/${w.id}/readiness/confirm`, { check: "model", fingerprint: "x", revision: 0 })).body.error.details).toEqual({ reason: "not_open", state: "confirmed" });
    // A check that is not on this widget's list (minors: no tag).
    expect((await call(t.key, "POST", `/widgets/${w.id}/readiness/confirm`, { check: "minors_safeguards", fingerprint: "x", revision: 0 })).body.error.details).toEqual({ reason: "not_open", state: "not_applicable" });
    // Another alias: the confirmation is outdated and can be given again.
    await t.admin("PATCH", `/assistants/${a.id}`, { modelAlias: "fast" });
    expect(await t.readiness(w.id, "model")).toMatchObject({ state: "todo", confirmation: { note: "solo citazioni", outdated: true } });
    await t.confirm(w.id, "model", "anche fast");
    expect((await t.readiness(w.id, "model")).state).toBe("confirmed");
  });

  it("the data-protection review holds through saves of nothing, the greeting or the tone; opens on what changes the processing", async () => {
    const t = await tenant("Privacy");
    const { a, w } = await t.widget({ name: "Privacy" });
    const item = () => t.readiness(w.id, "privacy_review");
    await t.confirm(w.id, "privacy_review", "Parere DPO");
    expect((await item()).state).toBe("confirmed");
    // Saves that change nothing of how visitors' data is processed (each still makes a new assistant version).
    await t.admin("PATCH", `/assistants/${a.id}`, {});
    await t.admin("PATCH", `/assistants/${a.id}`, { greeting: "Buongiorno! Come posso aiutarla?" });
    await t.admin("PATCH", `/assistants/${a.id}`, { style: { tone: "formal" } });
    await t.admin("PATCH", `/widgets/${w.id}`, { name: "Privacy, sito" });
    await t.admin("POST", "/webhooks", { url: "https://siem.example/hook", events: ["audit.recorded", "source.synced"] }, 201);
    expect((await t.admin("GET", `/assistants/${a.id}`)).version).toBeGreaterThan(a.version);
    expect(await item()).toMatchObject({ state: "confirmed", confirmation: { note: "Parere DPO", outdated: false } });
    // Each of these opens it again; a person confirms it again before the next.
    const reopens = async (what: string, change: () => Promise<unknown>) => {
      await change();
      expect(await item(), what).toMatchObject({ state: "todo", confirmation: { outdated: true } });
      await t.confirm(w.id, "privacy_review", what);
      expect((await item()).state, what).toBe("confirmed");
    };
    await reopens("memoria", () => t.admin("PATCH", `/assistants/${a.id}`, { memory: true }));
    await reopens("mascheramento", () => t.admin("PATCH", `/assistants/${a.id}`, { redactPii: !a.redactPii }));
    await reopens("conservazione", () => t.admin("PATCH", "/settings", { retentionDays: 30 }));
    await reopens("analisi settimanale", () => t.admin("PATCH", "/settings", { weeklyDigest: true }));
    await reopens("webhook", () => t.admin("POST", "/webhooks", { url: "https://crm.example/hook", events: ["message.completed"] }, 201));
    await reopens("connessione", () => t.connection("Primo", "m-primo"));
    await reopens("azione", async () => {
      const action = await t.admin("POST", "/actions", { name: "stato_pratica", title: "Stato pratica", description: "Lo stato di una pratica.", url: "https://api.comune.example/pratiche" }, 201);
      await t.admin("PATCH", `/assistants/${a.id}`, { actionIds: [action.id] });
    });
    await reopens("allegati", () => t.admin("PATCH", `/widgets/${w.id}`, { features: { ...w.features, attachments: true } }));
    const theme = (x: Record<string, unknown>) => t.admin("PATCH", `/widgets/${w.id}`, { theme: { ...w.theme, privacyUrl: "https://www.comune.example/privacy", ...x } });
    await reopens("informativa", () => theme({}));
    await reopens("presa visione", () => theme({ privacyAck: { enabled: true, texts: {}, reaskDays: null } }));
    await reopens("testo della presa visione", () => theme({ privacyAck: { enabled: true, texts: { it: "Ho letto l'[informativa privacy] del Comune" }, reaskDays: null } }));
    await reopens("presa visione ogni 180 giorni", () => theme({ privacyAck: { enabled: true, texts: { it: "Ho letto l'[informativa privacy] del Comune" }, reaskDays: 180 } }));
    // The same settings saved again: kept.
    await theme({ privacyAck: { enabled: true, texts: { it: "Ho letto l'[informativa privacy] del Comune" }, reaskDays: 180 } });
    expect((await item()).state).toBe("confirmed");
  });

  it("opens a confirmation from before fingerprints once; the safeguards item is accepted with a note", async () => {
    const t = await tenant("Legacy");
    const { a, w } = await t.widget({ name: "Legacy", templateId: "public-services", guardrails: { moderation: false, promptInjection: true }, redactPii: true });
    await t.confirm(w.id, "privacy_review", "Parere DPO");
    await sql`UPDATE readiness_confirmations SET fingerprint = NULL WHERE widget_id = ${w.id}`;
    expect(await t.readiness(w.id, "privacy_review")).toMatchObject({ state: "todo", confirmation: { note: "Parere DPO", outdated: true } });
    await t.confirm(w.id, "privacy_review", "Parere DPO");
    expect((await t.readiness(w.id, "privacy_review")).state).toBe("confirmed");

    expect(await t.readiness(w.id, "safeguards")).toMatchObject({ state: "todo", reason: "off", confirmable: true });
    await t.confirm(w.id, "safeguards", "moderazione del fornitore");
    expect(await t.readiness(w.id, "safeguards")).toMatchObject({ state: "confirmed", confirmation: { note: "moderazione del fornitore" } });
    // Another safeguard turned off: not what was accepted.
    await t.admin("PATCH", `/assistants/${a.id}`, { redactPii: false });
    expect(await t.readiness(w.id, "safeguards")).toMatchObject({ state: "todo", confirmation: { outdated: true } });
  });

  it("a quality-test run records the model that answered first; another one first makes it out of date", async () => {
    const t = await tenant("Run");
    const { a, w } = await t.widget({ name: "Run", modelAlias: "standard", followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } });
    const suite = await t.admin("POST", "/evals", { name: "Orari", assistantId: a.id }, 201);
    await t.admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Orari del Comune?" }] }, 201);
    const run = await t.admin("POST", `/evals/${suite.id}/runs`, {}, 202);
    const worker = new JobWorker(sql, s.log, { ingest_source: async () => {}, deliver_webhook: async () => {}, run_eval: (job) => runEvalJob({ sql, models: s.models, log: s.log }, job) });
    while (await worker.tick(["run_eval"])) {
      /* drain */
    }
    const [row] = await sql<{ first_model: { id: string; key: string } | null }[]>`SELECT first_model FROM eval_runs WHERE id = ${run.id}`;
    expect(row!.first_model).toMatchObject({ id: "extractive", key: s.models.forTenant(t.id).firstModel("standard")!.key });
    // Quotes only answered it, below the share or not: no claim about a model.
    const before = await t.readiness(w.id, "quality_tests");
    expect(before.reason).not.toBe("model_changed");
    // A language model now answers first: the run says nothing about it.
    await t.connection("Primo", "m-primo");
    await s.connections.refresh();
    expect(await t.readiness(w.id, "quality_tests")).toMatchObject({ state: "todo", reason: "model_changed", params: { suite: "Orari", model: "Primo", from: null } });
  });

  it("quality tests are out of date when another connection answers first: turned off, reordered or deleted", async () => {
    const t = await tenant("Failover");
    const { a, w } = await t.widget({ name: "Failover", modelAlias: "standard" });
    const first = await t.connection("Primo", "m-primo");
    const second = await t.connection("Secondo", "m-secondo");
    await s.connections.refresh();
    await t.passedRun(a.id);
    expect((await t.readiness(w.id, "quality_tests")).state).toBe("ok");
    // Turned off: "Secondo", never tested as the model that answers, answers now.
    await t.admin("PATCH", `/model-connections/${first.id}`, { enabled: false });
    expect(await t.readiness(w.id, "quality_tests")).toMatchObject({ state: "todo", reason: "model_changed", params: { model: "Secondo", from: "Primo" } });
    await t.admin("PATCH", `/model-connections/${first.id}`, { enabled: true });
    expect((await t.readiness(w.id, "quality_tests")).state).toBe("ok");
    // A saved order with "Secondo" first.
    await t.admin("PUT", "/model-orders/standard", { order: [second.id, first.id], unused: [] });
    expect(await t.readiness(w.id, "quality_tests")).toMatchObject({ state: "todo", reason: "model_changed", params: { model: "Secondo", from: "Primo" } });
    await t.admin("DELETE", "/model-orders/standard", undefined, 204);
    expect((await t.readiness(w.id, "quality_tests")).state).toBe("ok");
    // A failover after the first changes nothing; deleting the first does.
    await t.admin("PATCH", `/model-connections/${second.id}`, { model: "m-secondo-2" });
    expect((await t.readiness(w.id, "quality_tests")).state).toBe("ok");
    await t.admin("DELETE", `/model-connections/${first.id}`, undefined, 204);
    // The connection is gone: the run names its model.
    expect(await t.readiness(w.id, "quality_tests")).toMatchObject({ state: "todo", reason: "model_changed", params: { model: "Secondo", from: "m-primo" } });
    // A run before 1.0.43 did not record it: run it again once.
    const legacy = await tenant("Legacy run");
    const l = await legacy.widget({ name: "Legacy run", modelAlias: "standard" });
    await legacy.passedRun(l.a.id, "none");
    expect((await legacy.readiness(l.w.id, "quality_tests")).reason).toBe("model_not_recorded");
  });

  it("counts the days to a model's end date in the time zone asked for", async () => {
    const t = await tenant("Dates");
    const { w } = await t.widget({ name: "Dates", modelAlias: "standard" });
    const day = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    const c = await t.connection("Datato", "m-datato", { availableUntil: day });
    await s.connections.refresh();
    // Kiritimati (UTC+14) and Pago Pago (UTC-11) never share a date.
    const zones = ["Pacific/Kiritimati", "Pacific/Pago_Pago"];
    const fromList = [];
    for (const tz of zones) {
      const listed = (await t.admin("GET", `/model-connections?tz=${encodeURIComponent(tz)}`)).find((x: { id: string }) => x.id === c.id);
      const item = await t.readiness(w.id, "model_expiry", `?tz=${encodeURIComponent(tz)}`);
      const ov = await t.admin("GET", `/overview?days=7&tz=${encodeURIComponent(tz)}`);
      expect(listed.daysLeft, tz).toBe(daysUntil(day, new Date(), tz));
      expect((item.params.models as { daysLeft: number }[])[0]!.daysLeft, tz).toBe(listed.daysLeft);
      expect(ov.attention.expiringModels[0].daysLeft, tz).toBe(listed.daysLeft);
      fromList.push(listed.daysLeft);
    }
    expect(fromList[0]).toBeLessThan(fromList[1]);
    // Without one, or with one nobody knows: UTC.
    const utc = daysUntil(day, new Date(), "UTC");
    expect((await t.admin("GET", "/model-connections")).find((x: { id: string }) => x.id === c.id).daysLeft).toBe(utc);
    expect((await t.admin("GET", "/model-connections?tz=Nowhere%2FNothing")).find((x: { id: string }) => x.id === c.id).daysLeft).toBe(utc);
  });

  it("isolates tenants: another tenant cannot read, confirm or withdraw a widget's items", async () => {
    const admin = async (method: string, path: string, body?: unknown, status = 200) => {
      const r = await call(tokens.admin!, method, path, body);
      expect(r.status, JSON.stringify(r.body)).toBe(status);
      return r.body;
    };
    const a = await admin("POST", "/assistants", { name: "Isolated" }, 201);
    const w = (await admin("POST", "/widgets", { assistantId: a.id, name: "Isolated" }, 201)).widget;
    const shown = (await admin("GET", `/widgets/${w.id}/readiness`)).items.find((i: ReadinessItem) => i.id === "privacy_review");
    await admin("POST", `/widgets/${w.id}/readiness/confirm`, { check: "privacy_review", note: "A's DPO", fingerprint: shown.fingerprint, revision: shown.revision });
    expect((await call(otherKey, "GET", `/widgets/${w.id}/readiness`)).status).toBe(404);
    expect((await call(otherKey, "GET", `/readiness?assistantId=${a.id}`)).body.items).toEqual([]);
    expect((await call(otherKey, "GET", "/readiness")).body.items).toEqual([]);
    expect((await call(otherKey, "POST", `/widgets/${w.id}/readiness/confirm`, { check: "privacy_review", fingerprint: "x", revision: 0 })).status).toBe(404);
    expect((await call(otherKey, "POST", `/widgets/${w.id}/readiness/withdraw`, { check: "privacy_review", revision: 1 })).status).toBe(404);
    const rows = await sql`SELECT tenant_id, confirmed_by FROM readiness_confirmations WHERE widget_id = ${w.id}`;
    expect(rows.map((r) => `${r.tenant_id}:${r.confirmed_by}`)).toEqual([`${tenantId}:admin`]);
  });

  it("every route the readiness panel calls, for every role", async () => {
    const a = (await call(tokens.admin!, "POST", "/assistants", { name: "Roles" })).body;
    const w = (await call(tokens.admin!, "POST", "/widgets", { assistantId: a.id, name: "Roles" })).body.widget;
    const table: Record<string, string> = {};
    // The item as the panel shows it, read again before each change as the panel does.
    const shown = async (): Promise<ReadinessItem> => (await call(tokens.admin!, "GET", `/widgets/${w.id}/readiness`)).body.items.find((i: ReadinessItem) => i.id === "privacy_review");
    for (const role of Object.keys(tokens) as Role[]) {
      const t = tokens[role]!;
      const open = await shown();
      const res = [
        (await call(t, "GET", `/widgets/${w.id}/readiness`)).status,
        (await call(t, "GET", `/readiness?assistantId=${a.id}`)).status,
        (await call(t, "GET", "/readiness")).status,
        (await call(t, "GET", "/model-connections/output-markings")).status,
        (await call(t, "GET", "/evals")).status,
        (await call(t, "GET", "/assistants")).status,
        (await call(t, "POST", `/widgets/${w.id}/readiness/confirm`, { check: "privacy_review", fingerprint: open.fingerprint, revision: open.revision })).status,
        (await call(t, "POST", `/widgets/${w.id}/readiness/withdraw`, { check: "privacy_review", revision: (await shown()).revision })).status,
      ];
      table[role] = res.join(",");
    }
    expect(table).toEqual({
      owner: "200,200,200,200,200,200,200,204",
      admin: "200,200,200,200,200,200,200,204",
      editor: "200,200,200,200,200,200,403,403",
      analyst: "200,200,200,200,200,200,403,403",
      agent: "200,200,200,200,200,200,403,403",
      viewer: "200,200,200,200,200,200,403,403",
    });
    const log = (await call(tokens.admin!, "GET", "/audit-log?action=readiness")).body;
    expect(log.items.slice(0, 2).map((x: { action: string; actor: { name: string } }) => `${x.action}:${x.actor.name}`)).toEqual(["readiness.withdraw:admin@comune.example", "readiness.confirm:admin@comune.example"]);
  });
});
