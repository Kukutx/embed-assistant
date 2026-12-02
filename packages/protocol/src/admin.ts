/**
 * Admin API (`/v1/admin/*`). Authenticated with a tenant admin API key:
 * `Authorization: Bearer ea_admin_...`. Never called from host pages.
 */
import { z } from "zod";
import { ToolName, ToolParameters } from "./tools.js";

const Id = z.string().min(1).max(64);
const Timestamp = z.string();

export const AccessTag = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

/** Absolute http(s) URL. Other schemes (javascript:, data:, file:) are rejected everywhere. */
export const HttpUrl = z
  .string()
  .max(2048)
  .regex(/^https?:\/\/[^\s]+$/i, "must be an http(s) URL");

export const DEFAULT_HANDOFF_MESSAGE =
  "I've passed this conversation to our team. Someone will get back to you as soon as possible.";

/** "Talk to a person". The handoff itself is delivered through the `handoff.requested` webhook. */
/** How answers sound. Applied as rules in the system prompt, on top of the instructions. */
export const AnswerStyle = z.object({
  tone: z.enum(["neutral", "friendly", "formal"]).default("neutral"),
  /** short: a few sentences; medium: complete but compact; detailed: thorough, with steps and examples. */
  length: z.enum(["short", "medium", "detailed"]).default("medium"),
  /**
   * IANA time zone the assistant uses for "today" and "now" (e.g. Europe/Rome).
   * null = the visitor's own time zone (UTC when unknown).
   */
  timeZone: z
    .string()
    .max(64)
    .refine((tz) => isTimeZone(tz), "an IANA time zone such as Europe/Rome")
    .nullable()
    .default(null),
});
export type AnswerStyle = z.infer<typeof AnswerStyle>;
export const DEFAULT_STYLE: AnswerStyle = { tone: "neutral", length: "medium", timeZone: null };

/** True for a time zone name the runtime knows (IANA, e.g. Europe/Rome, or UTC). */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const HandoffConfig = z.object({
  enabled: z.boolean(),
  /** Shown to the visitor after a handoff. */
  message: z.string().min(1).max(1000),
  /** Optional contact page, ticket form or chat link offered with the message. */
  url: HttpUrl.nullable(),
  /** Label of the handoff button in the widget (default: localized "Talk to a person"). */
  label: z.string().max(60).nullable(),
});
export type HandoffConfig = z.infer<typeof HandoffConfig>;

export const DEFAULT_REFUSAL_MESSAGE = "Sorry, I can't help with that. Is there something else I can help you with?";
export const DEFAULT_SUPPORT_MESSAGE =
  "It sounds like you may be going through a hard time. You don't have to face it alone: please reach out to someone you trust, " +
  "or contact a local crisis line or emergency services if you are in danger.";

/**
 * Safety rules checked before (and while) the assistant answers. Blocked terms
 * are matched locally; topics, moderation and prompt-injection detection use a
 * classifier call on the `fast` model alias (falling back to the assistant's).
 * If the classifier is unavailable the message is allowed (fail open) and the
 * error is counted in metrics.
 */
export const GuardrailConfig = z.object({
  /** Words or phrases (case-insensitive, whole words; substrings for CJK/Thai) that block a question. */
  blockedTerms: z.array(z.string().trim().min(1).max(100)).max(500).default([]),
  /** Topics in plain language, e.g. "medical diagnosis" or "competitor products". Questions mainly about one are refused. */
  blockedTopics: z.array(z.string().trim().min(3).max(200)).max(30).default([]),
  /** Refuse harmful requests (violence, weapons, self-harm, sexual content, hate, illegal activity). */
  moderation: z.boolean().default(false),
  /** Refuse attempts to override the instructions, change the assistant's role or extract its prompt. */
  promptInjection: z.boolean().default(false),
  /** Also check answers: an answer containing a blocked term is replaced by the refusal message. */
  checkAnswers: z.boolean().default(true),
  /** Shown instead of an answer when a rule blocks the question. */
  refusalMessage: z.string().trim().min(1).max(1000).default(DEFAULT_REFUSAL_MESSAGE),
  /** Shown instead of the refusal when moderation detects self-harm. */
  supportMessage: z.string().trim().min(1).max(1000).default(DEFAULT_SUPPORT_MESSAGE),
});
export type GuardrailConfig = z.infer<typeof GuardrailConfig>;
export const DEFAULT_GUARDRAILS: GuardrailConfig = GuardrailConfig.parse({});

/** Which rule stopped an answer. */
export const GuardrailKind = z.enum(["term", "topic", "harmful", "injection", "answer_term"]);
export type GuardrailKind = z.infer<typeof GuardrailKind>;

export const Assistant = z.object({
  id: Id,
  name: z.string(),
  instructions: z.string(),
  modelAlias: z.string(),
  greeting: z.string(),
  suggestions: z.array(z.string()),
  placeholder: z.string().nullable(),
  disclaimer: z.string().nullable(),
  /** Knowledge sources this assistant may search. Empty = none (pure chat). */
  sourceIds: z.array(Id),
  /** Answer only from retrieved sources; say so when nothing relevant is found. */
  groundedOnly: z.boolean(),
  /** HTTP actions (tools) this assistant may call. */
  actionIds: z.array(Id),
  /** Remote MCP servers whose tools this assistant may call. */
  mcpServerIds: z.array(Id),
  handoff: HandoffConfig,
  /** Offer follow-up question suggestions after each answer. */
  followUps: z.boolean(),
  /** Rewrite follow-up questions into standalone search queries (uses the `fast` model alias). */
  queryRewrite: z.boolean(),
  /** Let the model run extra knowledge searches with its own queries. */
  agenticSearch: z.boolean(),
  /** Accept tools registered by the host page (`EmbedAssistant.registerTool`). */
  clientTools: z.boolean(),
  /** Mask e-mail addresses, phone numbers, card numbers and IBANs before storing or sending to a model. */
  redactPii: z.boolean(),
  guardrails: GuardrailConfig,
  /**
   * Remember facts that signed-in users share (preferences, the product they use) across
   * conversations. Users see and erase them in the widget; never applies to anonymous visitors.
   */
  memory: z.boolean(),
  /** Playbooks (step-by-step procedures) the assistant follows when a request matches one. */
  playbookIds: z.array(Id),
  style: AnswerStyle,
  version: z.number().int(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Assistant = z.infer<typeof Assistant>;

/** Field rules without defaults; Input adds defaults, Patch makes everything optional. */
const AssistantFields = {
  name: z.string().min(1).max(100),
  instructions: z.string().max(20000),
  modelAlias: z.string().min(1).max(64),
  greeting: z.string().max(500),
  suggestions: z.array(z.string().min(1).max(120)).max(6),
  placeholder: z.string().max(120).nullable(),
  disclaimer: z.string().max(300).nullable(),
  sourceIds: z.array(Id).max(100),
  groundedOnly: z.boolean(),
  actionIds: z.array(Id).max(50),
  mcpServerIds: z.array(Id).max(20),
  handoff: HandoffConfig,
  followUps: z.boolean(),
  queryRewrite: z.boolean(),
  agenticSearch: z.boolean(),
  clientTools: z.boolean(),
  redactPii: z.boolean(),
  guardrails: GuardrailConfig,
  memory: z.boolean(),
  playbookIds: z.array(Id).max(50),
  style: AnswerStyle,
};

export const AssistantInput = z.object({
  name: AssistantFields.name,
  instructions: AssistantFields.instructions.default(""),
  modelAlias: AssistantFields.modelAlias.default("standard"),
  greeting: AssistantFields.greeting.default("Hi! How can I help you today?"),
  suggestions: AssistantFields.suggestions.default([]),
  placeholder: AssistantFields.placeholder.default(null),
  disclaimer: AssistantFields.disclaimer.default(null),
  sourceIds: AssistantFields.sourceIds.default([]),
  groundedOnly: AssistantFields.groundedOnly.default(true),
  actionIds: AssistantFields.actionIds.default([]),
  mcpServerIds: AssistantFields.mcpServerIds.default([]),
  handoff: HandoffConfig.default({ enabled: false, message: DEFAULT_HANDOFF_MESSAGE, url: null, label: null }),
  followUps: AssistantFields.followUps.default(true),
  queryRewrite: AssistantFields.queryRewrite.default(true),
  agenticSearch: AssistantFields.agenticSearch.default(true),
  clientTools: AssistantFields.clientTools.default(true),
  redactPii: AssistantFields.redactPii.default(false),
  guardrails: GuardrailConfig.default(DEFAULT_GUARDRAILS),
  memory: AssistantFields.memory.default(false),
  playbookIds: AssistantFields.playbookIds.default([]),
  style: AnswerStyle.default(DEFAULT_STYLE),
  changeNote: z.string().trim().max(300).optional(),
});
export type AssistantInput = z.infer<typeof AssistantInput>;
/** PATCH body: only the fields present are changed (no defaults are applied). */
export const AssistantPatch = z.object(AssistantFields).partial().extend({
  /** Why it changed; kept in the version history. */
  changeNote: z.string().trim().max(300).optional(),
});

/**
 * Try a configuration before saving it: the question is answered with the saved assistant (or a new one's
 * defaults) changed by `draft`, without a conversation and without side effects.
 */
export const AssistantPreviewInput = z.object({
  /** The assistant to start from; omit it to try a new assistant. */
  assistantId: Id.optional(),
  /** Unsaved changes, as in PATCH; a new assistant needs at least its sources here. */
  draft: z.object(AssistantFields).partial().default({}),
  question: z.string().trim().min(1).max(4000),
  /** Earlier turns of this preview, oldest first. */
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(8000) })).max(20).default([]),
  /** Access groups to answer as (besides `public`), for restricted knowledge. */
  access: z.array(AccessTag).max(20).default([]),
});
export const AssistantPreview = z.object({
  answer: z.string(),
  citations: z.array(z.object({ index: z.number().int(), documentId: z.string(), title: z.string(), url: z.string().nullable(), verified: z.boolean().optional() })),
  /** The guardrail that refused the question, if one did. */
  guardrail: z.object({ kind: GuardrailKind, detail: z.string() }).nullable(),
  /** The model asked for a person (a preview only reports it). */
  handoff: z.boolean(),
  refused: z.boolean(),
  usage: z.object({ inputTokens: z.number().int(), outputTokens: z.number().int() }),
  latencyMs: z.number().int(),
});

/** An assistant's configuration as stored in its version history. */
export const AssistantConfig = z.object(AssistantFields);
export type AssistantConfig = z.infer<typeof AssistantConfig>;
export const AssistantVersion = z.object({
  version: z.number().int(),
  createdAt: Timestamp,
  /** Who saved it (key or person name); null for versions from before 1.0.9. */
  createdBy: z.string().nullable(),
  note: z.string().nullable(),
  /** Fields that differ from the previous version. */
  changes: z.array(z.string()),
});
export type AssistantVersion = z.infer<typeof AssistantVersion>;
export const AssistantVersionList = z.object({ items: z.array(AssistantVersion) });
export const AssistantVersionDetail = AssistantVersion.extend({ config: AssistantConfig });
export const RestoreVersionInput = z.object({ note: z.string().trim().max(300).optional() });

export const Origin = z
  .string()
  .regex(/^(https?:\/\/[^/\s]+|\*)$/, "an origin like https://example.com, or *");

export const WidgetIcon = z.enum(["chat", "help", "support", "sparkle"]);
/** Widget design: default; institutional (public administration, Bootstrap Italia look, the site's brand colour); minimal; rounded. */
export const WidgetPreset = z.enum(["default", "institutional", "minimal", "rounded"]);
/** Icon of a start-screen link. */
export const LinkIcon = z.enum(["link", "doc", "calendar", "user", "alert", "phone", "mail", "pin"]);
/** Where the widget keeps the visitor's conversation and session: `session` forgets them when the tab closes (shared PCs). */
export const WidgetStorage = z.enum(["local", "session"]);

/** An http(s) link a visitor can open. */
const WebUrl = z
  .string()
  .trim()
  .max(2048)
  .regex(/^https?:\/\/\S+$/, "an http:// or https:// URL")
  .refine(isWebUrl, "an http:// or https:// URL with a host name");

/** The WHATWG URL parser, global in every runtime this package targets (browsers, Node); typed here since the package uses neither lib. */
const WhatwgUrl = (globalThis as unknown as { URL: new (input: string) => { protocol: string; hostname: string } }).URL;

function isWebUrl(value: string): boolean {
  try {
    const url = new WhatwgUrl(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}
/** Text shown on one line (labels, hints, notices): runs of spaces and line breaks become one space. */
const OneLine = () =>
  z
    .string()
    .overwrite((v) => v.replace(/\s+/g, " "))
    .trim();

/**
 * Theme fields added in 1.0.41, written once for the theme input and both responses.
 * Absent or null = the preset's default.
 */
const ThemeExtras = {
  /** Stacking order of the button and the panel. */
  zIndex: z.number().int().min(0).max(2147483647).nullable().optional(),
  /** Distance in px of the button and the panel from the side and the bottom of the window. */
  offsetX: z.number().int().min(0).max(400).nullable().optional(),
  offsetY: z.number().int().min(0).max(400).nullable().optional(),
  /** A line under the title in the header. */
  subtitle: OneLine().max(80).nullable().optional(),
  /** A paragraph under the greeting. */
  intro: z.string().trim().max(300).nullable().optional(),
  /** Headings over the suggested questions and the links, instead of the built-in texts. */
  suggestionsTitle: OneLine().max(60).nullable().optional(),
  linksTitle: OneLine().max(60).nullable().optional(),
  /** Privacy notice linked in the footer (`notice` is an announcement, not this). */
  privacyUrl: WebUrl.nullable().optional(),
  /** Answer feedback as icons or as text buttons. */
  feedbackStyle: z.enum(["icons", "text"]).optional(),
  /** Author and time over each message. */
  messageMeta: z.enum(["none", "name-time"]).optional(),
  /** Headings on the start screen. */
  sections: z.boolean().optional(),
  /** Floating button shape; absent = the preset's (round in every built-in preset). */
  launcherShape: z.enum(["circle", "square"]).optional(),
};

/**
 * The saved theme as the API returns it: the admin Widget and the public config (WidgetTheme in index.ts,
 * which adds defaults for widgets saved by older versions). Validation on input: ThemeInput.
 */
export const WidgetThemeFields = {
  accentColor: z.string(),
  mode: z.enum(["light", "dark", "auto"]),
  position: z.enum(["bottom-right", "bottom-left"]),
  radius: z.number().int(),
  /** Absent on widgets saved before 1.0.41 (= default). */
  preset: WidgetPreset.optional(),
  /** Built-in icon of the button and header. Absent before 1.0.22 (= chat). */
  icon: WidgetIcon.optional(),
  /** The site's own icon or logo (https), used instead of the built-in icon. */
  iconUrl: z.string().nullable().optional(),
  /** Text shown next to the icon on the floating button. */
  launcherLabel: z.string().nullable().optional(),
  /** Short message shown next to the button after `teaserDelay` seconds. Absent before 1.0.24. */
  teaser: z.string().nullable().optional(),
  teaserDelay: z.number().int().optional(),
  /** Announcement at the top of the start screen. Absent before 1.0.27. */
  notice: z.string().nullable().optional(),
  noticeUrl: z.string().nullable().optional(),
  /** Links on the start screen. Absent before 1.0.27. */
  links: z
    .array(z.object({ label: z.string(), url: z.string(), description: z.string().nullable(), icon: LinkIcon.nullable().optional() }))
    .optional(),
  ...ThemeExtras,
};

export const Widget = z.object({
  id: Id,
  assistantId: Id,
  name: z.string(),
  allowedOrigins: z.array(z.string()),
  theme: z.object(WidgetThemeFields),
  defaultLocale: z.string().nullable(),
  features: z.object({
    feedback: z.boolean(),
    sources: z.boolean(),
    history: z.boolean(),
    /** Microphone button (the browser's speech recognition; some browsers send audio to their vendor's service). */
    voice: z.boolean(),
    /**
     * Visitors can attach images (screenshots; needs a model that can see images) and files
     * (PDF, Word, text; read as text, so any language model works).
     */
    attachments: z.boolean(),
    /** Home, Messages and Help tabs at the bottom of the panel, with the knowledge browsable as articles. */
    helpCenter: z.boolean(),
    /** Absent = local. */
    storage: WidgetStorage.optional(),
  }),
  /** Daily cap of model tokens for this widget; null = tenant default. */
  dailyTokenBudget: z.number().int().positive().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Widget = z.infer<typeof Widget>;

export const QuickLink = z.object({
  label: OneLine().min(1).max(60),
  url: WebUrl,
  description: OneLine().max(140).nullable().default(null),
  /** Absent or null = the generic link icon. */
  icon: LinkIcon.nullable().optional(),
});
export type QuickLink = z.infer<typeof QuickLink>;

const ThemeInput = z.object({
  /** Design preset; the settings below (accent colour, radius…) apply on top of it. */
  preset: WidgetPreset.default("default"),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#2563eb"),
  mode: z.enum(["light", "dark", "auto"]).default("auto"),
  position: z.enum(["bottom-right", "bottom-left"]).default("bottom-right"),
  radius: z.number().int().min(0).max(24).default(16),
  /** Built-in icon of the floating button and the chat header. */
  icon: WidgetIcon.default("chat"),
  /** Your own square icon or logo (https URL) instead of the built-in icon. */
  iconUrl: z
    .string()
    .max(2048)
    .regex(/^https:\/\/\S+$/, "an https:// image URL")
    .nullable()
    .default(null),
  /** Short text next to the icon on the floating button (e.g. "Ask us"); null = icon only. */
  launcherLabel: OneLine().max(40).nullable().default(null),
  /** A short message next to the button after a few seconds (e.g. "Questions about your order? Ask me."), once per visit; null = none. */
  teaser: OneLine().max(140).nullable().default(null),
  /** Seconds before the teaser appears. */
  teaserDelay: z.number().int().min(0).max(120).default(8),
  /** An announcement at the top of the start screen (service status, holiday hours…); null = none. */
  notice: OneLine().max(200).nullable().default(null),
  /** Where the notice leads, if it has a page of its own. */
  noticeUrl: WebUrl.nullable().default(null),
  /** Links on the start screen (help center, status page, contact form…), up to 6. */
  links: z.array(QuickLink).max(6).default([]),
  ...ThemeExtras,
});
const FeaturesInput = z.object({
  feedback: z.boolean().default(true),
  sources: z.boolean().default(true),
  history: z.boolean().default(true),
  voice: z.boolean().default(false),
  attachments: z.boolean().default(false),
  helpCenter: z.boolean().default(false),
  /** Absent = local. */
  storage: WidgetStorage.optional(),
});

const WidgetFields = {
  assistantId: Id,
  name: z.string().min(1).max(100),
  allowedOrigins: z.array(Origin).max(50),
  theme: ThemeInput,
  defaultLocale: z.string().max(35).nullable(),
  features: FeaturesInput,
  dailyTokenBudget: z.number().int().positive().nullable(),
};

export const WidgetInput = z.object({
  assistantId: WidgetFields.assistantId,
  name: WidgetFields.name,
  allowedOrigins: WidgetFields.allowedOrigins.default([]),
  theme: ThemeInput.default({ preset: "default", accentColor: "#2563eb", mode: "auto", position: "bottom-right", radius: 16, icon: "chat", iconUrl: null, launcherLabel: null, teaser: null, teaserDelay: 8, notice: null, noticeUrl: null, links: [] }),
  defaultLocale: WidgetFields.defaultLocale.default(null),
  features: FeaturesInput.default({ feedback: true, sources: true, history: true, voice: false, attachments: false, helpCenter: false }),
  dailyTokenBudget: WidgetFields.dailyTokenBudget.default(null),
});
export type WidgetInput = z.infer<typeof WidgetInput>;
/** PATCH body. `theme` and `features` are replaced as a whole (missing keys take their defaults). */
export const WidgetPatch = z.object(WidgetFields).partial();

/** Returned once on widget creation / secret rotation. Store it in the HOST backend only. */
export const WidgetSecret = z.object({ widgetId: Id, identitySecret: z.string() });

/**
 * `url`: one page. `sitemap`: every page of a sitemap.xml (or an llms.txt index).
 * `website`: start from a page and follow links on the same site, under the same folder.
 * `manual`: documents uploaded or pushed through the API.
 * `answers`: verified answers, written by the team (see VerifiedAnswer); assistants follow them over other sources.
 * `api`: a JSON REST API read on a schedule; each item becomes a document (see ApiSourceConfig).
 */
export const SourceType = z.enum(["url", "sitemap", "website", "manual", "answers", "api"]);
export const IngestStatus = z.enum(["idle", "queued", "running", "succeeded", "failed"]);

/** Dotted path into a JSON value: `title`, `author.name`, `tags.0`. Empty = the value itself. */
const JsonPath = z.string().trim().max(200).regex(/^[^\s{}]*$/, "a dotted path such as data.items");
const RequestHeaders = z
  .record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string().max(4096))
  .refine((h) => Object.keys(h).length <= 20, "at most 20 headers");

/** How an `api` source asks for the next page. */
export const ApiPagination = z
  .object({
    /**
     * `none`: one request. `page`: page number in `param` (default `page`, from 1).
     * `offset`: item offset in `param` (default `offset`, from 0). `cursor`: the value at `cursorPath`
     * in the response goes in `param` (default `cursor`). `nextUrl`: the response gives the next page's URL at `nextPath`.
     */
    type: z.enum(["none", "page", "offset", "cursor", "nextUrl"]).default("none"),
    param: z.string().trim().min(1).max(64).optional(),
    /** Query parameter for the page size, sent with `size`. */
    sizeParam: z.string().trim().min(1).max(64).optional(),
    size: z.number().int().min(1).max(1000).optional(),
    cursorPath: JsonPath.optional(),
    nextPath: JsonPath.optional(),
  })
  .refine((p) => p.type !== "cursor" || !!p.cursorPath, { message: "cursor pagination needs cursorPath", path: ["cursorPath"] })
  .refine((p) => p.type !== "nextUrl" || !!p.nextPath, { message: "nextUrl pagination needs nextPath", path: ["nextPath"] });
export type ApiPagination = z.infer<typeof ApiPagination>;

/** Which item fields make the document. Values are dotted paths into each item. */
export const ApiFieldMap = z.object({
  /** Stable key of the item. Without it, a hash of title and date is used. */
  id: JsonPath.min(1).optional(),
  title: JsonPath.min(1),
  url: JsonPath.min(1).optional(),
  /** One field, or several joined in order (empty ones are skipped). */
  body: z.union([JsonPath.min(1), z.array(JsonPath.min(1)).min(1).max(20)]),
  published: JsonPath.min(1).optional(),
  modified: JsonPath.min(1).optional(),
});
export type ApiFieldMap = z.infer<typeof ApiFieldMap>;

const ApiSourceFields = {
  method: z.literal("GET").default("GET"),
  /** Where the items are in the response: "" = the response is the array; else a dotted path (`data.items`). */
  itemsPath: JsonPath.default(""),
  fields: ApiFieldMap,
  /** How body fields are written: plain text, Markdown, or HTML (converted to text). */
  bodyFormat: z.enum(["text", "markdown", "html"]).default("text"),
  /** Document text with `{{dotted.path}}` placeholders (no logic). Empty = title, then the body fields. */
  template: z.string().max(20_000).optional(),
  /** Document URL when items have none, e.g. `https://example.com/news/{{id}}`. */
  urlTemplate: z.string().max(2048).optional(),
  pagination: ApiPagination.default({ type: "none" }),
};

/**
 * Settings of an `api` source. `headers` (e.g. `{ "Authorization": "Bearer ..." }`) are write-only:
 * stored encrypted and never returned; reads show `headerNames`.
 */
export const ApiSourceConfig = z.object({
  ...ApiSourceFields,
  headers: RequestHeaders.optional(),
});
export type ApiSourceConfig = z.infer<typeof ApiSourceConfig>;

/** An `api` source's settings as the API returns them (header values left out). */
export const ApiSourceSettings = z.object({
  method: z.literal("GET"),
  itemsPath: z.string(),
  fields: ApiFieldMap,
  bodyFormat: z.enum(["text", "markdown", "html"]),
  template: z.string().optional(),
  urlTemplate: z.string().optional(),
  pagination: ApiPagination,
  headerNames: z.array(z.string()),
});
export type ApiSourceSettings = z.infer<typeof ApiSourceSettings>;

export const KnowledgeSource = z.object({
  id: Id,
  name: z.string(),
  type: SourceType,
  url: z.string().nullable(),
  access: z.array(AccessTag),
  status: IngestStatus,
  lastError: z.string().nullable(),
  documentCount: z.number().int(),
  /** Pages fetched at most per crawl (sitemap, llms.txt and website sources). */
  maxPages: z.number().int(),
  /** Re-crawl automatically every N hours; null = only on demand. */
  syncIntervalHours: z.number().int().nullable(),
  /** `api` sources: how the API is read; null for other types. */
  config: ApiSourceSettings.nullable().optional(),
  lastIngestedAt: Timestamp.nullable(),
  createdAt: Timestamp,
});
export type KnowledgeSource = z.infer<typeof KnowledgeSource>;

export const KnowledgeSourceInput = z
  .object({
    name: z.string().min(1).max(200),
    type: SourceType,
    url: HttpUrl.nullable().default(null),
    /** Who may see answers from this source: `public`, `users`, or a custom group. */
    access: z.array(AccessTag).min(1).max(20).default(["public"]),
    /** sitemap, llms.txt and website: maximum pages to fetch. api: maximum items to read. */
    maxPages: z.number().int().min(1).max(5000).default(200),
    /** Crawled sources: re-crawl every N hours (null = only on demand). */
    syncIntervalHours: z.number().int().min(1).max(720).nullable().default(null),
    /** api sources only (required there): how to read the API at `url`. */
    config: ApiSourceConfig.optional(),
  })
  .refine((v) => v.type === "manual" || v.type === "answers" || v.url !== null, {
    message: "url is required for url, sitemap, website and api sources",
    path: ["url"],
  })
  .refine((v) => v.type !== "api" || v.config !== undefined, {
    message: "config is required for api sources",
    path: ["config"],
  });
export type KnowledgeSourceInput = z.infer<typeof KnowledgeSourceInput>;

/** PATCH body for a source. Changing access re-tags every stored passage immediately. */
export const KnowledgeSourcePatch = z
  .object({
    name: z.string().min(1).max(200),
    url: HttpUrl,
    access: z.array(AccessTag).min(1).max(20),
    maxPages: z.number().int().min(1).max(5000),
    syncIntervalHours: z.number().int().min(1).max(720).nullable(),
    /** api sources: replaces the settings. Without `headers`, the stored headers are kept; `{}` removes them. */
    config: ApiSourceConfig,
  })
  .partial();
export type KnowledgeSourcePatch = z.infer<typeof KnowledgeSourcePatch>;

/**
 * Read an API with these settings without saving anything (to check the mapping). Without
 * `config.headers`, the headers stored for `sourceId` are used.
 */
export const ApiSourceTestInput = z.object({
  url: HttpUrl,
  config: ApiSourceConfig,
  sourceId: Id.optional(),
});
export type ApiSourceTestInput = z.infer<typeof ApiSourceTestInput>;

export const ApiSourceTestResult = z.object({
  /** Items in the first page of the response. */
  itemCount: z.number().int(),
  /** The first documents, as they would be stored (content cut for preview). */
  documents: z.array(
    z.object({
      externalId: z.string(),
      title: z.string(),
      url: z.string().nullable(),
      published: z.string().nullable(),
      modified: z.string().nullable(),
      content: z.string(),
    }),
  ),
});
export type ApiSourceTestResult = z.infer<typeof ApiSourceTestResult>;

/** Result of uploading files to a source (one entry per file). */
export const FileUploadResult = z.object({
  results: z.array(
    z.object({
      name: z.string(),
      documentId: z.string().nullable(),
      title: z.string().nullable(),
      changed: z.boolean(),
      error: z.string().nullable(),
    }),
  ),
});

const IsoDate = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/, "an ISO 8601 date, e.g. 2026-11-20 or 2026-11-20T09:30:00+01:00");

export const DocumentInput = z.object({
  title: z.string().min(1).max(500),
  content: z.string().min(1).max(2_000_000),
  url: HttpUrl.nullable().default(null),
  /** Stable key for upserts (defaults to url, then title). */
  externalId: z.string().max(512).optional(),
  /** When the content was published / last changed (ISO 8601 date or date-time). The assistant uses them to tell current information from old. */
  publishedAt: IsoDate.nullable().optional(),
  modifiedAt: IsoDate.nullable().optional(),
});
export type DocumentInput = z.infer<typeof DocumentInput>;

/**
 * A verified answer: a question (first line; further lines are other ways people ask it) and the answer
 * the team checked. Search marks it as verified, and assistants follow it over other sources.
 */
export const VerifiedAnswer = z.object({
  id: Id,
  sourceId: Id,
  question: z.string(),
  answer: z.string(),
  /** The indexed document search reads. */
  documentId: Id.nullable(),
  updatedBy: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type VerifiedAnswer = z.infer<typeof VerifiedAnswer>;

export const VerifiedAnswerInput = z.object({
  /** Omit to add a new answer; set to replace an existing one. */
  id: Id.optional(),
  question: z.string().trim().min(1).max(2000),
  answer: z.string().trim().min(1).max(20_000),
});
export type VerifiedAnswerInput = z.infer<typeof VerifiedAnswerInput>;

/** Bulk import (e.g. from a spreadsheet). A row whose first question line matches an existing answer replaces it. */
export const VerifiedAnswerImport = z.object({
  items: z.array(VerifiedAnswerInput.omit({ id: true })).min(1).max(1000),
});
export type VerifiedAnswerImport = z.infer<typeof VerifiedAnswerImport>;

export const VerifiedAnswerImportResult = z.object({
  created: z.number().int(),
  updated: z.number().int(),
  unchanged: z.number().int(),
});
export type VerifiedAnswerImportResult = z.infer<typeof VerifiedAnswerImportResult>;

export const KnowledgeDocument = z.object({
  id: Id,
  sourceId: Id,
  /** Your own id for the document (DocumentInput.externalId; defaults to its url or title; `file:<name>` for uploads). */
  externalId: z.string(),
  title: z.string(),
  url: z.string().nullable(),
  chunkCount: z.number().int(),
  updatedAt: Timestamp,
});
export type KnowledgeDocument = z.infer<typeof KnowledgeDocument>;

export const ModelAliasInfo = z.object({
  alias: z.string(),
  deployments: z.array(
    z.object({
      id: z.string(),
      provider: z.string(),
      model: z.string(),
      available: z.boolean(),
      vision: z.boolean().optional(),
      /** Connected in the console (a model connection id); otherwise from the server's configuration. */
      connected: z.boolean().optional(),
    }),
  ),
});
export type ModelAliasInfo = z.infer<typeof ModelAliasInfo>;

// ---------------------------------------------------------------------------
// Model connections: AI models a tenant's admins connect in the console
// ---------------------------------------------------------------------------

export const ModelProvider = z.enum(["anthropic", "openai-compatible"]);
export type ModelProvider = z.infer<typeof ModelProvider>;
export const ModelAliasName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "lowercase letters, digits, - and _, starting with a letter (max 32)");

export const ModelConnection = z.object({
  id: Id,
  name: z.string(),
  /** `anthropic` (Claude) or `openai-compatible` (OpenAI, Ollama, vLLM, LM Studio, gateways…). */
  provider: ModelProvider,
  /** API base URL; null = the provider's default (Anthropic only). */
  baseUrl: z.string().nullable(),
  model: z.string(),
  /** An API key is stored (write-only, encrypted at rest). */
  hasApiKey: z.boolean(),
  /** Last four characters of the stored key, to tell keys apart. */
  apiKeyHint: z.string().nullable(),
  /** Aliases this model serves, before the server's own models for them. */
  aliases: z.array(z.string()),
  vision: z.boolean(),
  contextTokens: z.number().int().nullable(),
  enabled: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ModelConnection = z.infer<typeof ModelConnection>;

const ModelConnectionFields = {
  name: z.string().min(1).max(100),
  provider: ModelProvider,
  baseUrl: HttpUrl.nullable(),
  model: z.string().min(1).max(200),
  /** Write-only. On update: omit to keep the stored key, null to remove it. */
  apiKey: z.string().min(1).max(4096).nullable(),
  aliases: z.array(ModelAliasName).min(1).max(10),
  vision: z.boolean(),
  /** Context window in tokens, for small (local) models: long files are cut to fit. */
  contextTokens: z.number().int().min(1024).max(10_000_000).nullable(),
  enabled: z.boolean(),
};
export const ModelConnectionInput = z.object({
  name: ModelConnectionFields.name,
  provider: ModelConnectionFields.provider,
  baseUrl: ModelConnectionFields.baseUrl.default(null),
  model: ModelConnectionFields.model,
  apiKey: ModelConnectionFields.apiKey.default(null),
  aliases: ModelConnectionFields.aliases.default(["standard"]),
  vision: ModelConnectionFields.vision.default(false),
  contextTokens: ModelConnectionFields.contextTokens.default(null),
  enabled: ModelConnectionFields.enabled.default(true),
});
export type ModelConnectionInput = z.infer<typeof ModelConnectionInput>;
export const ModelConnectionPatch = z.object(ModelConnectionFields).partial();
export type ModelConnectionPatch = z.infer<typeof ModelConnectionPatch>;

/** Connection details to try before saving; `connectionId` reuses a saved connection's key when `apiKey` is left out. */
export const ModelConnectionProbe = z.object({
  provider: ModelProvider,
  baseUrl: HttpUrl.nullable().default(null),
  model: z.string().min(1).max(200).optional(),
  apiKey: z.string().min(1).max(4096).nullable().optional(),
  connectionId: Id.optional(),
});
export type ModelConnectionProbe = z.infer<typeof ModelConnectionProbe>;
export const ModelConnectionTestResult = z.object({
  ok: z.boolean(),
  /** The start of the model's reply to a one-line test prompt. */
  reply: z.string(),
  error: z.string().nullable(),
  durationMs: z.number().int(),
});
export const ModelList = z.object({ models: z.array(z.string()) });

export const AdminConversation = z.object({
  id: Id,
  assistantId: Id,
  widgetId: Id,
  subjectId: z.string(),
  subjectKind: z.enum(["anonymous", "user"]),
  title: z.string().nullable(),
  messageCount: z.number().int(),
  handoffRequestedAt: Timestamp.nullable().optional(),
  handoffReason: z.string().nullable().optional(),
  handoffResolvedAt: Timestamp.nullable().optional(),
  mode: z.enum(["assistant", "human"]).optional(),
  /** The person handling the conversation in `human` mode. */
  assignee: z.object({ id: Id.nullable(), name: z.string() }).nullable().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type AdminConversation = z.infer<typeof AdminConversation>;

/** Inbox filter: `waiting` = handoff requested, nobody has joined; `active` = a person is handling it; `resolved`. */
export const HandoffState = z.enum(["waiting", "active", "resolved", "any"]);
export const AssignRequest = z.object({
  /** Name shown to the visitor; defaults to the person's name (or the API key's name). */
  displayName: z.string().trim().min(1).max(80).optional(),
  /** Take over from another person. */
  force: z.boolean().default(false),
});
/** A reply the AI drafted for a person on the team to edit and send (nothing is sent or stored). */
export const AgentDraft = z.object({
  draft: z.string(),
  /** The documents the draft was written from. */
  sources: z.array(z.object({ title: z.string(), url: z.string().nullable() })),
});
export type AgentDraft = z.infer<typeof AgentDraft>;

export const AgentReplyRequest = z.object({
  content: z.string().trim().min(1).max(8000),
  displayName: z.string().trim().min(1).max(80).optional(),
});
export const ReleaseRequest = z.object({
  /** Mark the handoff as resolved (default) or put it back in the waiting queue. */
  resolve: z.boolean().default(true),
});

export const UsageSummary = z.object({
  from: Timestamp,
  to: Timestamp,
  runs: z.number().int(),
  failedRuns: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  feedbackUp: z.number().int(),
  feedbackDown: z.number().int(),
  p50FirstTokenMs: z.number().nullable(),
  p95FirstTokenMs: z.number().nullable(),
});
export type UsageSummary = z.infer<typeof UsageSummary>;

// ---------------------------------------------------------------------------
// Actions: HTTP endpoints the assistant can call as tools
// ---------------------------------------------------------------------------

export const ActionMethod = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export const Action = z.object({
  id: Id,
  /** Tool name the model sees, e.g. `get_order_status`. */
  name: ToolName,
  /** Human-readable label shown in the widget while it runs. */
  title: z.string(),
  /** When to use it, for the model. Be specific. */
  description: z.string(),
  /** JSON Schema (type object) of the arguments. */
  parameters: z.record(z.string(), z.unknown()),
  method: ActionMethod,
  /** `{name}` placeholders are filled from arguments (URL-encoded); other arguments go to the query (GET/DELETE) or JSON body. */
  url: z.string(),
  /** Header names configured (values are write-only and stored encrypted). */
  headerNames: z.array(z.string()),
  /** Ask the visitor to approve each call (use for anything that changes data). */
  confirm: z.boolean(),
  /** Only offer this action to signed-in users, and forward their identity in `EA-User-*` headers. */
  requireUser: z.boolean(),
  timeoutMs: z.number().int(),
  enabled: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Action = z.infer<typeof Action>;

const ActionFields = {
  name: ToolName,
  title: z.string().min(1).max(100),
  description: z.string().min(1).max(2000),
  parameters: ToolParameters,
  method: ActionMethod,
  url: HttpUrl,
  /** Extra request headers, e.g. `{ "Authorization": "Bearer ..." }`. Replaces all headers when present. */
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string().max(4096)).refine((h) => Object.keys(h).length <= 20, "at most 20 headers"),
  confirm: z.boolean(),
  requireUser: z.boolean(),
  timeoutMs: z.number().int().min(1000).max(30_000),
  enabled: z.boolean(),
};
export const ActionInput = z.object({
  name: ActionFields.name,
  title: ActionFields.title,
  description: ActionFields.description,
  parameters: ActionFields.parameters.default({ type: "object", properties: {} }),
  method: ActionFields.method.default("POST"),
  url: ActionFields.url,
  headers: ActionFields.headers.default({}),
  confirm: ActionFields.confirm.default(false),
  requireUser: ActionFields.requireUser.default(false),
  timeoutMs: ActionFields.timeoutMs.default(10_000),
  enabled: ActionFields.enabled.default(true),
});
export type ActionInput = z.infer<typeof ActionInput>;
export const ActionPatch = z.object(ActionFields).partial();

export const ActionTestRequest = z.object({ arguments: z.record(z.string(), z.unknown()).default({}) });
export const ActionTestResult = z.object({
  status: z.number().int(),
  isError: z.boolean(),
  output: z.string(),
  durationMs: z.number().int(),
});

// ---------------------------------------------------------------------------
// MCP servers: remote Model Context Protocol servers whose tools assistants can use
// ---------------------------------------------------------------------------

/** A tool advertised by a remote MCP server (cached at the last refresh). */
export const McpRemoteTool = z.object({
  name: z.string(),
  title: z.string().nullable(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  readOnly: z.boolean(),
});
export type McpRemoteTool = z.infer<typeof McpRemoteTool>;

export const McpServer = z.object({
  id: Id,
  /** Short slug; the model sees tools as `<name>__<tool>`. */
  name: z.string(),
  title: z.string(),
  /** Streamable HTTP endpoint. */
  url: z.string(),
  /** Header names configured (values are write-only and stored encrypted). */
  headerNames: z.array(z.string()),
  /** Ask the visitor before each call, except tools the server marks read-only. */
  confirm: z.boolean(),
  /** Only offer these tools to signed-in users. */
  requireUser: z.boolean(),
  /** Tool names to expose; null = all. */
  allowedTools: z.array(z.string()).nullable(),
  enabled: z.boolean(),
  tools: z.array(McpRemoteTool),
  protocolVersion: z.string().nullable(),
  serverName: z.string().nullable(),
  lastError: z.string().nullable(),
  refreshedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type McpServer = z.infer<typeof McpServer>;

const McpServerFields = {
  name: z.string().regex(/^[a-z][a-z0-9_]{0,23}$/, "lowercase letters, digits and _, starting with a letter (max 24)"),
  title: z.string().min(1).max(100),
  url: HttpUrl,
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string().max(4096)).refine((h) => Object.keys(h).length <= 20, "at most 20 headers"),
  confirm: z.boolean(),
  requireUser: z.boolean(),
  allowedTools: z.array(z.string().min(1).max(128)).max(200).nullable(),
  enabled: z.boolean(),
};
export const McpServerInput = z.object({
  name: McpServerFields.name,
  title: McpServerFields.title,
  url: McpServerFields.url,
  headers: McpServerFields.headers.default({}),
  confirm: McpServerFields.confirm.default(true),
  requireUser: McpServerFields.requireUser.default(false),
  allowedTools: McpServerFields.allowedTools.default(null),
  enabled: McpServerFields.enabled.default(true),
});
export type McpServerInput = z.infer<typeof McpServerInput>;
export const McpServerPatch = z.object(McpServerFields).partial();

// ---------------------------------------------------------------------------
// Webhooks (Standard Webhooks signatures: webhook-id / webhook-timestamp / webhook-signature)
// ---------------------------------------------------------------------------

export const WebhookEventType = z.enum([
  "conversation.created",
  "message.completed",
  "feedback.submitted",
  "handoff.requested",
  "source.synced",
  /** Every audit log entry, for streaming to a SIEM. */
  "audit.recorded",
  /** The visitor wrote while a person handles the conversation (bridge to your helpdesk). */
  "message.received",
  /** A guardrail refused a question or replaced an answer. */
  "guardrail.triggered",
  /** The weekly insights digest (topics, resolution, suggested docs) is ready. */
  "insights.digest",
]);
export type WebhookEventType = z.infer<typeof WebhookEventType>;

export const Webhook = z.object({
  id: Id,
  url: z.string(),
  description: z.string(),
  events: z.array(WebhookEventType),
  enabled: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Webhook = z.infer<typeof Webhook>;

const WebhookFields = {
  url: HttpUrl,
  description: z.string().max(300),
  events: z.array(WebhookEventType).min(1),
  enabled: z.boolean(),
};
export const WebhookInput = z.object({
  url: WebhookFields.url,
  description: WebhookFields.description.default(""),
  events: WebhookFields.events,
  enabled: WebhookFields.enabled.default(true),
});
export type WebhookInput = z.infer<typeof WebhookInput>;
export const WebhookPatch = z.object(WebhookFields).partial();
/** Returned once on creation / rotation: verify deliveries with it. */
export const CreatedWebhook = z.object({ webhook: Webhook, secret: z.string() });

export const WebhookDelivery = z.object({
  id: Id,
  event: z.string(),
  status: z.enum(["queued", "running", "succeeded", "failed"]),
  attempts: z.number().int(),
  lastError: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

/** `admin`: full admin API. `mcp`: the MCP endpoint only (read knowledge, ask). */
export const ApiKeyScope = z.enum(["admin", "mcp"]);
export const ApiKey = z.object({
  id: Id,
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(ApiKeyScope),
  /** Knowledge access tags granted to `mcp` keys. */
  access: z.array(AccessTag),
  createdAt: Timestamp,
  lastUsedAt: Timestamp.nullable(),
});
export type ApiKey = z.infer<typeof ApiKey>;
export const ApiKeyInput = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(ApiKeyScope).min(1).default(["admin"]),
  access: z.array(AccessTag).min(1).max(50).default(["public"]),
});
export const CreatedApiKey = z.object({ apiKey: ApiKey, key: z.string() });

// ---------------------------------------------------------------------------
// Tenant settings and insights
// ---------------------------------------------------------------------------

export const TenantSettings = z.object({
  /** Conversations untouched for this many days are deleted permanently. null = keep forever. */
  retentionDays: z.number().int().min(1).max(3650).nullable(),
  /** Daily model-token budget shared by widgets without their own budget. null = server default. */
  dailyTokenBudget: z.number().int().positive().nullable(),
  /** Analyse the last 7 days every week and send the `insights.digest` webhook. */
  weeklyDigest: z.boolean(),
});
export type TenantSettings = z.infer<typeof TenantSettings>;
export const TenantSettingsPatch = TenantSettings.partial();

const CountedQuestion = z.object({ question: z.string(), count: z.number().int(), lastAskedAt: Timestamp });

export const Insights = z.object({
  from: Timestamp,
  to: Timestamp,
  conversations: z.number().int(),
  questions: z.number().int(),
  /** Questions where retrieval found no relevant knowledge. */
  unanswered: z.number().int(),
  handoffs: z.number().int(),
  feedbackUp: z.number().int(),
  feedbackDown: z.number().int(),
  /** Share of rated answers that were rated up (0..1), null without ratings. */
  satisfaction: z.number().nullable(),
  topQuestions: z.array(CountedQuestion),
  /** Questions without matching knowledge: write or fix these docs first. */
  knowledgeGaps: z.array(CountedQuestion),
  /** Answers rated down, most recent first. */
  downvoted: z.array(z.object({ conversationId: Id, messageId: Id, question: z.string(), answer: z.string(), comment: z.string().nullable(), createdAt: Timestamp })),
  tools: z.array(z.object({ name: z.string(), calls: z.number().int(), errors: z.number().int() })),
  /** Questions refused or answers replaced by guardrails, by rule. */
  guardrails: z.array(z.object({ kind: GuardrailKind, count: z.number().int() })),
  /**
   * Conversations the assistant resolved on its own: it answered, nobody asked for a person,
   * no answer was rated down and the last answer found knowledge. Absent before 1.0.12.
   */
  resolution: z
    .object({
      /** Conversations with at least one completed answer. */
      engaged: z.number().int(),
      resolved: z.number().int(),
      /** resolved / engaged (0..1), null without conversations. */
      rate: z.number().nullable(),
      handedOff: z.number().int(),
      downvoted: z.number().int(),
      /** The last answer found no knowledge. */
      noKnowledge: z.number().int(),
    })
    .optional(),
  /** Searches through POST /v1/search (no AI answer). Absent before 1.0.12. */
  searches: z
    .object({
      count: z.number().int(),
      withoutResults: z.number().int(),
      /** Search queries that found nothing, most frequent first. */
      gaps: z.array(CountedQuestion),
    })
    .optional(),
});
export type Insights = z.infer<typeof Insights>;

/** Outcome counts for one period of the overview. */
export const OverviewPeriod = z.object({
  from: Timestamp,
  to: Timestamp,
  conversations: z.number().int(),
  /** Conversations with at least one completed answer. */
  engaged: z.number().int(),
  /** Engaged conversations the assistant resolved on its own (same rule as Insights). */
  resolved: z.number().int(),
  questions: z.number().int(),
  /** Questions where retrieval found no relevant knowledge. */
  unanswered: z.number().int(),
  handoffs: z.number().int(),
  feedbackUp: z.number().int(),
  feedbackDown: z.number().int(),
});
export type OverviewPeriod = z.infer<typeof OverviewPeriod>;

/** How the assistants are doing for the business: this period against the one before, and what needs a person. */
export const Overview = z.object({
  current: OverviewPeriod,
  /** The period of the same length just before `current`. */
  previous: OverviewPeriod,
  /** One entry per calendar day of `current` (in the requested time zone), oldest first. */
  daily: z.array(z.object({ date: z.string(), conversations: z.number().int(), resolved: z.number().int(), handoffs: z.number().int() })),
  /** Things a person should look at. Counts are for `current` unless they describe a state. */
  attention: z.object({
    /** Visitors waiting for a person now (handed off, nobody took over yet). */
    waitingHandoffs: z.number().int(),
    /** Distinct questions without matching knowledge. */
    knowledgeGaps: z.number().int(),
    /** Answers rated not helpful. */
    downvoted: z.number().int(),
    /** Answers that failed with an error. */
    failedAnswers: z.number().int(),
    /** Knowledge sources whose last sync failed. */
    failedSources: z.array(z.object({ id: Id, name: z.string(), error: z.string().nullable() })),
    /** Enabled MCP servers whose last connection failed. */
    failedMcpServers: z.array(z.object({ id: Id, name: z.string(), error: z.string().nullable() })),
  }),
});
export type Overview = z.infer<typeof Overview>;

/** A group of similar visitor questions, with how well the assistant handled them. */
export const QuestionTopic = z.object({
  name: z.string(),
  /** Questions asked (repeats included). */
  questions: z.number().int(),
  conversations: z.number().int(),
  /** Questions that found no knowledge. */
  unanswered: z.number().int(),
  /** Answers rated not helpful. */
  downvoted: z.number().int(),
  /** Questions after which the visitor asked for a person. */
  handoffs: z.number().int(),
  /** Share of questions with any of the problems above (0..1). */
  problemRate: z.number(),
  /** The most frequent questions of the topic. */
  examples: z.array(z.string()),
  /** Existing documents closest to the topic. */
  relatedDocuments: z.array(z.object({ title: z.string(), url: z.string().nullable() })),
  /** For topics with problems, when a language model is available: the article to write or fix. */
  suggestion: z
    .object({
      action: z.enum(["write", "update"]),
      title: z.string(),
      outline: z.array(z.string()),
    })
    .nullable(),
});
export type QuestionTopic = z.infer<typeof QuestionTopic>;

export const TopicReport = z.object({
  id: Id,
  /** Only this assistant's conversations; null = all. */
  assistantId: Id.nullable(),
  days: z.number().int(),
  from: Timestamp,
  to: Timestamp,
  status: z.enum(["queued", "running", "completed", "failed"]),
  trigger: z.enum(["manual", "schedule"]),
  /** `model`: grouped by a language model; `keywords`: by shared words (no model available). */
  method: z.enum(["model", "keywords"]).nullable(),
  /** Distinct questions analysed (the most frequent, up to 300, are grouped by the model). */
  questionCount: z.number().int(),
  /** Most problems first. */
  topics: z.array(QuestionTopic),
  summary: z
    .object({
      conversations: z.number().int(),
      questions: z.number().int(),
      resolutionRate: z.number().nullable(),
      satisfaction: z.number().nullable(),
      handoffs: z.number().int(),
    })
    .nullable(),
  error: z.string().nullable(),
  createdAt: Timestamp,
  completedAt: Timestamp.nullable(),
});
export type TopicReport = z.infer<typeof TopicReport>;
export const TopicReportRequest = z.object({
  days: z.number().int().min(1).max(90).default(30),
  assistantId: Id.optional(),
});

/** One entry of the tenant's audit log: a change made through the admin API (or a sensitive read such as an export). */
export const AuditEvent = z.object({
  id: Id,
  at: Timestamp,
  /** Who made the change. `api_key` today; console users come later. */
  actor: z.object({ type: z.enum(["api_key", "user", "system"]), id: z.string().nullable(), name: z.string().nullable() }),
  /** Dotted action name, e.g. `widgets.update`, `keys.create`, `sources.sync`. */
  action: z.string(),
  method: z.string(),
  /** Route template, e.g. `/v1/admin/widgets/{id}`. */
  route: z.string(),
  target: z.object({ type: z.string(), id: z.string().nullable() }),
  status: z.number().int(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  requestId: z.string().nullable(),
  traceId: z.string().nullable(),
  /** Request body with secret values redacted and long text shortened; null for file uploads and empty bodies. */
  changes: z.unknown().nullable(),
});
export type AuditEvent = z.infer<typeof AuditEvent>;
export const AuditEventList = z.object({ items: z.array(AuditEvent), nextCursor: z.string().nullable() });
export type AuditEventList = z.infer<typeof AuditEventList>;

// ---------------------------------------------------------------------------
// Console users, roles and single sign-on
// ---------------------------------------------------------------------------

/**
 * Roles, from most to least privileged:
 * - `owner`: everything, including managing other owners.
 * - `admin`: everything except managing owners.
 * - `editor`: maintain knowledge; read configuration, conversations and analytics.
 * - `analyst`: read configuration, conversations (and export them) and analytics.
 * - `agent`: read conversations and take over handed-off chats.
 */
export const Role = z.enum(["owner", "admin", "editor", "analyst", "agent"]);
export type Role = z.infer<typeof Role>;

export const Permission = z.enum([
  "config:read",
  "config:write",
  "knowledge:write",
  "conversations:read",
  "conversations:export",
  "conversations:reply",
  "conversations:delete",
  "analytics:read",
  "security:manage",
]);
export type Permission = z.infer<typeof Permission>;

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: Permission.options,
  admin: Permission.options,
  editor: ["config:read", "knowledge:write", "conversations:read", "analytics:read"],
  analyst: ["config:read", "conversations:read", "conversations:export", "analytics:read"],
  agent: ["config:read", "conversations:read", "conversations:reply"],
};

const Email = z.string().trim().toLowerCase().pipe(z.email().max(320));

export const ConsoleUser = z.object({
  id: Id,
  email: z.string(),
  name: z.string().nullable(),
  role: Role,
  disabled: z.boolean(),
  /** Has signed in at least once (otherwise the invitation is pending). */
  lastLoginAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ConsoleUser = z.infer<typeof ConsoleUser>;
export const ConsoleUserInput = z.object({
  email: Email,
  name: z.string().trim().min(1).max(200).nullable().default(null),
  role: Role,
});
export const ConsoleUserPatch = z.object({
  name: z.string().trim().min(1).max(200).nullable(),
  role: Role,
  disabled: z.boolean(),
}).partial();

/** Who is calling the admin API. */
export const Me = z.object({
  type: z.enum(["api_key", "user"]),
  id: Id,
  name: z.string().nullable(),
  email: z.string().nullable(),
  role: Role,
  permissions: z.array(Permission),
  tenantId: Id,
});
export type Me = z.infer<typeof Me>;

/** OpenID Connect single sign-on for the console (one identity provider per tenant). */
export const SsoConfig = z.object({
  enabled: z.boolean(),
  /** Issuer URL, e.g. `https://login.microsoftonline.com/<tenant>/v2.0`, `https://accounts.google.com`, `https://<org>.okta.com`. */
  issuer: z.string(),
  clientId: z.string(),
  /** A client secret is stored (it is never returned). */
  hasClientSecret: z.boolean(),
  /** Only these e-mail domains may sign in; empty = any domain (invited users only, unless auto-provisioning). */
  allowedDomains: z.array(z.string()),
  /** Create users on first sign-in with this role; null = invited users only. */
  autoProvisionRole: Role.nullable(),
  /** Register this redirect URI with the identity provider. */
  redirectUri: z.string(),
  updatedAt: Timestamp.nullable(),
});
export type SsoConfig = z.infer<typeof SsoConfig>;
export const SsoConfigInput = z.object({
  enabled: z.boolean().default(true),
  issuer: HttpUrl,
  clientId: z.string().min(1).max(500),
  /** Omit to keep the stored secret. */
  clientSecret: z.string().min(1).max(2000).optional(),
  allowedDomains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "a domain like example.com")).max(50).default([]),
  autoProvisionRole: Role.exclude(["owner"]).nullable().default(null),
});

export const ConsoleLogin = z.object({ token: z.string(), expiresAt: Timestamp, user: ConsoleUser });

// ---------------------------------------------------------------------------
// Evaluations: test suites of questions with expectations, run against an
// assistant to measure answer quality and catch regressions.
// ---------------------------------------------------------------------------

/** What the assistant should do with a question. */
export const EvalOutcome = z.enum(["answer", "refuse", "handoff"]);
export type EvalOutcome = z.infer<typeof EvalOutcome>;

const Phrase = z.string().trim().min(1).max(300);
const EvalCaseFields = {
  question: z.string().trim().min(1).max(4000),
  /** Reference answer. When set, a model judges the answer against it (correctness and completeness, 1-5). */
  expectedAnswer: z.string().trim().min(1).max(8000).nullable(),
  /** Phrases the answer must contain (case-insensitive). */
  mustInclude: z.array(Phrase).max(20),
  /** Phrases the answer must not contain. */
  mustNotInclude: z.array(Phrase).max(20),
  /** Each entry must match a cited source: its URL, document id, or part of its title. */
  expectedSources: z.array(z.string().trim().min(1).max(2048)).max(10),
  /** Expected behaviour; null = not checked. */
  expectedOutcome: EvalOutcome.nullable(),
  /** Access groups the simulated visitor has (besides `public`), for restricted knowledge. */
  access: z.array(AccessTag).max(20),
  tags: z.array(z.string().trim().min(1).max(40)).max(10),
  /** Earlier turns of the conversation, oldest first, to test follow-up questions (multi-turn cases). */
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(8000) })).max(20),
};
export const EvalCaseInput = z.object({
  question: EvalCaseFields.question,
  expectedAnswer: EvalCaseFields.expectedAnswer.default(null),
  mustInclude: EvalCaseFields.mustInclude.default([]),
  mustNotInclude: EvalCaseFields.mustNotInclude.default([]),
  expectedSources: EvalCaseFields.expectedSources.default([]),
  expectedOutcome: EvalCaseFields.expectedOutcome.default(null),
  access: EvalCaseFields.access.default([]),
  tags: EvalCaseFields.tags.default([]),
  history: EvalCaseFields.history.default([]),
});
export type EvalCaseInput = z.infer<typeof EvalCaseInput>;
export const EvalCasePatch = z.object(EvalCaseFields).partial();
/** Add one case or many (import). */
export const EvalCasesInput = z.object({ cases: z.array(EvalCaseInput).min(1).max(500) });
export const EvalCase = z.object({ id: Id, ...EvalCaseFields, createdAt: Timestamp, updatedAt: Timestamp });
export type EvalCase = z.infer<typeof EvalCase>;
export const EvalCaseList = z.object({ items: z.array(EvalCase) });

export const EvalRunStatus = z.enum(["queued", "running", "completed", "failed", "cancelled"]);
export const EvalRun = z.object({
  id: Id,
  suiteId: Id,
  assistantId: Id,
  /** Assistant configuration version the run used. */
  assistantVersion: z.number().int(),
  /** True when the run was asked for that version explicitly (otherwise it used the current configuration). */
  pinnedVersion: z.boolean(),
  status: EvalRunStatus,
  total: z.number().int(),
  completed: z.number().int(),
  passed: z.number().int(),
  /** Mean case score, 0..1 (null until a case finishes). */
  score: z.number().nullable(),
  /** Whether reference answers were scored by a model judge. */
  judge: z.boolean(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  error: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: Timestamp,
  startedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
});
export type EvalRun = z.infer<typeof EvalRun>;
export const EvalRunList = z.object({ items: z.array(EvalRun) });
export const EvalRunInput = z.object({
  /** Run the suite against another assistant (e.g. a copy with new instructions) to compare. Default: the suite's assistant. */
  assistantId: Id.optional(),
  /** Run against a saved version of the assistant from its history instead of the current configuration. */
  version: z.number().int().positive().optional(),
  /** Score reference answers with a model judge (uses model tokens). */
  judge: z.boolean().default(true),
});

export const EvalCheck = z.object({
  name: z.enum(["must_include", "must_not_include", "sources", "outcome", "judge"]),
  passed: z.boolean(),
  /** 0..1 */
  score: z.number(),
  detail: z.string().nullable(),
});
export const EvalResult = z.object({
  caseId: Id,
  question: z.string(),
  answer: z.string(),
  citations: z.array(z.object({ index: z.number().int(), title: z.string(), url: z.string().nullable(), documentId: z.string() })),
  outcome: EvalOutcome,
  guardrail: GuardrailKind.nullable(),
  passed: z.boolean(),
  score: z.number(),
  checks: z.array(EvalCheck),
  latencyMs: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  error: z.string().nullable(),
  /** The same case in the previous completed run of this suite, for regressions. */
  previous: z.object({ passed: z.boolean(), score: z.number() }).nullable(),
});
export type EvalResult = z.infer<typeof EvalResult>;
export const EvalRunDetail = EvalRun.extend({ previousRunId: Id.nullable(), results: z.array(EvalResult) });
export type EvalRunDetail = z.infer<typeof EvalRunDetail>;

export const EvalSuite = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  assistantId: Id,
  caseCount: z.number().int(),
  lastRun: EvalRun.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type EvalSuite = z.infer<typeof EvalSuite>;
export const EvalSuiteList = z.object({ items: z.array(EvalSuite) });
export const EvalSuiteInput = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1000).default(""),
  assistantId: Id,
});
export const EvalSuitePatch = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1000),
  assistantId: Id,
}).partial();

// ---------------------------------------------------------------------------
// Platform API (`/v1/platform/*`): operators of a multi-tenant installation
// create, suspend and delete tenants. Authenticated with PLATFORM_ADMIN_TOKEN.
// ---------------------------------------------------------------------------

export const TenantStatus = z.enum(["active", "suspended"]);
export const Tenant = z.object({
  id: Id,
  name: z.string(),
  /** Your own identifier for this tenant (customer or billing account id). Unique. */
  externalId: z.string().nullable(),
  status: TenantStatus,
  /** Free-form labels for your own systems (plan, region…). */
  metadata: z.record(z.string(), z.string()),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  suspendedAt: Timestamp.nullable(),
  /** Usage over the last 30 days. */
  usage: z.object({ conversations: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int() }),
});
export type Tenant = z.infer<typeof Tenant>;
export const TenantList = z.object({ items: z.array(Tenant), nextCursor: z.string().nullable() });
const Metadata = z.record(z.string().regex(/^[\w.-]{1,64}$/, "letters, digits, _ . -"), z.string().max(500)).refine((m) => Object.keys(m).length <= 30, "at most 30 keys");
export const TenantInput = z.object({
  name: z.string().trim().min(1).max(200),
  externalId: z.string().trim().min(1).max(200).nullable().default(null),
  metadata: Metadata.default({}),
  /** Name of the first admin API key, returned once in the response. */
  adminKeyName: z.string().trim().min(1).max(100).default("bootstrap"),
});
export const TenantPatch = z.object({
  name: z.string().trim().min(1).max(200),
  externalId: z.string().trim().min(1).max(200).nullable(),
  metadata: Metadata,
  /** Suspended tenants' widgets, admin API, console and MCP endpoint stop working; their data is kept. */
  status: TenantStatus,
}).partial();
export const CreatedTenant = z.object({ tenant: Tenant, adminKey: z.string() });
export const PlatformKeyInput = z.object({ name: z.string().trim().min(1).max(100).default("break-glass") });

/** What happened while one answer was produced, for debugging in the console. */
export const RunTrace = z.object({
  runId: Id,
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]),
  questionMessageId: Id,
  answerMessageId: Id.nullable(),
  modelAlias: z.string(),
  deploymentId: z.string().nullable(),
  assistantVersion: z.number().int(),
  createdAt: Timestamp,
  durationMs: z.number().int().nullable(),
  firstTokenMs: z.number().int().nullable(),
  /** Where the run's time went, in ms (null on runs before 1.0.41). */
  timings: z
    .object({
      queueMs: z.number().nullable(),
      rewriteMs: z.number().nullable(),
      retrievalMs: z.number().nullable(),
      rerankMs: z.number().nullable(),
      firstTokenMs: z.number().nullable(),
      totalMs: z.number().nullable(),
      /** Deployments that failed before their first token; the next one took over. */
      failovers: z.array(z.object({ deployment: z.string(), error: z.string() })),
      /** Why the extractive mode answered, if it did. */
      extractive: z.enum(["budget", "model", "none"]),
    })
    .nullable(),
  usage: z.object({ inputTokens: z.number().int(), outputTokens: z.number().int() }),
  retrievalQuery: z.string().nullable(),
  /** Passages given to the model (after extra searches, the final set). */
  sources: z.array(z.object({ index: z.number().int(), documentId: z.string(), title: z.string(), url: z.string().nullable(), snippet: z.string() })),
  tools: z.array(z.object({
    callId: z.string(),
    name: z.string(),
    title: z.string().nullable(),
    /** Asked the visitor first (confirmation) or ran in the page (client). */
    kind: z.enum(["server", "confirmation", "client"]),
    startedMs: z.number().int(),
    durationMs: z.number().int().nullable(),
    isError: z.boolean().nullable(),
  })),
  handoff: z.boolean(),
  guardrail: z.object({ kind: GuardrailKind, detail: z.string().nullable() }).nullable(),
  error: z.object({ code: z.string(), message: z.string().nullable() }).nullable(),
  /** Every event except text deltas, with its time from the start of the run. */
  timeline: z.array(z.object({ seq: z.number().int(), type: z.string(), atMs: z.number().int() })),
  deltaCount: z.number().int(),
});
export type RunTrace = z.infer<typeof RunTrace>;
export const RunTraceList = z.object({ items: z.array(RunTrace) });

// ---------------------------------------------------------------------------
// Playbooks
// ---------------------------------------------------------------------------

/**
 * A procedure written in plain language (refunds, onboarding, troubleshooting a device).
 * The model sees each playbook's name and description, and reads the steps only when a
 * request matches, so many playbooks cost little context.
 */
export const Playbook = z.object({
  id: Id,
  /** Identifier the model uses to open it, e.g. `refund_request`. */
  name: z.string(),
  title: z.string(),
  /** When to use it, for the model. Be specific. */
  description: z.string(),
  /** The steps, conditions and wording to follow. Markdown. May refer to tools by name. */
  instructions: z.string(),
  enabled: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Playbook = z.infer<typeof Playbook>;
const PlaybookFields = {
  name: z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/, "lowercase letters, digits, _ and -, starting with a letter"),
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(10).max(1000),
  instructions: z.string().trim().min(1).max(20000),
  enabled: z.boolean(),
};
export const PlaybookInput = z.object({ ...PlaybookFields, enabled: PlaybookFields.enabled.default(true) });
export type PlaybookInput = z.infer<typeof PlaybookInput>;
export const PlaybookPatch = z.object(PlaybookFields).partial();

// ---------------------------------------------------------------------------
// Assistant templates: starting points for common uses (customer support, an
// online store, developer docs, an internal helpdesk…). Every field can be
// changed after creating the assistant.

export const TemplateLocale = z.enum(["en", "it", "zh"]);
export const TemplateQuery = z.object({
  /** Language of the visitor-facing texts (greeting, suggestions, hint); English when absent. */
  locale: TemplateLocale.optional(),
});
export const AssistantTemplate = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  /** Who typically uses it, e.g. "SaaS products, apps, subscription services". */
  fitsFor: z.string(),
  /** Fields for POST /v1/admin/assistants (add name, sourceIds and the rest). */
  assistant: z.object({
    instructions: z.string(),
    greeting: z.string(),
    suggestions: z.array(z.string()),
    placeholder: z.string().nullable(),
    disclaimer: z.string().nullable(),
    handoff: HandoffConfig,
    style: AnswerStyle,
    blockedTopics: z.array(z.string()),
  }),
  /** Suggested widget texts. */
  /** Suggested widget settings: the hint message, the help center tabs, attachments (images and files). */
  widget: z.object({ teaser: z.string().nullable(), helpCenter: z.boolean(), attachments: z.boolean() }),
});
export type AssistantTemplate = z.infer<typeof AssistantTemplate>;
