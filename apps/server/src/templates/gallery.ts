/**
 * Demo gallery: one fictional site per assistant template (support, store, docs,
 * IT, HR, public services, education), each with its own knowledge, assistant,
 * widget and evaluation suite. Installing it twice changes nothing: every part is
 * found by name and only created when missing; documents are refreshed in place.
 */
import { AssistantInput, EvalCaseInput, WidgetInput } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { createAssistant, createSource, createWidget, setSourceStatus } from "../db/store.js";
import { addCases, createSuite, getSuite } from "../evals/evals.js";
import { type IngestDeps, upsertDocument } from "../knowledge/ingest.js";
import { deriveKey, encrypt } from "../lib/crypto.js";
import { randomToken } from "../lib/ids.js";
import { TEMPLATES, templateFor } from "./assistants.js";
import { DEMO_SITES, type DemoSite } from "./demoSites.js";

export interface GalleryOptions {
  /** Origins the demo widgets accept (the server's own origin, plus local development). */
  allowedOrigins: string[];
  secretKey: string;
  /** Daily token budget per demo widget, so a public demo cannot run up costs. */
  dailyTokenBudget?: number | null;
}

export interface GalleryEntry {
  template: string;
  brand: string;
  sourceId: string;
  assistantId: string;
  widgetId: string;
  suiteId: string;
}

/** Recorded as the author of the first version of every assistant the gallery creates; only those are reused. */
const GALLERY_ACTOR = "demo-gallery";
const sourceName = (s: DemoSite) => `${s.brand} (demo)`;
const widgetName = (s: DemoSite) => `${s.brand} demo widget`;
const suiteName = (s: DemoSite) => `${s.brand} demo questions`;

export async function installDemoGallery(deps: IngestDeps, tenantId: string, o: GalleryOptions): Promise<GalleryEntry[]> {
  const { sql } = deps;
  const out: GalleryEntry[] = [];
  for (const site of DEMO_SITES) out.push(await installSite(sql, deps, tenantId, site, o));
  return out;
}

async function installSite(sql: Sql, deps: IngestDeps, tenantId: string, site: DemoSite, o: GalleryOptions): Promise<GalleryEntry> {
  const def = TEMPLATES.find((t) => t.id === site.template);
  if (!def) throw new Error(`demo site ${site.brand} uses unknown template ${site.template}`);
  const tpl = templateFor(def, "en");

  const [found] = await sql<{ id: string; tenant_id: string; access: string[] }[]>`
    SELECT id, tenant_id, access FROM knowledge_sources WHERE tenant_id = ${tenantId} AND name = ${sourceName(site)} AND type = 'manual' LIMIT 1`;
  const source = found ?? (await createSource(sql, tenantId, { name: sourceName(site), type: "manual", url: null, access: ["public"], maxPages: 1 }));
  for (const d of site.docs) await upsertDocument(deps, source, { externalId: d.slug, title: d.title, url: null, content: d.content });
  await setSourceStatus(sql, tenantId, source.id, "succeeded");

  const [hasAssistant] = await sql<{ id: string }[]>`
    SELECT a.id FROM assistants a
    WHERE a.tenant_id = ${tenantId} AND a.name = ${site.brand} AND a.source_ids = ARRAY[${source.id}]::text[]
      AND EXISTS (SELECT 1 FROM assistant_versions v WHERE v.assistant_id = a.id AND v.version = 1 AND v.created_by = ${GALLERY_ACTOR})
    LIMIT 1`;
  const assistantId =
    hasAssistant?.id ??
    (
      await createAssistant(
        sql,
        tenantId,
        AssistantInput.parse({
          name: site.brand,
          instructions: tpl.assistant.instructions,
          greeting: tpl.assistant.greeting,
          suggestions: tpl.assistant.suggestions,
          placeholder: tpl.assistant.placeholder,
          disclaimer: tpl.assistant.disclaimer,
          sourceIds: [source.id],
          handoff: tpl.assistant.handoff,
          style: tpl.assistant.style,
          guardrails: {
            blockedTopics: tpl.assistant.blockedTopics,
            moderation: tpl.assistant.moderation ?? false,
            promptInjection: tpl.assistant.promptInjection ?? false,
          },
          redactPii: tpl.assistant.redactPii ?? false,
          templateId: def.id,
          changeNote: `Demo gallery, template ${def.id}`,
        }),
        { by: GALLERY_ACTOR },
      )
    ).id;

  const [hasWidget] = await sql<{ id: string }[]>`
    SELECT id FROM widgets WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId} AND name = ${widgetName(site)} LIMIT 1`;
  const widgetId =
    hasWidget?.id ??
    (
      await createWidget(
        sql,
        tenantId,
        WidgetInput.parse({
          assistantId,
          name: widgetName(site),
          allowedOrigins: o.allowedOrigins,
          theme: {
            accentColor: site.accent,
            mode: "auto",
            position: "bottom-right",
            radius: 16,
            icon: "chat",
            iconUrl: null,
            launcherLabel: null,
            teaser: tpl.widget.teaser,
            teaserDelay: 6,
            notice: null,
            noticeUrl: null,
            links: [],
          },
          features: { feedback: true, sources: true, history: true, voice: false, attachments: tpl.widget.attachments, helpCenter: tpl.widget.helpCenter },
          dailyTokenBudget: o.dailyTokenBudget ?? null,
        }),
        encrypt(deriveKey(o.secretKey, "widget-secret-encryption"), `ea_whs_${randomToken(32)}`),
      )
    ).id;

  const [hasSuite] = await sql<{ id: string }[]>`
    SELECT id FROM eval_suites WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId} AND name = ${suiteName(site)} LIMIT 1`;
  const suite = hasSuite ? await getSuite(sql, tenantId, hasSuite.id) : await createSuite(sql, tenantId, { name: suiteName(site), description: `Questions a visitor of ${site.brand} (${site.kind}) asks.`, assistantId });
  // A suite left empty by an interrupted install gets its cases now; one with cases is the operator's to change.
  const [{ n } = { n: "0" }] = await sql<{ n: string }[]>`SELECT count(*) AS n FROM eval_cases WHERE suite_id = ${suite!.id}`;
  if (Number(n) === 0) await addCases(sql, suite!, site.evals.map((e) => EvalCaseInput.parse({ question: e.question, mustInclude: e.mustInclude, tags: ["demo", def.id] })));
  const suiteId = suite!.id;

  return { template: site.template, brand: site.brand, sourceId: source.id, assistantId, widgetId, suiteId };
}

/** What the demo page shows for each site (no ids: the page gets those from its URL). */
export function demoSitesPayload() {
  return DEMO_SITES.map((s) => {
    const def = TEMPLATES.find((t) => t.id === s.template);
    return {
      template: s.template,
      brand: s.brand,
      kind: s.kind,
      nav: s.nav,
      headline: s.headline,
      lead: s.lead,
      accent: s.accent,
      topics: s.docs.map((d) => ({ title: d.title, summary: firstSentence(d.content) })),
      suggestions: def ? def.text.en.suggestions : [],
    };
  });
}

function firstSentence(md: string): string {
  const line = md.split("\n").find((l) => l.trim() && !l.startsWith("#")) ?? "";
  const m = line.match(/^(.+?[.!?])(\s|$)/);
  return (m?.[1] ?? line).trim().slice(0, 160);
}
