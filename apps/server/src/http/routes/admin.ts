import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  AddSuggestion,
  SuggestionFeedTestInput,
  SuggestionFeedTestResult,
  SuggestionItemPatch,
  AdminConversation,
  AssistantSuggestions,
  ErrorCode,
  KNOWLEDGE_FILE_MAX_BYTES,
  type FileUploadCode,
  ApiSourceTestInput,
  ApiSourceTestResult,
  Assistant,
  AdminDefaults,
  AssistantInput,
  AssistantPatch,
  AssistantPreview,
  AssistantPreviewInput,
  AssistantTemplate,
  AssistantVersionDetail,
  AssistantVersionList,
  DocumentInput,
  KnowledgeDocument,
  KnowledgeSource,
  KnowledgeSourceInput,
  KnowledgeSourcePatch,
  SourceSyncInput,
  FileUploadResult,
  ConversationSort,
  HandoffState,
  MessageList,
  ModelAliasInfo,
  PauseWidgetInput,
  RestoreVersionInput,
  RunTraceList,
  TemplateQuery,
  UsageSummary,
  VerifiedAnswer,
  VerifiedAnswerImport,
  VerifiedAnswerImportResult,
  VerifiedAnswerInput,
  Widget,
  WidgetInput,
  WidgetPatch,
  WidgetSecret,
} from "@m-ai-a/protocol";
import { assertWidgetAssistant, refuseFeedsAsKnowledge, validateAssistantRefs } from "../../assistants/refs.js";
import { getVersion, listVersions, rowAtVersion } from "../../assistants/versions.js";
import { answerOnce } from "../../runs/answer.js";
import { metrics } from "../../lib/metrics.js";
import { listTemplates } from "../../templates/assistants.js";
import { defaultLanguage, selfTranslatingTexts } from "../../i18n/messages.js";
import { answerLanguagesProblem } from "../../i18n/answerLanguages.js";
import { addressLanguages, LANGUAGE_FILES, LANGUAGES } from "../../i18n/languages/index.js";
import { getAttachmentData, attachmentResponse } from "../../attachments/attachments.js";
import { conversationTraces } from "../../runs/trace.js";
import {
  answerLanguagesOf,
  adminGetConversation,
  adminListConversations,
  createAssistant,
  createWidget,
  deleteAssistant,
  deleteSource,
  deleteWidget,
  assistantConfig,
  getAssistant,
  type AssistantRow,
  assistantTextsOf,
  mainLanguageOf,
  suggestionSourcesOf,
  type SourceRow,
  getSource,
  getWidget,
  isPushedSource,
  listAssistants,
  listDocuments,
  listMessages,
  listSources,
  listWidgets,
  readsWithHeaders,
  pauseWidget,
  resumeWidget,
  setSourceStatus,
  setWidgetSecret,
  toAssistant,
  toMessage,
  toSource,
  toWidget,
  updateAssistant,
  updatedStyle,
  updateWidget,
  originOf,
  queueSourceSync,
} from "../../db/store.js";
import { seesWholeAddress, WHOLE_ADDRESS_NOTE } from "../../auth/permissions.js";
import { isListSource, refusedState, shorterListId } from "../../knowledge/apiSyncState.js";
import { embedSourceDescriptions, upsertDocument, type ShorterListAcceptance } from "../../knowledge/ingest.js";
import { checkImportRows, deleteAnswer, deleteSourceDocument, importAnswers, listAnswers, saveAnswer } from "../../knowledge/answers.js";
import { createSourceChecked, updateSourceChecked, type SourceWriter } from "../../knowledge/sources.js";
import { documentProblem, DocumentWithoutTextError, extractDocument } from "../../knowledge/extract.js";
import { HTML_LIMITS, HTML_LIMITS_TEXT, normalizeDate } from "../../knowledge/html.js";
import { encrypt } from "../../lib/crypto.js";
import { ApiPageError, ApiThrottled, openHeaders, previewApi, TEST_MAX_REQUESTS, testLimits } from "../../knowledge/connectors/jsonApi.js";
import { ApiError, badRequest, conflictBecause, notFound } from "../../lib/errors.js";
import { randomToken } from "../../lib/ids.js";
import { redactPii } from "../../lib/pii.js";
import { usageSince, utcDaysStart } from "../../lib/usageLedger.js";
import { MAX_SUGGESTIONS, suggestionKey, textHash } from "../../suggestions/choose.js";
import { FEED_MAX_SYNC_HOURS, FEED_PREVIEW_ITEMS, FEED_SYNC_HOURS, feedChanged, feedItems, readFeed } from "../../suggestions/feed.js";
import { suggestionsView } from "../../suggestions/lists.js";
import { requestSuggestionCheck, sourceChanged } from "../../suggestions/queue.js";
import { actorName, param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";
import type { WidgetCache } from "../middleware.js";
import { publicSuffixWildcard } from "../../auth/origin.js";
import { secretOriginChanged } from "../../lib/storedSecrets.js";
import { hostingCountry } from "../../lib/vendor.js";

/** Control characters no text file has (tabs and line breaks are fine): a binary file read as text. */
const BINARY = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const tid = (c: Context<AppEnv>) => c.get("tenantId");

/**
 * Tests of a source's settings (test-api and test-feed together) per tenant per minute: each sends up to
 * TEST_MAX_REQUESTS requests to the site, so at most 200 a minute leave for sites from one organization's tests.
 */
export const SOURCE_TESTS_PER_MINUTE = 20;

/** A wildcard on a public suffix (https://*.co.uk) would let anyone's site in: refused, line by line. */
function refusePublicSuffix(origins: string[] | undefined): void {
  const bad = (origins ?? []).flatMap((o, i) => (publicSuffixWildcard(o) ? [i] : []));
  if (!bad.length) return;
  throw badRequest(
    "a wildcard cannot cover a public suffix such as *.co.uk or *.github.io",
    bad.map((i) => ({ path: `allowedOrigins.${i}`, message: "a wildcard on a public suffix lets in every site under it", code: "custom", reason: "origin_public_suffix" })),
  );
}

/** Refuses answer languages that do not start with the widget's main language (`languages_default`), on the values it will have once saved. */
function refuseAnswerLanguages(widget: Parameters<typeof answerLanguagesProblem>[0]): void {
  const problem = answerLanguagesProblem(widget, defaultLanguage());
  if (problem) throw badRequest("invalid body", [problem]);
}

/** Whether the caller sees a source's whole address: an api or suggestions source's may carry a key (seesWholeAddress). */
const wholeAddress = (c: Context<AppEnv>, type: SourceRow["type"]) => !readsWithHeaders(type) || seesWholeAddress(c.get("actor").role);

const AttachSource = z.object({ sourceId: z.string().min(1).max(64), changeNote: z.string().trim().max(300).optional() });
const CreatedWidget = z.object({ widget: Widget, identitySecret: z.string(), embedSnippet: z.string() });
const Snippet = z.object({ html: z.string() });
const UsageQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) });
const AdminPage = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(64).optional(),
});
const DocPage = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  /** Only the document with this externalId (at most one). */
  externalId: z.string().min(1).max(512).optional(),
});
const DocByExternalId = z.object({ externalId: z.string().min(1).max(512) });

export function adminRoutes(app: Hono<AppEnv>, s: Services, widgets: WidgetCache): void {
  const { sql } = s;
  const A = "Admin";

  /** Who saves a source, for the rules in knowledge/sources.ts. */
  const writer = (c: Context<AppEnv>): SourceWriter => ({ tenantId: tid(c), role: c.get("actor").role, secretsKey: s.secretsKey });

  const newSecret = () => `ga_whs_${randomToken(32)}`;
  const snippet = (widgetId: string) =>
    `<script src="${s.cfg.PUBLIC_BASE_URL}/widget/loader.js" data-widget-id="${widgetId}" async></script>`;

  // ------------------------------------------------------------------ defaults
  route(app, {
      method: "get", path: "/v1/admin/defaults", tag: A, summary: "What new widgets and assistants start with on this installation",
      description: "The installation's language (DEFAULT_LANGUAGE), the languages the widget has an interface for (each by its own name), a new assistant's texts in the installation's language, the refusal and handoff messages that reach each visitor in their language by themselves, and for each form of address the languages whose built-in texts change with it.",
      auth: "admin", response: { status: 200, schema: AdminDefaults },
    },
    async (c) => {
      const language = defaultLanguage();
      const own = LANGUAGE_FILES[language].newAssistant;
      return c.json({
        language,
        languages: LANGUAGES.map((code) => ({ code, name: LANGUAGE_FILES[code].name })),
        assistant: { greeting: own.greeting, disclaimer: own.disclaimer },
        selfTranslating: { refusal: selfTranslatingTexts("guardrailRefusal"), handoff: selfTranslatingTexts("handoff") },
        address: addressLanguages(),
      } satisfies AdminDefaults);
    });

  // ---------------------------------------------------------------- assistants
  route(app, {
    method: "get", path: "/v1/admin/assistant-templates", tag: A, auth: "admin",
    summary: "List assistant templates (customer support, online store, developer docs, IT helpdesk, HR, public services, education)",
    query: TemplateQuery, response: { status: 200, schema: z.array(AssistantTemplate) },
  }, async (c, { query }) => c.json(listTemplates(query.locale)));

  route(app, { method: "get", path: "/v1/admin/assistants", tag: A, summary: "List assistants", auth: "admin", response: { status: 200, schema: z.array(Assistant) } },
    async (c) => c.json((await listAssistants(sql, tid(c))).map(toAssistant)));

  route(app, { method: "post", path: "/v1/admin/assistants", tag: A, summary: "Create an assistant", auth: "admin", body: AssistantInput, response: { status: 201, schema: Assistant } },
    async (c, { body }) => {
      await validateAssistantRefs(sql, s.models, tid(c), body);
      return c.json(toAssistant(await createAssistant(sql, tid(c), body, { by: actorName(c), note: body.changeNote })), 201);
    });

  route(app, {
      method: "post", path: "/v1/admin/assistants/preview", tag: A, summary: "Try an assistant configuration before saving it",
      description: "Answers one question with the saved assistant changed by `draft` (or, without `assistantId`, a new assistant's defaults changed by it): the same guardrails, retrieval and prompt as the widget, but no conversation is stored and actions, MCP tools and page tools do not run. Uses model tokens; up to 60 questions a minute per tenant.",
      auth: "admin", body: AssistantPreviewInput, response: { status: 200, schema: AssistantPreview },
    },
    async (c, { body }) => {
      await s.limiter.hit(`preview:${tid(c)}`, 60, 60);
      let base: AssistantRow;
      if (body.assistantId) {
        const a = await getAssistant(sql, tid(c), body.assistantId);
        if (!a) throw notFound("assistant");
        base = a;
      } else {
        const now = new Date();
        const { changeNote: _note, ...defaults } = AssistantInput.parse({ name: body.draft.name ?? "Preview" });
        base = rowAtVersion({ id: "ast_preview", tenant_id: tid(c), version: 0, created_at: now, updated_at: now } as AssistantRow, defaults, 0);
      }
      const draft = stripUndefined(body.draft);
      await validateAssistantRefs(sql, s.models, tid(c), draft);
      const saved = assistantConfig(base);
      const style = draft.style ? updatedStyle(draft.style, saved.style) : saved.style;
      const assistant = rowAtVersion(base, { ...saved, ...draft, style }, base.version);
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(120_000)]);
      // As in the widget, answerOnce masks the visitor's text when the assistant masks personal data.
      const r = await answerOnce({ sql, models: s.models, log: s.log }, { tenantId: tid(c), assistant, question: body.question, history: body.history, access: body.access, signal });
      if (r.deploymentId) {
        metrics.tokens.inc({ direction: "input", deployment: r.deploymentId }, r.usage.inputTokens);
        metrics.tokens.inc({ direction: "output", deployment: r.deploymentId }, r.usage.outputTokens);
      }
      return c.json({
        answer: r.answer.trim(),
        citations: r.citations.map((x) => ({ index: x.index, documentId: x.documentId, title: x.title, url: x.url, ...(x.verified ? { verified: true } : {}) })),
        guardrail: r.guardrail,
        handoff: r.handoff,
        refused: r.refused,
        usage: r.usage,
        latencyMs: r.latencyMs,
      });
    });

  route(app, { method: "get", path: "/v1/admin/assistants/{id}", tag: A, summary: "Get an assistant", auth: "admin", response: { status: 200, schema: Assistant } },
    async (c) => {
      const a = await getAssistant(sql, tid(c), param(c, "id"));
      if (!a) throw notFound("assistant");
      return c.json(toAssistant(a));
    });

  route(app, { method: "patch", path: "/v1/admin/assistants/{id}", tag: A, summary: "Update an assistant", auth: "admin", body: AssistantPatch, response: { status: 200, schema: Assistant } },
    async (c, { body }) => {
      await validateAssistantRefs(sql, s.models, tid(c), body);
      const { changeNote, ...patch } = body;
      const a = await updateAssistant(sql, tid(c), param(c, "id"), stripUndefined(patch), { by: actorName(c), note: changeNote });
      if (!a) throw notFound("assistant");
      return c.json(toAssistant(a));
    });

  route(app, {
      method: "post", path: "/v1/admin/assistants/{id}/sources", tag: A, summary: "Add a knowledge source to an assistant",
      description: "Adds one source to the assistant's sources (a no-op when it is there already), without overwriting changes made meanwhile. Saves a new version.",
      auth: "admin", body: AttachSource, response: { status: 200, schema: Assistant },
    },
    async (c, { body }) => {
      if (!(await getSource(sql, tid(c), body.sourceId))) throw notFound("source");
      await refuseFeedsAsKnowledge(sql, tid(c), [body.sourceId]);
      const a = await sql.begin(async (tx) => {
        // The row lock makes concurrent edits of this assistant wait, so the list read here is current (a new
        // conversation does not).
        const [locked] = await tx<{ source_ids: string[] }[]>`
          SELECT source_ids FROM assistants WHERE tenant_id = ${tid(c)} AND id = ${param(c, "id")} FOR NO KEY UPDATE`;
        if (!locked) return null;
        if (locked.source_ids.includes(body.sourceId)) return getAssistant(tx, tid(c), param(c, "id"));
        return updateAssistant(tx, tid(c), param(c, "id"), { sourceIds: [...locked.source_ids, body.sourceId] }, { by: actorName(c), note: body.changeNote });
      });
      if (!a) throw notFound("assistant");
      return c.json(toAssistant(a));
    });

  route(app, {
      method: "get", path: "/v1/admin/assistants/{id}/suggestions", tag: A, summary: "What visitors see of an assistant's suggested questions",
      description:
        "Each list of suggested questions (the main one, then each language version's), with where each question came from and what the last check of the sources found: " +
        "`answered` (answers that only quote the sources would quote something), `quotesReady` (also with the keyword search alone), and whether it shows while a language model answers and while answers are only quotes.",
      auth: "admin", response: { status: 200, schema: AssistantSuggestions },
    },
    async (c) => {
      const a = await getAssistant(sql, tid(c), param(c, "id"));
      if (!a) throw notFound("assistant");
      return c.json(await suggestionsView(sql, a));
    });

  route(app, {
      method: "post", path: "/v1/admin/assistants/{id}/suggestions", tag: A, summary: "Add a visitor's question to the suggested questions",
      description:
        "For Insights' top questions: adds the text to the typed suggestions of the main list or of a language version, with personal data masked, and saves a new version. " +
        "With `fromVisitor` (the text as the visitor wrote it) where it came from is kept and shown while the text is unchanged. " +
        "Already in the list: nothing changes. A full list (6) is refused with 400 `suggestions_full`; a language without a version with 400 `language_no_version`.",
      auth: "admin", body: AddSuggestion, response: { status: 200, schema: AssistantSuggestions },
    },
    async (c, { body }) => {
      // Copied from what a visitor wrote: masked, as a verified answer's question copied from Insights.
      const text = redactPii(body.text).trim();
      if (text.length > 120) throw badRequest("the question is longer than 120 characters once personal data is masked", { reason: "suggestion_too_long" });
      const a = await sql.begin(async (tx) => {
        const [locked] = await tx<AssistantRow[]>`SELECT * FROM assistants WHERE tenant_id = ${tid(c)} AND id = ${param(c, "id")} FOR NO KEY UPDATE`;
        if (!locked) return null;
        const main = mainLanguageOf(locked);
        const version = body.language && body.language !== main ? body.language : null;
        const stored = (locked.texts ?? {}) as Record<string, { suggestions?: string[] }>;
        if (version && !assistantTextsOf(locked)[version]) throw badRequest(`the assistant has no version in "${version}"`, { reason: "language_no_version" });
        const list = version ? (assistantTextsOf(locked)[version]!.suggestions ?? []) : locked.suggestions;
        if (list.some((x) => suggestionKey(x) === suggestionKey(text))) return locked;
        if (list.length >= MAX_SUGGESTIONS) throw badRequest(`the list has ${MAX_SUGGESTIONS} suggested questions already: remove one first`, { reason: "suggestions_full" });
        const patch = version ? { texts: { ...stored, [version]: { ...stored[version], suggestions: [...list, text] } } } : { suggestions: [...list, text] };
        const saved = await updateAssistant(tx, tid(c), locked.id, patch as Parameters<typeof updateAssistant>[3], { by: actorName(c), note: "Added a suggested question from Insights" });
        if (body.fromVisitor) {
          await tx`
            INSERT INTO suggestion_origins (assistant_id, tenant_id, language, text_hash, origin, created_by)
            VALUES (${locked.id}, ${tid(c)}, ${version ?? main ?? ""}, ${textHash(text)}, 'top-question', ${actorName(c)})
            ON CONFLICT (assistant_id, language, text_hash) DO NOTHING`;
        }
        return saved;
      });
      if (!a) throw notFound("assistant");
      return c.json(await suggestionsView(sql, a));
    });

  route(app, {
      method: "patch", path: "/v1/admin/assistants/{id}/suggestions/{itemId}", tag: A, summary: "Hide a suggested question from a feed or the verified answers, or show it again",
      description:
        "For feed and verified-answer items (`itemId` in GET .../suggestions). A hidden item never shows, also when later reads bring it back. " +
        "A feed's item is hidden for every assistant that shows the feed.",
      auth: "admin", body: SuggestionItemPatch, response: { status: 200, schema: AssistantSuggestions },
    },
    async (c, { body }) => {
      const a = await getAssistant(sql, tid(c), param(c, "id"));
      if (!a) throw notFound("assistant");
      const feedId = suggestionSourcesOf(a).feedSourceId ?? "";
      const [item] = await sql<{ origin: "feed" | "answers"; source_id: string | null }[]>`
        UPDATE suggestion_items SET hidden = ${body.hidden}
        WHERE tenant_id = ${tid(c)} AND id = ${param(c, "itemId")} AND ((origin = 'feed' AND source_id = ${feedId}) OR (origin = 'answers' AND assistant_id = ${a.id}))
        RETURNING origin, source_id`;
      if (!item) throw notFound("suggestion item");
      // A hidden item is not checked: shown again, it is checked before it can show (for each assistant of the feed).
      if (!body.hidden) {
        if (item.origin === "feed" && item.source_id) await feedChanged(sql, tid(c), item.source_id);
        else await requestSuggestionCheck(sql, tid(c), a.id);
      }
      return c.json(await suggestionsView(sql, a));
    });

  route(app, {
      method: "get", path: "/v1/admin/assistants/{id}/versions", tag: A, summary: "Version history of an assistant (newest first)",
      description: "Every saved configuration, who saved it, the note given, and which fields changed.",
      auth: "admin", response: { status: 200, schema: AssistantVersionList },
    },
    async (c) => {
      const a = await getAssistant(sql, tid(c), param(c, "id"));
      if (!a) throw notFound("assistant");
      return c.json({ items: await listVersions(sql, tid(c), a.id) });
    });

  route(app, { method: "get", path: "/v1/admin/assistants/{id}/versions/{version}", tag: A, summary: "One saved configuration", auth: "admin", response: { status: 200, schema: AssistantVersionDetail } },
    async (c) => {
      const v = await getVersion(sql, tid(c), param(c, "id"), Number.parseInt(param(c, "version"), 10) || 0);
      if (!v) throw notFound("version");
      return c.json(v);
    });

  route(app, {
      method: "post", path: "/v1/admin/assistants/{id}/versions/{version}/restore", tag: A, summary: "Restore a saved configuration",
      description: "Saves it as a new version (history is never rewritten). Knowledge sources, actions and MCP servers deleted since are left out.",
      auth: "admin", body: RestoreVersionInput, response: { status: 200, schema: Assistant },
    },
    async (c, { body }) => {
      const n = Number.parseInt(param(c, "version"), 10) || 0;
      const v = await getVersion(sql, tid(c), param(c, "id"), n);
      if (!v) throw notFound("version");
      const cfg = v.config;
      const models = s.models.forTenant(tid(c));
      if (!models.hasAlias(cfg.modelAlias)) {
        throw badRequest(`version ${n} uses the model alias "${cfg.modelAlias}", which is no longer configured`, { aliases: models.describe().map((m) => m.alias) });
      }
      const existing = async (table: "knowledge_sources" | "actions" | "mcp_servers" | "playbooks", ids: string[]) =>
        ids.length ? new Set((await sql<{ id: string }[]>`SELECT id FROM ${sql(table)} WHERE tenant_id = ${tid(c)} AND id = ANY(${ids})`).map((r) => r.id)) : new Set<string>();
      const [srcs, acts, mcps, pbks] = await Promise.all([
        existing("knowledge_sources", cfg.sourceIds), existing("actions", cfg.actionIds), existing("mcp_servers", cfg.mcpServerIds), existing("playbooks", cfg.playbookIds),
      ]);
      const feedId = cfg.suggestionSources.feedSourceId;
      const feedKept = !!feedId && (await existing("knowledge_sources", [feedId])).has(feedId);
      const next = {
        ...cfg,
        suggestionSources: { ...cfg.suggestionSources, feedSourceId: feedKept ? feedId : null },
        sourceIds: cfg.sourceIds.filter((x) => srcs.has(x)),
        actionIds: cfg.actionIds.filter((x) => acts.has(x)),
        mcpServerIds: cfg.mcpServerIds.filter((x) => mcps.has(x)),
        playbookIds: cfg.playbookIds.filter((x) => pbks.has(x)),
      };
      const count = (x: typeof cfg) => x.sourceIds.length + x.actionIds.length + x.mcpServerIds.length + x.playbookIds.length;
      const dropped = count(cfg) - count(next) + (feedId && !feedKept ? 1 : 0);
      const note = body.note ?? `Restored version ${n}${dropped ? ` (left out ${dropped} deleted reference${dropped > 1 ? "s" : ""})` : ""}`;
      const a = await updateAssistant(sql, tid(c), param(c, "id"), next, { by: actorName(c), note });
      if (!a) throw notFound("assistant");
      return c.json(toAssistant(a));
    });

  route(app, { method: "delete", path: "/v1/admin/assistants/{id}", tag: A, summary: "Delete an assistant (and its widgets and evaluation suites)", auth: "admin", owner: "assistants.delete", response: { status: 204 } },
    async (c) => {
      if (!(await deleteAssistant(sql, tid(c), param(c, "id")))) throw notFound("assistant");
      return c.body(null, 204);
    });

  // ------------------------------------------------------------------- widgets
  route(app, { method: "get", path: "/v1/admin/widgets", tag: A, summary: "List widgets", auth: "admin", response: { status: 200, schema: z.array(Widget) } },
    async (c) => c.json((await listWidgets(sql, tid(c))).map((w) => toWidget(w, s.secretsKey))));

  route(app, {
      method: "post", path: "/v1/admin/widgets", tag: A, summary: "Create a widget",
      description: "Returns the identity secret ONCE. Keep it on your backend; it signs user tokens.",
      auth: "admin", body: WidgetInput, response: { status: 201, schema: CreatedWidget },
    },
    async (c, { body }) => {
      await assertWidgetAssistant(sql, tid(c), body.assistantId);
      refusePublicSuffix(body.allowedOrigins);
      refuseAnswerLanguages(body);
      const secret = newSecret();
      const w = await createWidget(sql, tid(c), body, encrypt(s.secretsKey, secret));
      return c.json({ widget: toWidget(w, s.secretsKey), identitySecret: secret, embedSnippet: snippet(w.id) }, 201);
    });

  route(app, { method: "get", path: "/v1/admin/widgets/{id}", tag: A, summary: "Get a widget", auth: "admin", response: { status: 200, schema: Widget } },
    async (c) => {
      const w = await getWidget(sql, tid(c), param(c, "id"));
      if (!w) throw notFound("widget");
      return c.json(toWidget(w, s.secretsKey));
    });

  route(app, { method: "get", path: "/v1/admin/widgets/{id}/snippet", tag: A, summary: "Embed snippet for a widget", auth: "admin", response: { status: 200, schema: Snippet } },
    async (c) => {
      const w = await getWidget(sql, tid(c), param(c, "id"));
      if (!w) throw notFound("widget");
      return c.json({ html: snippet(w.id) });
    });

  route(app, { method: "patch", path: "/v1/admin/widgets/{id}", tag: A, summary: "Update a widget", auth: "admin", body: WidgetPatch, response: { status: 200, schema: Widget } },
    async (c, { body }) => {
      if (body.assistantId) await assertWidgetAssistant(sql, tid(c), body.assistantId);
      refusePublicSuffix(body.allowedOrigins);
      // Checked on the saved row merged with the patch, only when the patch changes the languages or the widget's language.
      const languages = body.answerLanguages !== undefined || body.defaultLocale !== undefined;
      const w = await updateWidget(sql, tid(c), param(c, "id"), stripUndefined(body), languages
        ? (saved) => refuseAnswerLanguages({ answerLanguages: body.answerLanguages ?? answerLanguagesOf(saved), defaultLocale: body.defaultLocale !== undefined ? body.defaultLocale : saved.default_locale })
        : undefined);
      if (!w) throw notFound("widget");
      widgets.invalidate(w.id);
      return c.json(toWidget(w, s.secretsKey));
    });

  route(app, { method: "post", path: "/v1/admin/widgets/{id}/rotate-secret", tag: A, summary: "Rotate the identity secret", description: "Existing user tokens stop working immediately.", auth: "admin", response: { status: 200, schema: WidgetSecret } },
    async (c) => {
      const secret = newSecret();
      if (!(await setWidgetSecret(sql, tid(c), param(c, "id"), encrypt(s.secretsKey, secret)))) throw notFound("widget");
      widgets.invalidate(param(c, "id"));
      return c.json({ widgetId: param(c, "id"), identitySecret: secret });
    });

  route(app, {
      method: "post", path: "/v1/admin/widgets/{id}/pause", tag: A, summary: "Pause a widget",
      description:
        "Stops the chat at once, for an incident or until something is fixed: new conversations, questions, searches and help-center reads get " +
        "403 `widget_paused` (questions are checked on the database, so none is taken once this returned; other server instances follow within " +
        "about 5 seconds for the rest, so a search there may still run meanwhile). Once this has returned nothing new starts for the widget's " +
        "visitors: a question taken before ends with run.cancelled (reason `widget_paused`; stored as cancelled, not counted as a failure) " +
        "before its next model call, a failover to another model, or a tool (a knowledge search, an action, a page tool; an action the visitor " +
        "approves afterwards is not performed, though tool-results answers 204), each read on the database milliseconds before it, keeping as " +
        "cancelled the answer it had begun; an answer already being written finishes (complete when it calls no tool, without follow-up " +
        "questions). The team's own AI tools (inbox drafts, Insights topic reports) keep working. " +
        "`mode` says what visitors see: `hide`, no button on pages loaded from now on (within a minute: the public config is cached), and a chat " +
        "already open shows a notice at the next question; `notice`, the button stays and the chat shows a fixed notice with the widget's notice " +
        "and links. Conversations a person on the team handles go on (messages, replies), and visitors can still ask for a person (without an AI " +
        "summary). Pausing a paused widget changes only `mode`; with `whilePaused`, a widget that is not paused (resumed meanwhile) gives 409 " +
        "`not_paused` and stays as it is. Not part of PATCH, and `updatedAt` does not change: a form saved meanwhile neither undoes nor " +
        "overwrites it. Recorded in the audit log (`widgets.pause`, with the mode).",
      auth: "admin", body: PauseWidgetInput, response: { status: 200, schema: Widget },
    },
    async (c, { body }) => {
      const w = await pauseWidget(sql, tid(c), param(c, "id"), body.mode, actorName(c), body.whilePaused);
      if (!w && body.whilePaused && (await getWidget(sql, tid(c), param(c, "id")))) throw conflictBecause("the widget is not paused: someone resumed it meanwhile", "not_paused");
      if (!w) throw notFound("widget");
      widgets.invalidate(w.id);
      return c.json(toWidget(w, s.secretsKey));
    });

  route(app, {
      method: "post", path: "/v1/admin/widgets/{id}/resume", tag: A, summary: "Resume a paused widget",
      description:
        "Questions, new conversations, searches and help-center reads are taken again at once on every server instance (a pause an instance still " +
        "holds in its copy of the widget is confirmed on the database first); pages loaded from now on show the chat as before (within a minute). " +
        "Nothing to do when it runs. Recorded in the audit log (`widgets.resume`).",
      auth: "admin", response: { status: 200, schema: Widget },
    },
    async (c) => {
      const w = await resumeWidget(sql, tid(c), param(c, "id"));
      if (!w) throw notFound("widget");
      widgets.invalidate(w.id);
      return c.json(toWidget(w, s.secretsKey));
    });

  route(app, { method: "delete", path: "/v1/admin/widgets/{id}", tag: A, summary: "Delete a widget (and its conversations)", auth: "admin", owner: "widgets.delete", response: { status: 204 } },
    async (c) => {
      if (!(await deleteWidget(sql, tid(c), param(c, "id")))) throw notFound("widget");
      widgets.invalidate(param(c, "id"));
      return c.body(null, 204);
    });

  // ------------------------------------------------------------------ knowledge
  route(app, { method: "get", path: "/v1/admin/sources", tag: A, summary: "List knowledge sources", description: WHOLE_ADDRESS_NOTE, auth: "admin", response: { status: 200, schema: z.array(KnowledgeSource) } },
    async (c) => c.json((await listSources(sql, tid(c))).map((r) => toSource(r, s.secretsKey, wholeAddress(c, r.type)))));

  route(app, {
      method: "post", path: "/v1/admin/sources", tag: A, summary: "Create a knowledge source",
      description:
        "url and sitemap sources are crawled in the background right away (a sitemap URL ending in /llms.txt is read as an llms.txt index). " +
        "manual sources are filled with PUT .../documents or by uploading files; answers sources with PUT .../answers. " +
        "api sources read the JSON API at url with `config` (items path, field mapping, pagination); request headers are stored encrypted and never returned. " +
        `suggestions sources read a JSON list of suggested questions at url with \`feed\` (defaults: a content_feed feed), every ${FEED_SYNC_HOURS} hours unless syncIntervalHours says otherwise (at most ${FEED_MAX_SYNC_HOURS}, so that its items never expire between reads; null: only when synced by hand); they are never indexed.`,
      auth: "admin", body: KnowledgeSourceInput, response: { status: 201, schema: KnowledgeSource },
    },
    async (c, { body }) => {
      const src = await createSourceChecked(sql, writer(c), body);
      if (src.description) await embedSourceDescriptions(s.ingest, { tenantId: tid(c), sourceId: src.id });
      if (!isPushedSource(src.type) && (await queueSourceSync(sql, tid(c), src.id))) src.status = "queued";
      return c.json(toSource(src, s.secretsKey), 201);
    });

  route(app, { method: "get", path: "/v1/admin/sources/{id}", tag: A, summary: "Get a knowledge source", description: WHOLE_ADDRESS_NOTE, auth: "admin", response: { status: 200, schema: KnowledgeSource } },
    async (c) => {
      const src = await getSource(sql, tid(c), param(c, "id"));
      if (!src) throw notFound("source");
      return c.json(toSource(src, s.secretsKey, wholeAddress(c, src.type)));
    });

  route(app, {
      method: "post", path: "/v1/admin/sources/{id}/sync", tag: A, summary: "Re-crawl a source now",
      description:
        "Without a body, or with one not sent as JSON, one that does not parse or one not a JSON object, an ordinary sync (nothing happens while one is queued or running). " +
        "`api` and `sitemap` sources: `acceptShorterList` accepts, for this one sync, the list the last sync refused, by the `id` of the source's `shorterList` as it was read: " +
        "409 `changed` when the source refuses no list or another one by then, 409 `already_running` while a sync of the source is queued, running or waiting to be tried again.",
      auth: "admin", body: SourceSyncInput, bodyOptional: true, response: { status: 202, schema: KnowledgeSource },
    },
    async (c, { body }) => {
      const src = await getSource(sql, tid(c), param(c, "id"));
      if (!src) throw notFound("source");
      if (isPushedSource(src.type)) throw badRequest(`${src.type} sources are not crawled: update them with PUT /${src.type === "answers" ? "answers" : "documents"}`);
      const accept = body.acceptShorterList;
      const running = () => conflictBecause("a sync of this source is queued, running or waiting to be tried again: accept the shorter list when it has ended", "already_running");
      let acceptShorterList: ShorterListAcceptance | undefined;
      if (accept) {
        if (!isListSource(src.type)) {
          throw badRequest("only api and sitemap sources refuse a shorter list", [{ path: "acceptShorterList", message: "only api and sitemap sources refuse a shorter list", code: "custom" }]);
        }
        if (src.status === "queued" || src.status === "running") throw running();
        // The admin accepts the list they read (its id), and only while it is the one the last sync refused: a
        // sync since may have refused another one. What the accepted sync would remove and the settings it read
        // with come from that refusal, never from the request: it removes exactly those documents, under those
        // settings, or nothing.
        const refused = refusedState(src);
        if (!refused || shorterListId(src.id, refused) !== accept.id) {
          throw conflictBecause("the last sync of this source refused no list, or another one than this id names: there is nothing to accept (read the source again)", "changed");
        }
        const actor = c.get("actor");
        acceptShorterList = {
          items: refused.items,
          toRemove: refused.toRemove,
          digest: refused.digest,
          scope: refused.scope,
          actor: { type: actor.type, id: actor.id, name: actor.type === "user" ? (actor.email ?? actor.name) : actor.name },
          requestId: c.get("requestId") ?? null,
        };
      }
      // An acceptance is not queued while another sync job of the source waits (a failed attempt to be tried again may carry one).
      if (await queueSourceSync(sql, tid(c), src.id, acceptShorterList ? { acceptShorterList } : {}, !!acceptShorterList)) {
        src.status = "queued";
        src.last_error = null;
      } else if (accept) {
        throw running();
      }
      return c.json(toSource(src, s.secretsKey, wholeAddress(c, src.type)), 202);
    });

  route(app, { method: "patch", path: "/v1/admin/sources/{id}", tag: A, summary: "Update a knowledge source", auth: "admin", body: KnowledgeSourcePatch, response: { status: 200, schema: KnowledgeSource } },
    async (c, { body }) => {
      const saved = await updateSourceChecked(sql, writer(c), param(c, "id"), body);
      if (!saved) throw notFound("source");
      const { before, source: src } = saved;
      if (src.description && src.description !== before.description) await embedSourceDescriptions(s.ingest, { tenantId: tid(c), sourceId: src.id });
      // Who may read it, or its description, can change what answers suggested questions.
      await sourceChanged(sql, tid(c), src.id);
      return c.json(toSource(src, s.secretsKey));
    });

  route(app, {
      method: "post", path: "/v1/admin/sources/test-api", tag: A, summary: "Try the settings of an api source",
      description:
        "Reads the first page of the API with these settings and returns the first 3 documents it would store (content cut for preview). Nothing is saved. " +
        `Without config.headers, the headers stored for sourceId are used. A test sends at most ${TEST_MAX_REQUESTS} requests, redirects included, tries no request again ` +
        "(an API answering 429 or 503 fails it) and stops after SOURCE_TEST_TIMEOUT_MS (10 s by default) with `reason: timeout` and `details.seconds`. " +
        `A tenant runs up to ${SOURCE_TESTS_PER_MINUTE} tests a minute (test-api and test-feed together), then gets 429 \`rate_limited\` with Retry-After.`,
      auth: "admin", body: ApiSourceTestInput, response: { status: 200, schema: ApiSourceTestResult },
    },
    async (c, { body }) => {
      await s.limiter.hit(`source-test:${tid(c)}`, SOURCE_TESTS_PER_MINUTE, 60);
      const headers = await testHeaders(c, body.config.headers, body.sourceId, body.url, "config.headers");
      const limits = testLimits(s.cfg.SOURCE_TEST_TIMEOUT_MS);
      try {
        const r = await previewApi(body.url, body.config, { allowPrivate: s.ingest.allowPrivate, headers, ...limits });
        return c.json({ itemCount: r.itemCount, documents: r.documents.map((d) => ({ externalId: d.externalId, title: d.title, url: d.url, published: d.published, modified: d.modified, content: d.content })) });
      } catch (err) {
        throw testFailed("API", err, limits.signal);
      }
    });

  /**
   * Why a test of the settings failed, with a stable `details.reason` (and `details.status` for http_error) when the
   * cause is known; past its time limit, `timeout` with the limit in `details.seconds`.
   */
  function testFailed(what: "API" | "feed", err: unknown, deadline: AbortSignal): ApiError {
    if (deadline.aborted) {
      const seconds = Math.round(s.cfg.SOURCE_TEST_TIMEOUT_MS / 1000);
      return new ApiError(ErrorCode.BadRequest, `could not read the ${what}: the test stopped after ${seconds} s, the longest a test waits (a sync waits longer)`, { reason: "timeout", seconds });
    }
    const reason = err instanceof ApiPageError ? err.reason : err instanceof ApiThrottled ? "http_error" : undefined;
    const status = err instanceof ApiPageError || err instanceof ApiThrottled ? err.status : undefined;
    return new ApiError(ErrorCode.BadRequest, `could not read the ${what}: ${(err as Error).message}`, reason ? { reason, ...(status ? { status } : {}) } : undefined);
  }

  /** The headers a test sends: those given, else those stored for `sourceId`, only to that source's own origin (`field`: where they are given). */
  async function testHeaders(c: Context<AppEnv>, given: Record<string, string> | undefined, sourceId: string | undefined, url: string, field: string): Promise<Record<string, string>> {
    if (given !== undefined || !sourceId) return given ?? {};
    const src: SourceRow | null = await getSource(sql, tid(c), sourceId);
    if (!src) throw notFound("source");
    // Stored headers (API keys) only ever go to the origin of the source they were saved for.
    const origin = src.url ? originOf(src.url) : null;
    if (src.secret_headers_enc && (!origin || originOf(url) !== origin)) throw secretOriginChanged(field, "headers", src.url);
    // Headers saved under another SECRET_KEY: a 400 with `reason: "secret_unreadable"` (app.ts).
    return openHeaders(s.secretsKey, src.secret_headers_enc, { kind: "source", id: src.id, tenantId: src.tenant_id }, s.log);
  }

  route(app, {
      method: "post", path: "/v1/admin/sources/test-feed", tag: A, summary: "Try the settings of a suggestions source",
      description:
        "Reads the feed with these settings (100 items at most) and returns how many items it has and the first 10 by rank, each with why it would be skipped " +
        "(`no_text`, `too_short`, `too_long`, `personal_data`, `duplicate`); personal data in the texts is masked. Nothing is saved. Without feed.headers, the headers stored for sourceId are used. " +
        `Limits as for test-api: a feed whose pages need more than ${TEST_MAX_REQUESTS} requests is shown with the items of the pages read, ` +
        `and up to ${SOURCE_TESTS_PER_MINUTE} tests a minute per tenant, test-api included.`,
      auth: "admin", body: SuggestionFeedTestInput, response: { status: 200, schema: SuggestionFeedTestResult },
    },
    async (c, { body }) => {
      await s.limiter.hit(`source-test:${tid(c)}`, SOURCE_TESTS_PER_MINUTE, 60);
      const headers = await testHeaders(c, body.feed.headers, body.sourceId, body.url, "feed.headers");
      const limits = testLimits(s.cfg.SOURCE_TEST_TIMEOUT_MS);
      try {
        const read = await readFeed(body.url, body.feed, { allowPrivate: s.ingest.allowPrivate, headers, ...limits });
        const items = feedItems(read.raw, body.feed).slice(0, FEED_PREVIEW_ITEMS);
        return c.json({
          itemCount: read.raw.length,
          // Masked, as everywhere in the console: also an item skipped for another reason (too long) may hold personal data.
          items: items.map((i) => ({ text: redactPii(i.text), language: i.language, rank: i.rank, url: i.targetUrl, externalId: i.externalId, skipped: i.skipped })),
        });
      } catch (err) {
        throw testFailed("feed", err, limits.signal);
      }
    });

  route(app, {
      method: "post", path: "/v1/admin/sources/{id}/files", tag: A, summary: "Upload files to a manual source",
      description:
        "multipart/form-data with one or more `file` fields (PDF, DOCX, HTML, Markdown, plain text; up to 20 MB each, 25 files per request). " +
        "Uploading a file with the same name replaces the earlier version.",
      auth: "admin", response: { status: 200, schema: FileUploadResult },
    },
    async (c) => {
      const src = await getSource(sql, tid(c), param(c, "id"));
      if (!src) throw notFound("source");
      if (src.type !== "manual") throw badRequest("files can only be added to manual sources (crawled sources would remove them on the next sync)");
      let form: Record<string, string | File | (string | File)[]>;
      try {
        form = await c.req.parseBody({ all: true });
      } catch {
        throw badRequest("expected multipart/form-data");
      }
      const files = ([] as (string | File)[]).concat(form.file ?? form["file[]"] ?? []).filter((f): f is File => typeof f !== "string");
      if (!files.length) throw badRequest("no files: send them as multipart/form-data fields named \"file\"");
      if (files.length > 25) throw badRequest("at most 25 files per request");
      const results: FileUploadResult["results"] = [];
      const failed = (name: string, code: FileUploadCode, error: string, limit?: number, pageLimits?: typeof HTML_LIMITS) =>
        results.push({ name, documentId: null, title: null, changed: false, error, code, ...(limit ? { limit } : {}), ...(pageLimits ? { pageLimits } : {}) });
      for (const f of files) {
        const name = (f.name || "upload").replace(/[\\/]+/g, "_").slice(0, 200);
        if (!f.size) {
          failed(name, "file_empty", "the file is empty");
          continue;
        }
        if (f.size > KNOWLEDGE_FILE_MAX_BYTES) {
          failed(name, "file_too_large", "file larger than 20 MB", KNOWLEDGE_FILE_MAX_BYTES);
          continue;
        }
        try {
          const doc = await extractDocument(Buffer.from(await f.arrayBuffer()), { contentType: f.type, name });
          // Knowledge stored in part would look complete (as a PDF with too many pages): the file is split instead.
          if (doc.truncated) {
            failed(name, "file_too_large", `the file is too large to read whole (${HTML_LIMITS_TEXT}): split it into smaller files`, undefined, HTML_LIMITS);
            continue;
          }
          if (!doc.text.trim()) throw new DocumentWithoutTextError("no text found");
          const r = await upsertDocument(s.ingest, src, { externalId: `file:${name}`, title: doc.title, url: null, content: doc.text, published: doc.published, modified: doc.modified });
          results.push({ name, documentId: r.id, title: doc.title, changed: r.changed, error: null, code: null });
        } catch (err) {
          const code = documentProblem(err);
          if (!code) s.log.warn({ err, file: name }, "file ingest failed");
          failed(name, code ?? "file_unreadable", code ? (err as Error).message : "could not read this file");
        }
      }
      if (results.some((x) => x.documentId)) await setSourceStatus(sql, tid(c), src.id, "succeeded");
      if (results.some((x) => x.changed)) await sourceChanged(sql, tid(c), src.id);
      return c.json({ results });
    });

  route(app, { method: "delete", path: "/v1/admin/sources/{id}", tag: A, summary: "Delete a source and all its documents", auth: "admin", response: { status: 204 } },
    async (c) => {
      if (!(await deleteSource(sql, tid(c), param(c, "id"), actorName(c)))) throw notFound("source");
      return c.body(null, 204);
    });

  route(app, { method: "get", path: "/v1/admin/sources/{id}/documents", tag: A, summary: "List documents of a source", auth: "admin", query: DocPage, response: { status: 200, schema: z.array(KnowledgeDocument) } },
    async (c, { query }) => {
      if (!(await getSource(sql, tid(c), param(c, "id")))) throw notFound("source");
      return c.json(await listDocuments(sql, tid(c), param(c, "id"), query.limit, query.offset, query.externalId));
    });

  route(app, {
      method: "put", path: "/v1/admin/sources/{id}/documents", tag: A, summary: "Upsert a document",
      description:
        "Push content from any system (CMS, ticketing, docs build) into a manual source. Same externalId replaces; unchanged content is a no-op (`changed: false`), " +
        "except the first push after an upgrade that splits documents into passages differently (1.0.46), which splits it again and answers `changed: true`. " +
        "Crawled sources are rejected (the next sync would remove the document).",
      auth: "admin", body: DocumentInput, response: { status: 200, schema: z.object({ id: z.string(), changed: z.boolean() }) },
    },
    async (c, { body }) => {
      const src = await getSource(sql, tid(c), param(c, "id"));
      if (!src) throw notFound("source");
      if (src.type === "answers") throw badRequest("answers sources are updated with PUT /answers");
      if (src.type !== "manual") throw badRequest("documents can only be pushed to manual sources (crawled sources would remove them on the next sync)");
      const result = await upsertDocument(s.ingest, src, {
        externalId: body.externalId ?? body.url ?? body.title,
        title: body.title,
        url: body.url,
        content: body.content,
        published: body.publishedAt ? normalizeDate(body.publishedAt) : null,
        modified: body.modifiedAt ? normalizeDate(body.modifiedAt) : null,
      });
      await setSourceStatus(sql, tid(c), src.id, "succeeded");
      if (result.changed) await sourceChanged(sql, tid(c), src.id);
      return c.json(result);
    });

  route(app, {
      method: "delete", path: "/v1/admin/sources/{id}/documents", tag: A, summary: "Delete a document by externalId",
      description: "Lets the system that pushed a document remove it with its own id, without looking up the document id first.",
      auth: "admin", query: DocByExternalId, response: { status: 204 },
    },
    async (c, { query }) => {
      const src = await getSource(sql, tid(c), param(c, "id"));
      if (!src) throw notFound("source");
      if (!(await deleteSourceDocument(s.ingest, src, { externalId: query.externalId }))) throw notFound("document");
      await sourceChanged(sql, tid(c), param(c, "id"));
      return c.body(null, 204);
    });

  route(app, { method: "delete", path: "/v1/admin/sources/{id}/documents/{docId}", tag: A, summary: "Delete a document", auth: "admin", response: { status: 204 } },
    async (c) => {
      const src = await getSource(sql, tid(c), param(c, "id"));
      if (!src || !(await deleteSourceDocument(s.ingest, src, { id: param(c, "docId") }))) throw notFound("document");
      await sourceChanged(sql, tid(c), param(c, "id"));
      return c.body(null, 204);
    });

  // Verified answers: only in `answers` sources.
  const answersSource = async (c: Context<AppEnv>) => {
    const src = await getSource(sql, tid(c), param(c, "id"));
    if (!src) throw notFound("source");
    if (src.type !== "answers") throw badRequest("verified answers belong in an answers source");
    return src;
  };

  route(app, { method: "get", path: "/v1/admin/sources/{id}/answers", tag: A, summary: "List verified answers", auth: "admin", response: { status: 200, schema: z.array(VerifiedAnswer) } },
    async (c) => c.json(await listAnswers(s.ingest, tid(c), (await answersSource(c)).id)));

  route(app, {
      method: "put", path: "/v1/admin/sources/{id}/answers", tag: A, summary: "Add or replace a verified answer",
      description:
        "A question (first line; further lines are other ways people ask it) and the answer the team checked. " +
        "Assistants that read this source follow it over other sources when it answers the visitor's question. Send `id` to replace an answer.",
      auth: "admin", body: VerifiedAnswerInput, response: { status: 200, schema: VerifiedAnswer },
    },
    async (c, { body }) => {
      const src = await answersSource(c);
      // A question copied from a visitor is masked: roles that only read configuration see answers.
      const { fromVisitor, ...input } = body;
      const r = await saveAnswer(s.ingest, src, fromVisitor ? { ...input, question: redactPii(input.question), fromVisitor } : input, actorName(c));
      if (!r) throw notFound("answer");
      await setSourceStatus(sql, tid(c), src.id, "succeeded");
      await sourceChanged(sql, tid(c), src.id);
      return c.json(r.answer);
    });

  route(app, {
      method: "post", path: "/v1/admin/sources/{id}/answers/import", tag: A, summary: "Import verified answers",
      description:
        "Up to 1000 question and answer pairs, e.g. from a spreadsheet, saved whole or not at all. A pair whose first question line matches an existing answer replaces it. " +
        "Rows that cannot be saved are left out and listed in `errors` (`index` in `items`, `line` from `items[].line` or `firstLine`, and a `code`). " +
        "Text with NUL or other control characters (a binary file) refuses the request with 400 `file_binary`.",
      auth: "admin", body: VerifiedAnswerImport, response: { status: 200, schema: VerifiedAnswerImportResult }, unstorableCode: ErrorCode.FileBinary,
    },
    async (c, { body }) => {
      const src = await answersSource(c);
      const binary = body.items.findIndex((x) => BINARY.test(x.question) || BINARY.test(x.answer));
      if (binary >= 0) {
        const line = body.items[binary]!.line ?? (body.firstLine !== undefined ? body.firstLine + binary : null);
        throw new ApiError(ErrorCode.FileBinary, "the file is not text: save it as CSV and import it again", { index: binary, line });
      }
      const { rows, errors } = checkImportRows(body.items, body.firstLine);
      const r = rows.length ? await importAnswers(s.ingest, src, rows, actorName(c)) : { created: 0, updated: 0, unchanged: 0 };
      if (rows.length) await setSourceStatus(sql, tid(c), src.id, "succeeded");
      if (r.created || r.updated) await sourceChanged(sql, tid(c), src.id);
      return c.json({ ...r, skipped: errors.length, errors });
    });

  route(app, { method: "delete", path: "/v1/admin/sources/{id}/answers/{answerId}", tag: A, summary: "Delete a verified answer", auth: "admin", response: { status: 204 } },
    async (c) => {
      const src = await answersSource(c);
      if (!(await deleteAnswer(s.ingest, tid(c), src.id, param(c, "answerId")))) throw notFound("answer");
      await sourceChanged(sql, tid(c), src.id);
      return c.body(null, 204);
    });

  // ------------------------------------------------------------- conversations
  const ConversationQuery = AdminPage.extend({
    handoff: HandoffState.optional(),
    /** `me`, or a console user id. */
    assignee: z.string().max(64).optional(),
    sort: ConversationSort.default("recent"),
  }).refine((q) => q.sort !== "waiting_oldest" || q.handoff === "waiting", {
    message: "sort=waiting_oldest needs handoff=waiting",
    path: ["sort"],
    params: { reason: "sort_needs_waiting" },
  });
  route(app, {
      method: "get", path: "/v1/admin/conversations", tag: A, summary: "Browse conversations",
      description:
        "Most recently active first. `handoff` filters the human inbox: `waiting` (handoff requested, nobody joined), `active` (a person is handling it), `resolved`, `any`. " +
        "With `handoff=waiting`, `sort=waiting_oldest` lists the longest waiting first (by `waitingSince`), across pages.",
      auth: "admin", query: ConversationQuery, response: { status: 200, schema: z.object({ items: z.array(AdminConversation), nextCursor: z.string().nullable() }) },
    },
    async (c, { query }) => {
      const assigneeId = query.assignee === "me" ? c.get("actor").id : query.assignee;
      const rows = await adminListConversations(sql, tid(c), query.limit + 1, query.cursor ?? null, { handoff: query.handoff, assigneeId, sort: query.sort });
      const items = rows.slice(0, query.limit);
      return c.json({ items, nextCursor: rows.length > query.limit ? (items.at(-1)?.id ?? null) : null });
    });

  route(app, { method: "get", path: "/v1/admin/conversations/{id}/messages", tag: A, summary: "Read a conversation", auth: "admin", query: AdminPage, response: { status: 200, schema: MessageList } },
    async (c, { query }) => {
      const conv = await adminGetConversation(sql, tid(c), param(c, "id"));
      if (!conv) throw notFound("conversation");
      const rows = await listMessages(sql, tid(c), conv.id, query.limit + 1, query.cursor ?? null);
      const hasMore = rows.length > query.limit;
      const items = hasMore ? rows.slice(1) : rows;
      return c.json({ items: items.map(toMessage), nextCursor: hasMore ? (items[0]?.id ?? null) : null });
    });

  route(app, {
      method: "get", path: "/v1/admin/conversations/{id}/runs", tag: A, summary: "Inspect how each answer was produced",
      description:
        "One trace per answer (the latest 100): passages given to the model, tools called and how long they took, tokens, model deployment and, since 1.0.47, " +
        "that model in words as read now (`model`), assistant version, guardrail and errors, and a timeline of events.",
      auth: "admin", response: { status: 200, schema: RunTraceList },
    },
    async (c) => {
      const conv = await adminGetConversation(sql, tid(c), param(c, "id"));
      if (!conv) throw notFound("conversation");
      const names = { models: s.models.forTenant(tid(c)), allowPrivate: s.cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS };
      return c.json({ items: await conversationTraces(sql, tid(c), conv.id, names) });
    });

  route(app, {
      method: "get", path: "/v1/admin/conversations/{id}/attachments/{attachmentId}", tag: A, summary: "Download an image or file a visitor attached",
      auth: "admin", response: { status: 200, description: "The image (shown inline) or file (downloaded)", contentType: "*/*" },
    },
    async (c) => {
      const a = await getAttachmentData(sql, tid(c), param(c, "id"), param(c, "attachmentId"));
      if (!a) throw notFound("attachment");
      return attachmentResponse(a, "private, no-store");
    });

  // ---------------------------------------------------------- models and usage
  route(app, {
      method: "get", path: "/v1/admin/models", tag: A, summary: "Model aliases and deployments",
      description: "`region` of each model and search model: the operator's setting, else the default for its address (a model on your network is where the installation runs: the vendor's hosting country).",
      auth: "admin", response: { status: 200, schema: z.array(ModelAliasInfo) },
    },
    async (c) => c.json(s.models.forTenant(tid(c)).describe(await hostingCountry(sql))));

  route(app, { method: "get", path: "/v1/admin/usage", tag: A, summary: "Usage and quality summary", auth: "admin", query: UsageQuery, response: { status: 200, schema: UsageSummary } },
    async (c, { query }) => {
      const to = new Date();
      // Whole UTC days, today the last: answers and tokens come from the usage ledger, which counts per UTC day and
      // keeps those of deleted conversations. Failures, speed and feedback are those of the answers still stored.
      const from = utcDaysStart(query.days, to);
      const used = await usageSince(sql, tid(c), from);
      const [r] = await sql<{ failed: string; p50: number | null; p95: number | null }[]>`
        SELECT count(*) FILTER (WHERE status = 'failed') AS failed,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY first_token_ms) AS p50,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY first_token_ms) AS p95
        FROM runs WHERE tenant_id = ${tid(c)} AND created_at >= ${from}`;
      const [f] = await sql<{ up: string; down: string }[]>`
        SELECT count(*) FILTER (WHERE feedback = 'up') AS up, count(*) FILTER (WHERE feedback = 'down') AS down
        FROM messages WHERE tenant_id = ${tid(c)} AND created_at >= ${from}`;
      const body: UsageSummary = {
        from: from.toISOString(),
        to: to.toISOString(),
        runs: used.runs,
        failedRuns: Number(r?.failed ?? 0),
        inputTokens: used.inputTokens,
        outputTokens: used.outputTokens,
        feedbackUp: Number(f?.up ?? 0),
        feedbackDown: Number(f?.down ?? 0),
        p50FirstTokenMs: r?.p50 ?? null,
        p95FirstTokenMs: r?.p95 ?? null,
      };
      return c.json(body);
    });
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
