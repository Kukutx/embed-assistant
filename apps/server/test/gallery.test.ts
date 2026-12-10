/**
 * Assistant templates and the demo gallery: every template exists in every console
 * language, every demo site's knowledge answers its own evaluation questions, and
 * installing the gallery twice changes nothing.
 */
import { AssistantInput } from "@m-ai-a/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp, DEMO_CSP } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { retrieve } from "../src/knowledge/retrieve.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";
import { listTemplates, TEMPLATES } from "../src/templates/assistants.js";
import { DEMO_SITES } from "../src/templates/demoSites.js";
import { installDemoGallery } from "../src/templates/gallery.js";

const DB = process.env.TEST_DATABASE_URL;

describe("assistant templates", () => {
  it("cover several kinds of use, each in every console language", () => {
    expect(TEMPLATES.length).toBeGreaterThanOrEqual(7);
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(TEMPLATES.length);
    const en = listTemplates("en");
    for (const locale of ["it", "zh"] as const) {
      const local = listTemplates(locale);
      expect(local.map((t) => t.id)).toEqual(en.map((t) => t.id));
      local.forEach((t, i) => {
        // Visitor-facing texts are translated; the instructions the model reads stay the same,
        // unless a text has its own for operators who edit them in that language.
        expect(t.assistant.greeting).not.toBe(en[i]!.assistant.greeting);
        expect(t.name).not.toBe(en[i]!.name);
        if (!TEMPLATES[i]!.text[locale].instructions) expect(t.assistant.instructions).toBe(en[i]!.assistant.instructions);
      });
    }
    for (const locale of ["en", "it", "zh"] as const) {
      for (const t of listTemplates(locale)) {
        // Each template is a valid assistant as it stands.
        expect(() => AssistantInput.parse({ name: t.name, ...t.assistant, guardrails: { blockedTopics: t.assistant.blockedTopics } })).not.toThrow();
        expect(t.assistant.suggestions.length).toBeGreaterThanOrEqual(2);
        expect(t.assistant.suggestions.length).toBeLessThanOrEqual(6);
        expect(t.widget.teaser?.length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it("sets up the public services template for an Italian municipality", () => {
    const pa = listTemplates("it").find((t) => t.id === "public-services")!;
    expect(pa.widget).toMatchObject({ preset: "institutional", defaultLocale: "it", helpCenter: true, attachments: false });
    expect(pa.assistant).toMatchObject({ redactPii: true, promptInjection: true });
    expect(pa.assistant.handoff.enabled).toBe(true);
    // AI Act art. 50: the disclaimer says the assistant uses AI.
    expect(pa.assistant.disclaimer).toMatch(/intelligenza artificiale/);
    expect(pa.assistant.instructions).toMatch(/dai del tu/);
    expect(listTemplates("en").find((t) => t.id === "public-services")!.widget.defaultLocale).toBeUndefined();
  });

  it("has one demo site per template, with knowledge behind every evaluation question", () => {
    expect(DEMO_SITES.map((s) => s.template).sort()).toEqual(TEMPLATES.map((t) => t.id).sort());
    for (const site of DEMO_SITES) {
      const text = site.docs.map((d) => d.content).join("\n").toLowerCase();
      expect(site.evals.length, site.brand).toBeGreaterThanOrEqual(3);
      for (const e of site.evals) for (const m of e.mustInclude) expect(text, `${site.brand}: ${m}`).toContain(m.toLowerCase());
    }
  });
});

describe.skipIf(!DB)("demo gallery", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let tenantId: string;
  let adminKey: string;

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "true" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Gallery");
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

  it("lists templates in the console's language", async () => {
    const res = await app.request("/v1/admin/assistant-templates?locale=it", { headers: { authorization: `Bearer ${adminKey}` } });
    expect(res.status).toBe(200);
    const list = await res.json();
    expect(list.map((t: { id: string }) => t.id)).toEqual(TEMPLATES.map((t) => t.id));
    expect(list[0].assistant.greeting).toBe(TEMPLATES[0]!.text.it.greeting);
    expect((await app.request("/v1/admin/assistant-templates?locale=xx", { headers: { authorization: `Bearer ${adminKey}` } })).status).toBe(400);
    expect((await app.request("/v1/admin/assistant-templates")).status).toBe(401);
  });

  it("installs once, and finds each site's answers in its own knowledge", async () => {
    const opts = { allowedOrigins: ["http://localhost:8787"], secretKey: "test-secret-key-0123456789abcdefghijkl", dailyTokenBudget: 1000 };
    const first = await installDemoGallery({ sql, log: s.log, embeddings: null, allowPrivate: false }, tenantId, opts);
    const again = await installDemoGallery({ sql, log: s.log, embeddings: null, allowPrivate: false }, tenantId, opts);
    expect(again).toEqual(first);
    expect(first).toHaveLength(DEMO_SITES.length);
    const [counts] = await sql<{ a: string; w: string; e: string; c: string }[]>`
      SELECT (SELECT count(*) FROM assistants WHERE tenant_id = ${tenantId}) AS a,
             (SELECT count(*) FROM widgets WHERE tenant_id = ${tenantId}) AS w,
             (SELECT count(*) FROM eval_suites WHERE tenant_id = ${tenantId}) AS e,
             (SELECT count(*) FROM eval_cases WHERE tenant_id = ${tenantId}) AS c`;
    const cases = DEMO_SITES.reduce((n, x) => n + x.evals.length, 0);
    expect(counts).toEqual({ a: String(DEMO_SITES.length), w: String(DEMO_SITES.length), e: String(DEMO_SITES.length), c: String(cases) });

    const [widget] = await sql<{ theme: { accentColor: string; teaser: string }; features: { helpCenter: boolean; attachments: boolean }; daily_token_budget: number }[]>`SELECT theme, features, daily_token_budget FROM widgets WHERE id = ${first[1]!.widgetId}`;
    expect(widget!.theme.accentColor).toBe(DEMO_SITES[1]!.accent);
    expect(widget!.theme.teaser).toBe(TEMPLATES.find((t) => t.id === DEMO_SITES[1]!.template)!.text.en.teaser);
    expect(widget!.daily_token_budget).toBe(1000);
    // Each widget takes the layout its template suggests (help center tabs, attachments).
    const def = TEMPLATES.find((t) => t.id === DEMO_SITES[1]!.template)!;
    expect(widget!.features).toMatchObject(def.widget);
    expect(new Set(TEMPLATES.map((t) => t.widget.helpCenter))).toEqual(new Set([true, false]));

    // An operator's assistant with the same name and source is never taken over.
    await sql`UPDATE assistant_versions SET created_by = 'someone' WHERE assistant_id = ${first[2]!.assistantId}`;
    const third = await installDemoGallery({ sql, log: s.log, embeddings: null, allowPrivate: false }, tenantId, opts);
    expect(third[2]!.assistantId).not.toBe(first[2]!.assistantId);
    await sql`DELETE FROM widgets WHERE assistant_id = ${third[2]!.assistantId}`;
    await sql`DELETE FROM eval_suites WHERE assistant_id = ${third[2]!.assistantId}`;
    await sql`DELETE FROM assistants WHERE id = ${third[2]!.assistantId}`;
    await sql`UPDATE assistant_versions SET created_by = 'demo-gallery' WHERE assistant_id = ${first[2]!.assistantId}`;

    // A suite left empty by an interrupted install gets its cases back on the next run.
    await sql`DELETE FROM eval_cases WHERE suite_id = ${first[0]!.suiteId}`;
    expect(await installDemoGallery({ sql, log: s.log, embeddings: null, allowPrivate: false }, tenantId, opts)).toEqual(first);
    const [{ n }] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM eval_cases WHERE suite_id = ${first[0]!.suiteId}`;
    expect(Number(n)).toBe(DEMO_SITES[0]!.evals.length);

    // Keyword search alone (no embeddings) puts every required fact in the top passages.
    for (const [i, site] of DEMO_SITES.entries()) {
      for (const e of site.evals) {
        const found = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [first[i]!.sourceId], access: ["public"], query: e.question, limit: 3 });
        const text = found.map((p) => p.content).join("\n").toLowerCase();
        for (const m of e.mustInclude) expect(text, `${site.brand}: "${e.question}" → ${m}`).toContain(m.toLowerCase());
      }
    }
  });

  it("serves the gallery's site descriptions to the demo page", async () => {
    const res = await app.request("/demo/sites.json");
    expect(res.status).toBe(200);
    const sites = await res.json();
    expect(sites.map((x: { template: string }) => x.template)).toEqual(DEMO_SITES.map((x) => x.template));
    expect(sites[0]).toMatchObject({ brand: DEMO_SITES[0]!.brand, accent: DEMO_SITES[0]!.accent });
    expect(sites[0].topics).toHaveLength(DEMO_SITES[0]!.docs.length);
    expect(sites[0].suggestions.length).toBeGreaterThan(0);
    expect((await app.request("/demo")).status).toBe(200);
  });

  it("serves the demo page with a rule of its own: scripts and requests from this server only, never framed", async () => {
    const directives = new Map(DEMO_CSP.split(";").map((d) => d.trim().split(/\s+/)).map(([name, ...sources]) => [name!, sources]));
    expect(directives.get("script-src")).toEqual(["'self'"]);
    expect(directives.get("connect-src")).toEqual(["'self'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'none'"]);
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    for (const path of ["/demo", "/demo/demo.js"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-security-policy"), path).toBe(DEMO_CSP);
      expect(res.headers.get("cache-control"), path).toBe("no-cache");
    }
    expect((await app.request("/demo/demo.js")).headers.get("content-type")).toMatch(/^text\/javascript/);
    // No inline script, which the rule would block: the page's script is its own file.
    const html = await (await app.request("/demo")).text();
    expect(html.match(/<script\b[^>]*>/g)).toEqual(['<script src="/demo/demo.js">']);
  });
});
