/**
 * First-run setup: creates a tenant, an admin key, a demo knowledge source,
 * an assistant and a widget, then prints everything needed to embed it.
 * On an installed server `node dist/cli/seed.js` (with Docker Compose
 * `docker compose exec server node dist/cli/seed.js`), from a source checkout `pnpm seed`:
 *
 *   node dist/cli/seed.js                 # only when the database has no tenant yet
 *   node dist/cli/seed.js --new-admin-key # issue another admin key for the first tenant
 *   node dist/cli/seed.js --demo-gallery  # also add the multi-industry demo sites (safe to repeat)
 *
 * The first assistant's language: --lang (en, it, zh, es, fr, de, ja, pt), else DEFAULT_LANGUAGE; its texts
 * come from that language's file, and the demo widget speaks it. Each text can be replaced: --assistant-name,
 * --greeting, --suggestions ("a|b|c"), --disclaimer ("" for none), or SEED_ASSISTANT_NAME, SEED_GREETING,
 * SEED_SUGGESTIONS, SEED_DISCLAIMER. The demo widget allows PUBLIC_BASE_URL's own site, and local
 * development servers only when PUBLIC_BASE_URL is this computer.
 */
import { AssistantInput, DEFAULT_ANSWER_LANGUAGES, DEFAULT_HANDOFF_MESSAGE } from "@m-ai-a/protocol";
import { generateAdminKey } from "../auth/adminKey.js";
import { loadConfigOrExit } from "../config.js";
import { createSql } from "../db/pool.js";
import { debugLevel, exitOnDatabaseProblem, prepareDatabase } from "../db/startup.js";
import { createAssistant, createSource, createTenant, createWidget, insertAdminKey, setSourceStatus } from "../db/store.js";
import { setDefaultLanguage } from "../i18n/messages.js";
import { upsertDocument } from "../knowledge/ingest.js";
import { deriveKey, encrypt } from "../lib/crypto.js";
import { createLogger } from "../lib/log.js";
import { randomToken } from "../lib/ids.js";
import { loadModelsFile, ModelRegistry } from "../models/registry.js";
import { installDemoGallery } from "../templates/gallery.js";
import { commandName } from "./command.js";
import { DEMO_DOCS } from "./demoDocs.js";
import { demoOrigins, readSeedOptions, SeedUsageError, type SeedTexts } from "./seedSetup.js";

/** This tool as it was started, for its hints. */
const seed = commandName("seed");
const cfg = loadConfigOrExit();
setDefaultLanguage(cfg.DEFAULT_LANGUAGE);
const opts = (() => {
  try {
    return readSeedOptions(process.argv.slice(2), process.env, cfg.DEFAULT_LANGUAGE);
  } catch (err) {
    if (!(err instanceof SeedUsageError)) throw err;
    console.error(`${err.message}\nOptions: --new-admin-key, --demo-gallery, --lang, --assistant-name, --greeting, --suggestions "a|b|c", --disclaimer.`);
    process.exit(2);
  }
})();
/** The first assistant, with the texts asked for and the language they are in. */
const assistantInput = (t: SeedTexts, sourceIds: string[]) => ({
  name: t.assistantName,
  mainLanguage: opts.language,
  instructions: "",
  modelAlias: "standard",
  greeting: t.greeting,
  suggestions: t.suggestions,
  placeholder: null,
  disclaimer: t.disclaimer,
  sourceIds,
  groundedOnly: true,
  handoff: { enabled: true, message: DEFAULT_HANDOFF_MESSAGE, url: null, label: null },
});
/** Why the texts do not fit an assistant, or null. */
const textProblem = (t: SeedTexts): string | null => {
  const checked = AssistantInput.safeParse(assistantInput(t, []));
  return checked.success ? null : checked.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ");
};

const sql = createSql(cfg.DATABASE_URL, 2);
const log = createLogger("warn");
const gallery = opts.demoGallery;
const allowedOrigins = demoOrigins(cfg.PUBLIC_BASE_URL);

try {
  await prepareDatabase(sql, cfg.DATABASE_URL, console.warn).catch((err: unknown) => exitOnDatabaseProblem(err, debugLevel(cfg.LOG_LEVEL)));
  const existing = await sql<{ id: string; name: string }[]>`SELECT id, name FROM tenants ORDER BY created_at LIMIT 1`;

  if (opts.newAdminKey) {
    const tenant = existing[0];
    if (tenant) {
      const k = generateAdminKey();
      await insertAdminKey(sql, tenant.id, "cli", k.hash, k.prefix);
      console.log(`New admin key for tenant ${tenant.name} (${tenant.id}):\n\n  ${k.key}\n`);
    } else {
      console.error(`No tenant yet: run \`${seed}\` without flags first.`);
      process.exitCode = 1;
    }
  } else if (existing[0]) {
    if (!gallery) console.log(`Already seeded. Use \`${seed} --new-admin-key\` to issue another admin key, or \`${seed} --demo-gallery\` to add the demo sites.`);
    if (opts.textsGiven) console.log("Already seeded, so the assistant texts given were not applied: change them in the console (Assistants).");
  } else if (textProblem(opts.texts)) {
    // Checked on the first run only, before anything is written: other runs do not use the texts.
    console.error(`The assistant's texts do not fit: ${textProblem(opts.texts)}`);
    process.exitCode = 2;
  } else {
    const tenantId = await createTenant(sql, "Default");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "seed", k.hash, k.prefix);

    const models = new ModelRegistry(loadModelsFile(cfg));
    const deps = { sql, log, embeddings: models.embeddings, allowPrivate: cfg.INGEST_ALLOW_PRIVATE_NETWORKS };
    const source = await createSource(sql, tenantId, { name: "Getting started (demo)", type: "manual", url: null, access: ["public"], maxPages: 1 });
    for (const d of DEMO_DOCS) await upsertDocument(deps, source, { externalId: d.slug, title: d.title, url: null, content: d.content });
    await setSourceStatus(sql, tenantId, source.id, "succeeded");

    const assistant = await createAssistant(sql, tenantId, AssistantInput.parse(assistantInput(opts.texts, [source.id])));
    const secret = `ga_whs_${randomToken(32)}`;
    const widget = await createWidget(
      sql,
      tenantId,
      {
        assistantId: assistant.id,
        name: "Demo widget",
        allowedOrigins,
        theme: { preset: "default", accentColor: "#2563eb", mode: "auto", position: "bottom-right", radius: 16, icon: "chat", iconUrl: null, launcherLabel: null, teaser: null, teaserDelay: 8, notice: null, noticeUrl: null, links: [] },
        defaultLocale: opts.language,
        features: { feedback: true, sources: true, history: true, voice: false, attachments: false, helpCenter: false },
        dailyTokenBudget: null,
        access: "everyone",
        signInUrl: null,
        signInMessage: null,
        texts: {},
        answerLanguages: DEFAULT_ANSWER_LANGUAGES,
      },
      encrypt(deriveKey(cfg.SECRET_KEY, "widget-secret-encryption"), secret),
    );

    console.log(`
m-ai-a is ready.

  Admin console   ${cfg.PUBLIC_BASE_URL}/admin/
  Demo page       ${cfg.PUBLIC_BASE_URL}/demo?widget=${widget.id}
  API reference   ${cfg.PUBLIC_BASE_URL}/openapi.json

  Admin key (shown once, keep it secret):
    ${k.key}

  Widget identity secret (shown once; your BACKEND uses it to sign user tokens):
    ${secret}

  Embed on any page:
    <script src="${cfg.PUBLIC_BASE_URL}/widget/loader.js" data-widget-id="${widget.id}" async></script>
`);
  }

  if (gallery && !opts.newAdminKey) {
    const [tenant] = await sql<{ id: string }[]>`SELECT id FROM tenants ORDER BY created_at LIMIT 1`;
    const models = new ModelRegistry(loadModelsFile(cfg));
    const deps = { sql, log, embeddings: models.embeddings, allowPrivate: cfg.INGEST_ALLOW_PRIVATE_NETWORKS };
    const sites = await installDemoGallery(deps, tenant!.id, {
      allowedOrigins,
      secretKey: cfg.SECRET_KEY,
      dailyTokenBudget: 300_000,
    });
    console.log(`
Demo gallery (${sites.length} example sites, one per assistant template):

  ${cfg.PUBLIC_BASE_URL}/demo?gallery=${sites.map((s) => `${s.template}:${s.widgetId}`).join(",")}
${sites.map((s) => `\n  ${s.brand.padEnd(22)} ${s.template.padEnd(17)} widget ${s.widgetId}  eval suite ${s.suiteId}`).join("")}
`);
  }
} finally {
  await sql.end({ timeout: 5 });
}
