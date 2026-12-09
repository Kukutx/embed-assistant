/**
 * Owner-only actions and the statistics-only `viewer` role, against Postgres (TEST_DATABASE_URL; the
 * schema is dropped and recreated). Every admin route is called as a viewer: what it may read answers
 * 200, everything else 403, and the lists that quote visitors come back empty.
 */
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROLE_PERMISSIONS, SsoConfigInput, type Role } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, createUser, redeemLoginCode } from "../src/auth/console.js";
import { canManageRole, routePermission } from "../src/auth/permissions.js";
import { loadConfig } from "../src/config.js";
import { encrypt } from "../src/lib/crypto.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp, registerRoutes } from "../src/http/app.js";
import { analyzeTopicsJob } from "../src/insights/topics.js";
import type { JobRow } from "../src/knowledge/jobs.js";
import { openApiDocument } from "../src/http/define.js";
import type { AppEnv, Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Op = { method: string; path: string; permission: string | null; ownerOnly: boolean };

/** Every admin route of the OpenAPI document, with its permission. */
function adminRoutes(): Op[] {
  const app = new Hono<AppEnv>();
  registerRoutes(app, { cfg: loadConfig({ SECRET_KEY: "x".repeat(32) }) } as unknown as Services, null as never);
  const doc = openApiDocument("http://localhost", "test") as { paths: Record<string, Record<string, Record<string, unknown>>> };
  return Object.entries(doc.paths).flatMap(([path, ops]) =>
    Object.entries(ops)
      .filter(([, op]) => "x-permission" in op)
      .map(([method, op]) => ({ method: method.toUpperCase(), path, permission: op["x-permission"] as string | null, ownerOnly: op["x-owner-only"] === true })),
  );
}

/** What a viewer may call: reading configuration and analytics, and the routes open to anyone signed in. */
const VIEWER_ROUTES = [
  "GET /v1/admin/actions",
  "GET /v1/admin/actions/{id}",
  "GET /v1/admin/assistant-templates",
  "GET /v1/admin/assistants",
  "GET /v1/admin/assistants/{id}",
  "GET /v1/admin/assistants/{id}/search",
  "GET /v1/admin/assistants/{id}/versions",
  // Typed suggestions only: one copied from Insights is masked when added.
  "GET /v1/admin/assistants/{id}/suggestions",
  "GET /v1/admin/assistants/{id}/versions/{version}",
  "GET /v1/admin/capacity",
  // No visitor text: the installation language, interface languages and a new assistant's built-in texts.
  "GET /v1/admin/defaults",
  "GET /v1/admin/eval-runs/{id}",
  "GET /v1/admin/evals",
  "GET /v1/admin/evals/{id}",
  "GET /v1/admin/evals/{id}/cases",
  "GET /v1/admin/evals/{id}/runs",
  "GET /v1/admin/insights",
  "GET /v1/admin/insights/topics",
  "GET /v1/admin/insights/topics/{id}",
  "GET /v1/admin/mcp-servers",
  "GET /v1/admin/mcp-servers/{id}",
  // Which tools are approved, as listed and as approved: tool definitions, no visitor text.
  "GET /v1/admin/mcp-servers/{id}/tools",
  "GET /v1/admin/me",
  "GET /v1/admin/me/security",
  // Each person's own sign-in (password, second factor, sessions): every role, viewers included.
  "PUT /v1/admin/me/password",
  "POST /v1/admin/me/totp",
  "POST /v1/admin/me/totp/confirm",
  "DELETE /v1/admin/me/totp",
  "POST /v1/admin/me/recovery-codes",
  "DELETE /v1/admin/me/sessions",
  "POST /v1/admin/me/passkeys/options",
  "POST /v1/admin/me/passkeys",
  "PATCH /v1/admin/me/passkeys/{id}",
  "DELETE /v1/admin/me/passkeys/{id}",
  "GET /v1/admin/model-connections",
  "GET /v1/admin/model-connections/location",
  "GET /v1/admin/model-connections/output-markings",
  "GET /v1/admin/model-orders",
  "GET /v1/admin/models",
  "GET /v1/admin/overview",
  "GET /v1/admin/playbooks",
  "GET /v1/admin/playbooks/{id}",
  "GET /v1/admin/readiness",
  "GET /v1/admin/sources",
  "GET /v1/admin/sources/{id}",
  "GET /v1/admin/sources/{id}/answers",
  "GET /v1/admin/sources/{id}/documents",
  "GET /v1/admin/usage",
  // Figures per bucket and group, with assistant, widget and model names: no visitor text.
  "GET /v1/admin/usage/export",
  "GET /v1/admin/webhooks",
  "GET /v1/admin/webhooks/{id}/deliveries",
  "GET /v1/admin/widgets",
  "GET /v1/admin/widgets/{id}",
  "GET /v1/admin/widgets/{id}/readiness",
  "GET /v1/admin/widgets/{id}/snippet",
  "POST /v1/admin/logout",
];

describe("roles", () => {
  it("gives the viewer statistics and configuration to read, nothing else", () => {
    expect([...ROLE_PERMISSIONS.viewer].sort()).toEqual(["analytics:read", "config:read"]);
    for (const target of ["owner", "admin", "editor", "analyst", "agent", "viewer"] as Role[]) expect(canManageRole("viewer", target)).toBe(false);
    expect(canManageRole("admin", "viewer")).toBe(true);
    expect(canManageRole("admin", "owner")).toBe(false);
    // Single sign-on can create viewers on first sign-in, never owners.
    expect(SsoConfigInput.parse({ issuer: "https://login.example.com", clientId: "x", autoProvisionRole: "viewer" }).autoProvisionRole).toBe("viewer");
    expect(SsoConfigInput.safeParse({ issuer: "https://login.example.com", clientId: "x", autoProvisionRole: "owner" }).success).toBe(false);
  });

  it("lists every route a viewer may call (a new one must be checked for visitors' words first)", () => {
    const open = adminRoutes()
      .filter((r) => r.permission === null || ROLE_PERMISSIONS.viewer.includes(r.permission as never))
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(open).toEqual([...VIEWER_ROUTES].sort());
  });

  it("marks the owner-only routes in the OpenAPI document", () => {
    const owner = adminRoutes().filter((r) => r.ownerOnly).map((r) => `${r.method} ${r.path}`).sort();
    expect(owner).toEqual(["DELETE /v1/admin/assistants/{id}", "DELETE /v1/admin/sso", "DELETE /v1/admin/widgets/{id}"]);
    expect(routePermission("DELETE", "/v1/admin/assistants/{id}")).toBe("config:write");
  });
});

describe.skipIf(!DB)("owner-only actions and the viewer role (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let tenantId: string;
  let adminKey: string;
  /** Session tokens of console users, by role. */
  const tokens: Record<string, string> = {};
  /** Ids to put in route paths. */
  const ids: Record<string, string> = {};

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; origin?: string | null } = {}) =>
    app.request(path, {
      method,
      headers: {
        ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const r = await req(method, `/v1/admin${path}`, { token, body, origin: null });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const as = (role: string) => (method: string, path: string, body?: unknown) => call(role === "key" ? adminKey : tokens[role]!, method, path, body);
  const admin = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await call(adminKey, method, path, body);
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body;
  };
  const visitor = async (method: string, path: string, token: string | null, body?: unknown) => {
    const r = await req(method, path, { token: token ?? undefined, body });
    const text = await r.text();
    expect(r.status, text).toBeLessThan(300);
    return text ? JSON.parse(text) : null;
  };
  const signIn = async (role: Role) => {
    const user = await createUser(sql, tenantId, { email: `${role}@comune.example`, name: `${role} user`, role });
    tokens[role] = (await redeemLoginCode(sql, await createLoginCode(sql, user!.id), 1, { ip: null, userAgent: null }))!.token;
  };
  const retention = async () => (await sql<{ retention_days: number | null }[]>`SELECT retention_days FROM tenants WHERE id = ${tenantId}`)[0]!.retention_days;
  /** A path with real ids, and the query a route needs. */
  const fill = (path: string) => {
    const rel = path.replace(/^\/v1\/admin/, "");
    const id = (kind: string) => ids[kind] ?? `${kind}_missing`;
    const first = rel.split("/")[1]!;
    const kind = { assistants: "assistant", widgets: "widget", sources: "source", actions: "action", playbooks: "playbook", "mcp-servers": "mcp", webhooks: "webhook", evals: "eval", "eval-runs": "evalRun", insights: "topic" }[first] ?? first;
    let out = rel.replace("{id}", id(kind)).replace("{version}", "1");
    if (rel === "/sources/{id}/answers") out = `/sources/${id("answersSource")}/answers`;
    const query: Record<string, string> = {
      "/assistants/{id}/search": "?q=carta",
      "/model-connections/location": "?provider=openai-compatible&baseUrl=https%3A%2F%2Fapi.example.com%2Fv1",
      "/overview": "?days=7&tz=Europe%2FRome",
      "/capacity": "?days=7&tz=Europe%2FRome",
      "/insights": "?days=30",
      "/usage/export": "?from=2026-12-01&by=assistant",
    };
    return out + (query[rel] ?? "");
  };

  beforeAll(async () => {
    sql = createSql(DB!, 8);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    for (const role of ["owner", "admin", "analyst", "viewer"] as const) await signIn(role);

    // One of each thing a viewer may read.
    const src = await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201);
    ids.source = src.id;
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Carta d'identità", content: "# Carta d'identità\n\nLa carta d'identità si richiede all'anagrafe su appuntamento." });
    ids.answersSource = (await admin("POST", "/sources", { name: "Risposte", type: "answers" }, 201)).id;
    const assistant = await admin("POST", "/assistants", { name: "Sportello", sourceIds: [src.id], queryRewrite: false, followUps: false }, 201);
    ids.assistant = assistant.id;
    const w = await admin("POST", "/widgets", { assistantId: assistant.id, name: "Sito", allowedOrigins: [ORIGIN] }, 201);
    ids.widget = w.widget.id;
    ids.action = (await admin("POST", "/actions", { name: "order_status", title: "Order", description: "Look up an order", url: "https://shop.example/o" }, 201)).id;
    ids.playbook = (await admin("POST", "/playbooks", { name: "refund_request", title: "Refunds", description: "When a customer asks for money back.", instructions: "1. Ask for the order number." }, 201)).id;
    ids.mcp = (await admin("POST", "/mcp-servers", { name: "docs", title: "Docs", url: "http://127.0.0.1:9/mcp" }, 201)).id;
    ids.webhook = (await admin("POST", "/webhooks", { url: "https://helpdesk.example/hook", events: ["handoff.requested"] }, 201)).webhook.id;
    const suite = await admin("POST", "/evals", { name: "Orari", assistantId: assistant.id }, 201);
    ids.eval = suite.id;
    await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Come si richiede la carta d'identità?" }] }, 201);
    ids.evalRun = (await admin("POST", `/evals/${suite.id}/runs`, {}, 202)).id;

    // What visitors wrote: a question with no knowledge (a gap), an answer rated down with a comment, a search that found nothing.
    const session = (await visitor("POST", "/v1/sessions", null, { widgetId: ids.widget, anonymousId: "visitor-roles-abcdefghijkl" })).token as string;
    const conv = (await visitor("POST", "/v1/conversations", session, {})).id as string;
    ids.conversation = conv;
    const run = (await visitor("POST", `/v1/conversations/${conv}/runs`, session, { content: "Quanto costa il parcheggio vicino al municipio?" })).run.id as string;
    for (let i = 0; i < 200; i++) {
      const r = await visitor("GET", `/v1/runs/${run}`, session);
      if (r.status !== "queued" && r.status !== "running") break;
      await sleep(25);
    }
    await sql`UPDATE messages SET feedback = 'down', feedback_comment = 'Non mi ha aiutato per niente' WHERE conversation_id = ${conv} AND role = 'assistant'`;
    await visitor("POST", "/v1/search", session, { query: "zzzz parcheggio inesistente" });
    // Topics a model named (also private ones, by a model on the network), and groups by shared words, which
    // take the name of their most frequent question; the oldest report predates `namedBy`.
    const suggestion = { action: "write", title: "Tariffe della sosta", outline: ["Orari e tariffe della sosta in centro"] };
    const topic = (name: string, extra: object = {}) => ({ name, questions: 3, conversations: 2, unanswered: 2, downvoted: 1, handoffs: 0, problemRate: 0.66, examples: ["Quanto costa il parcheggio vicino al municipio?"], relatedDocuments: [{ title: "Tributi", url: null }], suggestion, ...extra });
    const report = async (id: string, method: string, topics: object[], at: string, error: string | null = null) =>
      sql`INSERT INTO topic_reports (id, tenant_id, days, period_from, period_to, status, trigger, method, question_count, topics, summary, error, created_at, completed_at)
          VALUES (${id}, ${tenantId}, 30, now() - interval '30 days', now(), 'completed', 'manual', ${method}, 3, ${sql.json(topics as never)},
                  ${sql.json({ conversations: 2, questions: 3, resolutionRate: 0, satisfaction: 0, handoffs: 0 })}, ${error}, ${at}::timestamptz, now())`;
    await report("tpr_words", "model", [topic("Dove si paga il parcheggio residenti?")], "2026-01-01T00:00:00Z", "model reply not JSON: Dove si paga il parcheggio residenti?");
    await report("tpr_roles", "model", [
      topic("Parcheggi", { namedBy: "model" }),
      topic("Quanto costa il parcheggio vicino al municipio?", { private: true, namedBy: "question" }),
      topic("Anagrafe", { private: true, namedBy: "model" }),
    ], "2026-01-02T00:00:00Z");
    ids.topic = "tpr_roles";
    // The search is recorded without waiting for it.
    for (let i = 0; i < 100 && !(await sql`SELECT 1 FROM searches WHERE tenant_id = ${tenantId}`).length; i++) await sleep(20);
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  describe("owner-only actions", () => {
    it("lets only owners delete an assistant", async () => {
      const a = await admin("POST", "/assistants", { name: "Da eliminare", sourceIds: [] }, 201);
      const refused = await as("admin")("DELETE", `/assistants/${a.id}`);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatchObject({ code: "forbidden", details: { role: "admin", reason: "owner_only", action: "assistants.delete" } });
      expect((await as("admin")("GET", `/assistants/${a.id}`)).status).toBe(200);
      expect((await as("owner")("DELETE", `/assistants/${a.id}`)).status).toBe(204);
    });

    it("lets only owners delete a widget", async () => {
      const w = await admin("POST", "/widgets", { assistantId: ids.assistant, name: "Da eliminare", allowedOrigins: [ORIGIN] }, 201);
      const refused = await as("admin")("DELETE", `/widgets/${w.widget.id}`);
      expect(refused.status).toBe(403);
      expect(refused.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "widgets.delete" });
      expect((await as("admin")("GET", `/widgets/${w.widget.id}`)).status).toBe(200);
      // An admin key acts as an owner.
      expect((await as("key")("DELETE", `/widgets/${w.widget.id}`)).status).toBe(204);
    });

    it("lets only owners change the retention period, and others save the rest", async () => {
      expect((await as("owner")("PATCH", "/settings", { retentionDays: 90 })).status).toBe(200);
      const changed = await as("admin")("PATCH", "/settings", { retentionDays: 30, weeklyDigest: true });
      expect(changed.status).toBe(403);
      expect(changed.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "settings.retention" });
      expect(await retention()).toBe(90);
      // Nothing of a refused save is written.
      expect((await as("admin")("GET", "/settings")).body.weeklyDigest).toBe(false);
      // Back to the server default is a change too.
      expect((await as("admin")("PATCH", "/settings", { retentionDays: null })).status).toBe(403);
      // The same value, as a form sends it with the other fields: saved.
      const same = await as("admin")("PATCH", "/settings", { retentionDays: 90, dailyTokenBudget: 5000, weeklyDigest: true });
      expect(same.status).toBe(200);
      expect(same.body).toMatchObject({ retentionDays: 90, dailyTokenBudget: 5000, weeklyDigest: true });
      // Without the field: saved.
      expect((await as("admin")("PATCH", "/settings", { dailyTokenBudget: 6000 })).body.dailyTokenBudget).toBe(6000);
      expect((await as("owner")("PATCH", "/settings", { retentionDays: null })).body.retentionDays).toBeNull();
      expect((await as("key")("PATCH", "/settings", { retentionDays: 180 })).body.retentionDays).toBe(180);
    });

    it("keeps deleting one conversation and erasing one person's data with admins", async () => {
      const session = (await visitor("POST", "/v1/sessions", null, { widgetId: ids.widget, anonymousId: "visitor-erase-abcdefghijklm" })).token as string;
      const one = (await visitor("POST", "/v1/conversations", session, {})).id as string;
      expect((await as("admin")("DELETE", `/conversations/${one}`)).status).toBe(204);
      await visitor("POST", "/v1/conversations", session, {});
      const erased = await as("admin")("DELETE", `/subjects/${encodeURIComponent("anon:visitor-erase-abcdefghijklm")}`);
      expect(erased.status).toBe(200);
      expect(erased.body.deletedConversations).toBe(1);
    });

    it("masks personal data in questions copied from visitors, not in what staff write", async () => {
      const copied = await as("admin")("PUT", `/sources/${ids.answersSource}/answers`, { question: "Scrivo da mario.rossi@example.com: come rinnovo la carta?", answer: "All'anagrafe, su appuntamento.", fromVisitor: true });
      expect(copied.status).toBe(200);
      expect(copied.body.question).toBe("Scrivo da [email]: come rinnovo la carta?");
      const written = await as("admin")("PUT", `/sources/${ids.answersSource}/answers`, { question: "Si scrive a anagrafe@comune.example?", answer: "Sì." });
      expect(written.body.question).toBe("Si scrive a anagrafe@comune.example?");
      const cases = await as("admin")("POST", `/evals/${ids.eval}/cases`, { cases: [{ question: "Il mio codice fiscale è RSSMRA80A01H501U, posso votare?", fromVisitor: true }] });
      expect(cases.status).toBe(201);
      expect(cases.body.items[0].question).toBe("Il mio codice fiscale è [tax id], posso votare?");
      const read = JSON.stringify([(await as("viewer")("GET", `/sources/${ids.answersSource}/answers`)).body, (await as("viewer")("GET", `/evals/${ids.eval}/cases`)).body]);
      expect(read).not.toMatch(/mario\.rossi|RSSMRA/);
    });

    it("names the action when an admin manages a full-access key", async () => {
      const refused = await as("admin")("POST", "/keys", { name: "Bridge", scopes: ["admin"] });
      expect(refused.status).toBe(403);
      expect(refused.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "keys.admin" });
    });
  });

  describe("viewer", () => {
    const viewer = as("viewer");

    it("signs in with statistics and configuration to read", async () => {
      const me = await viewer("GET", "/me");
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({ role: "viewer", permissions: ["config:read", "analytics:read"] });
    });

    it("answers 200 on every route a viewer may read", async () => {
      const reads = adminRoutes().filter((r) => VIEWER_ROUTES.includes(`${r.method} ${r.path}`) && r.method === "GET");
      expect(reads.length).toBe(VIEWER_ROUTES.filter((x) => x.startsWith("GET ")).length);
      const failed: string[] = [];
      for (const r of reads) {
        const res = await viewer("GET", fill(r.path));
        if (res.status !== 200) failed.push(`${r.path} → ${res.status} ${JSON.stringify(res.body)}`);
      }
      expect(failed).toEqual([]);
    });

    it("refuses every other admin route with 403, before reading the request", async () => {
      const others = adminRoutes().filter((r) => !VIEWER_ROUTES.includes(`${r.method} ${r.path}`));
      expect(others.length).toBeGreaterThan(70);
      const wrong: string[] = [];
      for (const r of others) {
        const res = await viewer(r.method, fill(r.path).replace(/\{\w+\}/g, "x"), r.method === "GET" || r.method === "DELETE" ? undefined : {});
        if (res.status !== 403 || res.body?.error?.details?.role !== "viewer") wrong.push(`${r.method} ${r.path} → ${res.status}`);
      }
      expect(wrong).toEqual([]);
      // Nothing was changed on the way.
      expect((await as("admin")("GET", `/assistants/${ids.assistant}`)).status).toBe(200);
    });

    it("gets the figures of Insights without the visitors' own words", async () => {
      const ins = (await viewer("GET", "/insights?days=30")).body;
      expect(ins.quotesWithheld).toBe(true);
      expect(ins.topQuestions).toEqual([]);
      expect(ins.knowledgeGaps).toEqual([]);
      expect(ins.downvoted).toEqual([]);
      expect(ins.searches.gaps).toEqual([]);
      expect(ins.questions).toBeGreaterThan(0);
      expect(ins.unanswered).toBeGreaterThan(0);
      expect(ins.feedbackDown).toBe(1);
      expect(ins.searches).toMatchObject({ count: 1, withoutResults: 1 });
      expect(JSON.stringify(ins)).not.toMatch(/parcheggio|Non mi ha aiutato/);
    });

    it("gets topic figures and the names a model gave, without visitors' questions", async () => {
      const list = (await viewer("GET", "/insights/topics")).body.items;
      const one = (await viewer("GET", `/insights/topics/${ids.topic}`)).body;
      expect(list.map((r: { id: string }) => r.id)).toEqual(["tpr_roles", "tpr_words"]);
      for (const r of [list[0], one]) {
        expect(r.quotesWithheld).toBe(true);
        // A model's name and suggestion stay, also on a private topic (a model on the network named it).
        expect(r.topics[0]).toMatchObject({ name: "Parcheggi", questions: 3, unanswered: 2, examples: [], suggestion: { title: "Tariffe della sosta" } });
        expect(r.topics[2]).toMatchObject({ name: "Anagrafe", private: true, examples: [], suggestion: { title: "Tariffe della sosta" } });
        // A group named after a visitor's question loses the name and the suggestion written from it.
        expect(r.topics[1]).toMatchObject({ name: "", questions: 3, private: true, examples: [], suggestion: null, relatedDocuments: [{ title: "Tributi", url: null }] });
      }
      // A report from before `namedBy`: names withheld, and the error, which may quote a question.
      expect(list[1]).toMatchObject({ status: "completed", error: null });
      expect(list[1].topics[0]).toMatchObject({ name: "", questions: 3, examples: [], suggestion: null });
      expect(JSON.stringify(list)).not.toMatch(/parcheggio/i);
    });

    it("does not get the names a new analysis took from visitors' questions", async () => {
      // No language model here: the analysis groups by shared words and names each group after its top question.
      const started = (await as("admin")("POST", "/insights/topics", { days: 30 })).body;
      const [job] = await sql<JobRow[]>`SELECT id, tenant_id, type, payload, attempts FROM jobs WHERE type = 'analyze_topics' AND payload->>'reportId' = ${started.id}`;
      await analyzeTopicsJob({ sql, models: s.models, log: s.log, publicBaseUrl: "https://assist.example" }, job!);
      const full = (await as("admin")("GET", `/insights/topics/${started.id}`)).body;
      expect(full).toMatchObject({ status: "completed", method: "keywords" });
      const asked = full.topics.find((t: { name: string }) => t.name === "Quanto costa il parcheggio vicino al municipio?");
      expect(asked).toMatchObject({ namedBy: "question" });
      const seen = (await viewer("GET", `/insights/topics/${started.id}`)).body;
      expect(seen.topics.every((t: { name: string; namedBy: string }) => t.name === "" && t.namedBy === "question")).toBe(true);
      expect(JSON.stringify(seen)).not.toMatch(/parcheggio/i);
    });

    it("is offered wherever roles are assigned", async () => {
      const invited = await as("admin")("POST", "/users", { email: "manager@comune.example", name: "Manager", role: "viewer" });
      expect(invited.status).toBe(201);
      expect(invited.body.role).toBe("viewer");
      // A role change ends the person's sessions: done on the invited person, not on a signed-in one.
      expect((await as("admin")("PATCH", `/users/${invited.body.id}`, { role: "analyst" })).body.role).toBe("analyst");
      expect((await as("admin")("PATCH", `/users/${invited.body.id}`, { role: "viewer" })).body.role).toBe("viewer");
      // A viewer manages nobody.
      expect((await viewer("POST", "/users", { email: "other@comune.example", role: "viewer" })).status).toBe(403);
    });
  });

  describe("roles that read conversations", () => {
    it("still get the lists that quote visitors", async () => {
      for (const role of ["admin", "analyst", "key"]) {
        const ins = (await as(role)("GET", "/insights?days=30")).body;
        expect(ins.quotesWithheld).toBeUndefined();
        expect(ins.topQuestions.map((q: { question: string }) => q.question)).toContain("Quanto costa il parcheggio vicino al municipio?");
        expect(ins.knowledgeGaps.length).toBeGreaterThan(0);
        expect(ins.downvoted[0].comment).toBe("Non mi ha aiutato per niente");
        expect(ins.searches.gaps[0].question).toBe("zzzz parcheggio inesistente");
        const all = (await as(role)("GET", "/insights/topics")).body.items;
        const topics = ["tpr_roles", "tpr_words"].map((id) => all.find((r: { id: string }) => r.id === id));
        expect(all.some((r: { quotesWithheld?: boolean }) => r.quotesWithheld)).toBe(false);
        expect(topics[0].topics[0].examples).toEqual(["Quanto costa il parcheggio vicino al municipio?"]);
        expect(topics[0].topics[1]).toMatchObject({ name: "Quanto costa il parcheggio vicino al municipio?", suggestion: { title: "Tariffe della sosta" } });
        expect(topics[1]).toMatchObject({ error: "model reply not JSON: Dove si paga il parcheggio residenti?" });
        expect(topics[1].topics[0].name).toBe("Dove si paga il parcheggio residenti?");
      }
    });
  });

  // Last: removing single sign-on ends every console session.
  describe("single sign-on provider", () => {
    it("lets only owners switch single sign-on off", async () => {
      await sql`INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id) VALUES (${tenantId}, true, 'https://login.example.com', 'console')`;
      const save = (role: string, enabled: boolean) => as(role)("PUT", "/sso", { enabled, issuer: "https://login.example.com", clientId: "console" });
      try {
        // People who sign in only through it would be locked out.
        const refused = await save("admin", false);
        expect(refused.status).toBe(403);
        expect(refused.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "sso.disable" });
        // Unchanged, or by an owner: past the check (the test provider cannot be reached, hence 400).
        expect((await save("admin", true)).status).toBe(400);
        expect((await save("owner", false)).status).toBe(400);
        // Already off: an admin may send it unchanged; switching it on is an owner's too.
        await sql`UPDATE sso_configs SET enabled = false WHERE tenant_id = ${tenantId}`;
        expect((await save("admin", false)).status).toBe(400);
        const on = await save("admin", true);
        expect(on.status).toBe(403);
        expect(on.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "sso.settings" });
        expect((await save("owner", true)).status).toBe(400);
        expect((await sql<{ enabled: boolean }[]>`SELECT enabled FROM sso_configs WHERE tenant_id = ${tenantId}`)[0]?.enabled).toBe(false);
      } finally {
        await sql`DELETE FROM sso_configs WHERE tenant_id = ${tenantId}`;
      }
    });

    it("lets only owners change any other single sign-on setting", async () => {
      const domains = ["comune.example", "uffici.example"];
      await sql`
        INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id, client_secret_enc, allowed_domains, auto_provision_role)
        VALUES (${tenantId}, true, 'https://login.example.com', 'console', ${encrypt(s.secretsKey, "client-secret-1")}, ${domains}, 'editor')`;
      const saved = { enabled: true, issuer: "https://login.example.com", clientId: "console", allowedDomains: domains, autoProvisionRole: "editor" };
      const save = (role: string, change: object) => as(role)("PUT", "/sso", { ...saved, ...change });
      try {
        // A wrong client, secret or e-mail domain locks everyone out of signing in with it.
        for (const change of [{ clientId: "console-2" }, { clientSecret: "client-secret-2" }, { allowedDomains: ["comune.example"] }, { autoProvisionRole: null }, { autoProvisionRole: "viewer" }]) {
          const refused = await save("admin", change);
          expect(refused.status, JSON.stringify(change)).toBe(403);
          expect(refused.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "sso.settings" });
        }
        // The saved values, the domains in another order: past the check (the test provider cannot be reached, hence 400).
        for (const change of [{}, { allowedDomains: [...domains].reverse() }]) {
          expect((await save("admin", change)).status, JSON.stringify(change)).toBe(400);
        }
        // The stored secret too is refused: a different answer for the right one would confirm a guess.
        const guessed = await save("admin", { clientSecret: "client-secret-1" });
        expect(guessed.status).toBe(403);
        expect(guessed.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "sso.settings" });
        expect((await save("owner", { clientSecret: "client-secret-1" })).status).toBe(400);
        expect((await save("owner", { clientId: "console-2", clientSecret: "client-secret-2" })).status).toBe(400);
        expect((await sql<{ client_id: string }[]>`SELECT client_id FROM sso_configs WHERE tenant_id = ${tenantId}`)[0]?.client_id).toBe("console");
      } finally {
        await sql`DELETE FROM sso_configs WHERE tenant_id = ${tenantId}`;
      }
    });

    it("lets only owners change or remove the single sign-on provider", async () => {
      const issuer = async () => (await sql<{ issuer: string }[]>`SELECT issuer FROM sso_configs WHERE tenant_id = ${tenantId}`)[0]?.issuer ?? null;
      await sql`INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id) VALUES (${tenantId}, true, 'https://login.example.com', 'console')`;
      const sso = (role: string, url: string) => as(role)("PUT", "/sso", { issuer: url, clientId: "console" });
      // Another provider would let whoever runs it sign in as any invited person, an owner included.
      const refused = await sso("admin", "https://idp.example.net");
      expect(refused.status).toBe(403);
      expect(refused.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "sso.issuer" });
      expect(await issuer()).toBe("https://login.example.com");
      // The saved provider, with the other settings: past the check (the test provider cannot be reached, hence 400).
      expect((await sso("admin", "https://login.example.com/")).status).toBe(400);
      expect((await sso("owner", "https://idp.example.net")).status).toBe(400);
      const removed = await as("admin")("DELETE", "/sso");
      expect(removed.body.error.details).toEqual({ role: "admin", reason: "owner_only", action: "sso.issuer" });
      expect(await issuer()).toBe("https://login.example.com");
      expect((await as("owner")("DELETE", "/sso")).status).toBe(204);
      // That ended every console session: the admin signs in again. Setting one up where there is none is a change too.
      const [admin] = await sql<{ id: string }[]>`SELECT id FROM console_users WHERE tenant_id = ${tenantId} AND role = 'admin'`;
      tokens.admin = (await redeemLoginCode(sql, await createLoginCode(sql, admin!.id), 1, { ip: null, userAgent: null }))!.token;
      expect((await sso("admin", "https://login.example.com")).status).toBe(403);
      expect(await issuer()).toBeNull();
    });
  });
});
