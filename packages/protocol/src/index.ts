/**
 * m-ai-a wire protocol, version 1.
 *
 * This module is the single source of truth for everything that crosses the
 * network between a host page, the widget and the server. The server validates
 * against these schemas, the widget imports the inferred types (type-only, so
 * zod never ships to browsers), and the OpenAPI document is generated from them.
 *
 * Compatibility rule for /v1: fields may be ADDED, never removed or retyped.
 * Clients must ignore unknown fields and unknown event types.
 */
import { z } from "zod";
import { ToolName, ToolParameters } from "./tools.js";
import { PauseMode, WidgetAccess, WidgetIcon, WidgetStorage, WidgetThemeFields } from "./admin.js";
import { Text } from "./text.js";

export const PROTOCOL_VERSION = "1";

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Server-generated identifiers are prefixed ULIDs, e.g. `conv_01J...`. */
export const Id = z.string().min(1).max(64);
export const Timestamp = z.string().describe("RFC 3339 timestamp");

export const ErrorBody = z.object({
  error: z.object({
    code: z.string().describe("Stable machine-readable code, e.g. `rate_limited`"),
    message: z.string(),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBody>;

export const ErrorCode = {
  BadRequest: "bad_request",
  Unauthorized: "unauthorized",
  Forbidden: "forbidden",
  NotFound: "not_found",
  Conflict: "conflict",
  RateLimited: "rate_limited",
  /** The server is at capacity (answers in progress); not the visitor's fault. Retry after Retry-After. */
  Busy: "busy",
  BudgetExceeded: "budget_exceeded",
  OriginNotAllowed: "origin_not_allowed",
  /** The widget is for signed-in users only: start the session with a user token. */
  SignInRequired: "sign_in_required",
  ModelUnavailable: "model_unavailable",
  Internal: "internal_error",
  /** Uploads (1.0.42): the file is empty. */
  FileEmpty: "file_empty",
  /** Uploads: the file could not be read (damaged, password-protected, or no text in it). */
  FileUnreadable: "file_unreadable",
  /** Uploads: a type that is not allowed, or content that does not match the name. */
  FileType: "file_type",
  /** Uploads: larger than allowed (413; `details.limit` in bytes). */
  FileTooLarge: "file_too_large",
  /** Uploads: the organization's storage for attachments is full (507, Retry-After). */
  StorageFull: "storage_full",
  /** Uploads: attachments are off for this widget, or no model can read this kind of file. */
  FilesUnavailable: "files_unavailable",
  /** Console sign-in with an API key: the key is wrong or revoked (401). */
  InvalidKey: "invalid_key",
  /** An imported file is not text (NUL or other control characters): 400. */
  FileBinary: "file_binary",
  /**
   * 428 (1.0.43): the widget asks visitors to acknowledge its privacy notice first. `details` (PrivacyAckNotice)
   * has the text and the links; send POST /v1/conversations/{id}/privacy-ack with its `version`, then ask again.
   */
  PrivacyAckRequired: "privacy_ack_required",
  /**
   * 403 (1.0.45): the widget is paused by its administrators. New conversations, questions, searches and help-center
   * reads are refused; a conversation a person on the team handles goes on (messages, replies, its events).
   */
  WidgetPaused: "widget_paused",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * `code` of a run.failed event. Stable, so clients can show their own text; `message` is the
 * server's text in the answer's language. Other codes may be added.
 */
export const RunFailureCode = {
  ModelError: "model_error",
  Timeout: "timeout",
  Internal: "internal_error",
  ExecutorLost: "executor_lost",
} as const;
export type RunFailureCode = (typeof RunFailureCode)[keyof typeof RunFailureCode];

/**
 * `reason` of a run.cancelled event (1.0.45); absent when the visitor stopped the answer or a person on the team took the
 * conversation over. Other reasons may be added.
 */
export const RunCancelReason = {
  /** The widget was paused after the question was taken: no model answers it (again). Show it as for `widget_paused`. */
  WidgetPaused: "widget_paused",
} as const;
export type RunCancelReason = (typeof RunCancelReason)[keyof typeof RunCancelReason];

// ---------------------------------------------------------------------------
// Widget bootstrap
// ---------------------------------------------------------------------------

export const ThemeMode = z.enum(["light", "dark", "auto"]);
export const Position = z.enum(["bottom-right", "bottom-left"]);

/** The saved theme (fields shared with the admin Widget: admin.ts WidgetThemeFields), with defaults for older widgets. */
export const WidgetTheme = z.object({
  ...WidgetThemeFields,
  /** A built-in icon; the organization's logo (`brand` in the settings) arrives as `iconUrl`. */
  icon: WidgetIcon.optional(),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#2563eb"),
  mode: ThemeMode.default("auto"),
  position: Position.default("bottom-right"),
  radius: z.number().int().min(0).max(24).default(16),
});
export type WidgetTheme = z.infer<typeof WidgetTheme>;

/**
 * The visitor texts in one more language (1.0.43): the assistant's and the widget's together, only the fields that
 * have a version. A field left out shows the main text (the single fields of the config), except `suggestions`: a
 * language without its own list shows none. `links` replaces the main links as a whole.
 */
export const PublicTextVersion = z
  .object({
    name: z.string(),
    greeting: z.string(),
    placeholder: z.string(),
    disclaimer: z.string(),
    suggestions: z.array(z.string()).max(6),
    /** For each of `suggestions`, in order: as `assistant.suggestionsQuotesReady` (1.0.43). */
    suggestionsQuotesReady: z.array(z.boolean()).max(6),
    /** The handoff button's label. */
    handoffLabel: z.string(),
    subtitle: z.string(),
    intro: z.string(),
    notice: z.string(),
    noticeUrl: z.string(),
    links: WidgetThemeFields.links.unwrap(),
    suggestionsTitle: z.string(),
    linksTitle: z.string(),
    launcherLabel: z.string(),
    teaser: z.string(),
    privacyUrl: z.string(),
    signInMessage: z.string(),
    signInUrl: z.string(),
  })
  .partial();
export type PublicTextVersion = z.infer<typeof PublicTextVersion>;

/** What a client shows for a language it offers (1.0.43). */
export const PublicLanguage = z.object({
  /** The language's own name ("Italiano", "English"), for a language menu. */
  name: z.string(),
  /**
   * Said on the start screen while `answerMode` is `"quotes"` (1.0.43): answers are passages of the sources, not a
   * written summary. Absent on older servers.
   */
  quotesNotice: z.string().optional(),
  /**
   * Whether someone from the team can be reached, in this language (1.0.47), for the start screen and the handoff
   * button: when closed, when they are back; when closing soon, until when. Only with operator hours and handoff on.
   */
  availability: z.string().optional(),
  /**
   * The texts of a request for a person, in this language (1.0.47), with handoff on: the confirmation card (`question`,
   * `line` on what "yes" leads to, the buttons `yes` and `no`), `cancel` for a waiting request and `busy` when the wait
   * ended at the limit. Outside operator hours the card also shows `availability`.
   */
  handoff: z.object({ question: z.string(), line: z.string(), yes: z.string(), no: z.string(), cancel: z.string(), busy: z.string() }).optional(),
});
export type PublicLanguage = z.infer<typeof PublicLanguage>;

/** Public, cacheable configuration a widget needs before the first message. */
export const PublicWidgetConfig = z.object({
  widgetId: Id,
  assistant: z.object({
    name: z.string(),
    greeting: z.string(),
    /**
     * The suggested questions shown now (1.0.43): typed ones always while a language model answers, the others only
     * when the sources answer them; only those ready for quotes while `answerMode` is `"quotes"`.
     */
    suggestions: z.array(z.string()).max(6),
    /**
     * For each of `suggestions`, in order (1.0.43): whether answers that only quote the sources would quote something
     * for it, also with the keyword search alone. A client that learns from an answer given as quotes shows only the
     * flagged ones. Absent on older servers.
     */
    suggestionsQuotesReady: z.array(z.boolean()).max(6).optional(),
    placeholder: z.string().nullable(),
    disclaimer: z.string().nullable(),
    /** The assistant's form of address (1.0.47), only when not `default`: the client uses its texts in that form, where it has them. */
    address: z.enum(["formal", "informal"]).optional(),
  }),
  theme: WidgetTheme,
  /**
   * `true` when `theme` carries a button setting of 1.0.47 that changes something (`launcherStyle`, `launcherSize`,
   * `teaserMode`, `teaserOnHover`, `iconUrlAnimated`; one at the value that changes nothing is left out of `theme`):
   * the loader fetches the file that draws them. Absent otherwise and on older servers.
   */
  launcherLook: z.literal(true).optional(),
  /** The widget's language as saved (its language alone: `pt-BR` saved before 1.0.43 reads `pt`); null = auto. */
  defaultLocale: z.string().nullable(),
  /**
   * The language of the main texts (`assistant`, `theme` and the sign-in fields): the widget's language, else the
   * installation's default (1.0.43). Absent on older servers. A client's last fallback language.
   */
  mainLocale: z.string().optional(),
  /**
   * The visitor texts in each other language the widget can offer, by language code (1.0.43); only languages the
   * widget has an interface for. Absent on older servers; `{}` without versions. A text-only client reads
   * `texts[<its language>]`, field by field, and otherwise the main texts.
   */
  texts: z.record(z.string(), PublicTextVersion).optional(),
  /** `mainLocale` and each key of `texts`, with what a client shows for it (1.0.43). Absent on older servers. */
  languages: z.record(z.string(), PublicLanguage).optional(),
  /**
   * The only languages the widget answers in, in order, the first being the main one (1.0.47); absent = the
   * visitor's language. A client offers only these, and the server answers only in them.
   */
  answerLanguages: z.array(z.string()).optional(),
  /**
   * `"quotes"` while no language model answers for this widget (1.0.43): every model of the assistant's alias is
   * failing or cannot be called, none is set up, or the widget's daily token budget is used up. Answers are then
   * passages of the sources; a client says so (`languages[L].quotesNotice`). Absent otherwise and on older servers.
   * Read when the config is: up to a minute late, and per server process.
   */
  answerMode: z.literal("quotes").optional(),
  features: z.object({
    feedback: z.boolean(),
    sources: z.boolean(),
    history: z.boolean(),
    /** Voice input. Absent on servers older than 1.0.10. */
    voice: z.boolean().optional(),
    /** Visitors can attach images (enabled on the widget and the assistant's model can see images). Absent before 1.0.12. */
    attachments: z.boolean().optional(),
    /** Visitors can attach files (PDF, Word, text), read as text by the model. Absent before 1.0.29. */
    files: z.boolean().optional(),
    /** Home, Messages and Help tabs; the Help tab browses the knowledge as articles. Absent before 1.0.29. */
    helpCenter: z.boolean().optional(),
    /** Where the conversation and the session are kept: absent or `local` = localStorage, `session` = sessionStorage. Absent before 1.0.41. */
    storage: WidgetStorage.optional(),
  }),
  /**
   * `signed-in`: only users the site signs in may use the assistant (anonymous sessions get 403
   * `sign_in_required`); the widget shows a sign-in message until the page calls identify(). Absent before 1.0.42 = everyone.
   */
  access: WidgetAccess.optional(),
  /** The site's sign-in page, linked from that message. */
  signInUrl: z.string().nullable().optional(),
  /** Text of that message; null = the widget's own. */
  signInMessage: z.string().nullable().optional(),
  /** The assistant remembers signed-in users across conversations (they can review and erase it). */
  memory: z.boolean().optional(),
  /** Human handoff ("talk to a person"). Absent on servers older than 1.0.1. */
  handoff: z
    .object({
      enabled: z.boolean(),
      /** Optional contact page shown with the handoff message. */
      url: z.string().nullable(),
      label: z.string().nullable(),
      /**
       * Whether someone from the team answers now (1.0.47), only when the organization set operator hours: `opensAt`
       * when closed, `closesAt` when open (absent or null: not within 400 days). Read when the config is (up to a
       * minute late): pressing the button always asks the server.
       */
      availability: z.object({ open: z.boolean(), opensAt: Timestamp.nullable().optional(), closesAt: Timestamp.nullable().optional() }).optional(),
      /**
       * Ask before passing the visitor to a person (1.0.47): the button shows the confirmation card (texts in
       * `languages[L].handoff`) and only "yes" calls POST /v1/conversations/{id}/handoff; a typed request and the model
       * send the card as `handoff.proposed`. Absent on older servers: no card, the button asks at once.
       */
      confirm: z.boolean().optional(),
      /** The limit on a wait, in minutes (1.0.47); the server ends the wait (see Conversation.handoffExpiresAt). */
      waitMinutes: z.number().int().optional(),
      /** What the visitor gets after the limit (1.0.47): `contacts`, the contact page (`url`), `phone` and `email`. */
      afterWait: z.enum(["contacts"]).optional(),
      phone: z.string().nullable().optional(),
      email: z.string().nullable().optional(),
    })
    .optional(),
  /**
   * The privacy acknowledgement asked before the first question (1.0.43); absent or null = none. Texts are
   * as saved, per language (`[words]` link `url`, `[words](https://…)` another page); a language without
   * one uses the widget's built-in text. Keep `version` (and when it was given, for `reaskDays`) with the
   * visitor's other stored data: a new version is asked again. `url` is the main notice; a language whose `texts`
   * version has its own `privacyUrl` (1.0.43) links that one, and the version covers it.
   */
  privacyAck: z
    .object({
      version: z.string(),
      url: z.string(),
      texts: z.record(z.string(), z.string()),
      /** Ask again after this many days; null = only when the version changes. */
      reaskDays: z.number().int().nullable(),
    })
    .nullable()
    .optional(),
  /**
   * The widget is paused by its administrators (1.0.45); absent or null = it runs. `hide`: show no button and open
   * nothing by itself; `notice`: the chat shows a fixed notice (with `theme.notice` and `theme.links`) instead of
   * the input box. Either way new questions get 403 `widget_paused`; a conversation a person handles goes on.
   */
  paused: z.object({ mode: PauseMode }).nullable().optional(),
  protocolVersion: z.literal(PROTOCOL_VERSION),
});
export type PublicWidgetConfig = z.infer<typeof PublicWidgetConfig>;

// ---------------------------------------------------------------------------
// Sessions (identity)
// ---------------------------------------------------------------------------

export const CreateSessionRequest = z.object({
  widgetId: Id,
  /**
   * Optional JWT signed by the HOST's backend with the widget's identity secret
   * (HS256). Claims: `sub` (required), `name`, `email`, `groups` (string[]),
   * `exp` (required, at most 1 hour ahead). Anything sent by the browser
   * without this signature is treated as anonymous.
   */
  userToken: z.string().max(4096).optional(),
  /**
   * Random id (at least 128 bits, base64url) the widget generated for an
   * anonymous visitor and keeps per browser. It is a bearer secret: whoever
   * holds it can read that visitor's conversations on this widget.
   */
  anonymousId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{22,64}$/)
    .optional(),
  locale: z.string().max(35).optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;

export const Subject = z.object({
  id: z.string(),
  kind: z.enum(["anonymous", "user"]),
  name: z.string().nullable(),
});
export type Subject = z.infer<typeof Subject>;

export const Session = z.object({
  token: z.string().describe("Bearer token for the /v1 chat endpoints"),
  expiresAt: Timestamp,
  subject: Subject,
});
export type Session = z.infer<typeof Session>;

// ---------------------------------------------------------------------------
// Conversations and messages
// ---------------------------------------------------------------------------

export const Citation = z.object({
  /** 1-based index used in the answer text as `[n]`. */
  index: z.number().int().min(1),
  documentId: Id,
  title: z.string(),
  url: z.string().nullable(),
  snippet: z.string(),
  /** When the source was last updated (or published), ISO 8601, if the page says. Absent before 1.0.24. */
  date: z.string().nullable().optional(),
  /** A verified answer written by the team (1.0.34+). */
  verified: z.boolean().optional(),
});
export type Citation = z.infer<typeof Citation>;

export const MessageRole = z.enum(["user", "assistant"]);
export const MessageStatus = z.enum(["streaming", "complete", "failed", "cancelled"]);
export const Feedback = z.enum(["up", "down"]);

/** Accepted image types (Claude, OpenAI and most vision models accept these). */
export const ATTACHMENT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** Accepted file types: read as text on upload, so any language model can use them. */
export const ATTACHMENT_FILE_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "text/csv",
] as const;

/** An image (a screenshot, a photo of an error...) or a file (PDF, Word, text) attached to a question. */
export const Attachment = z.object({
  id: Id,
  mediaType: z.enum([...ATTACHMENT_IMAGE_TYPES, ...ATTACHMENT_FILE_TYPES]),
  name: z.string().nullable(),
  /** Bytes. */
  size: z.number().int().nonnegative(),
});
export type Attachment = z.infer<typeof Attachment>;
/** Every accepted attachment type. */
export const ATTACHMENT_MEDIA_TYPES = [...ATTACHMENT_IMAGE_TYPES, ...ATTACHMENT_FILE_TYPES] as const;
/** Images: 3.75 MiB raw = 5 MiB base64, the strictest common provider limit (e.g. Claude on Bedrock). */
export const ATTACHMENT_MAX_BYTES = 3 * 1024 * 1024 + 768 * 1024;
/** Files (only their text reaches the model). */
export const ATTACHMENT_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENTS_PER_MESSAGE = 4;

export const Message = z.object({
  id: Id,
  conversationId: Id,
  role: MessageRole,
  /** Markdown subset (paragraphs, emphasis, code, lists, links, headings). */
  content: z.string(),
  citations: z.array(Citation),
  status: MessageStatus,
  feedback: Feedback.nullable(),
  /** Suggested follow-up questions for an assistant answer (may arrive later via `message.suggestions`). */
  suggestions: z.array(z.string()).optional(),
  /** Set when a person on the team wrote this assistant-side message (absent or null = the AI assistant). */
  author: z.object({ type: z.literal("human"), name: z.string() }).nullable().optional(),
  /** Images and files the visitor attached to this question (user messages only). */
  attachments: z.array(Attachment).optional(),
  /**
   * Only on an answer made without a language model (1.0.42): quotes from the sources, or the "nothing
   * found" text when no passage fits the question (then without citations). `quotes_budget` when the
   * daily token budget is used up, `quotes_fallback` when no language model could answer. Absent: a
   * normal answer.
   */
  mode: z.enum(["quotes_budget", "quotes_fallback"]).optional(),
  /**
   * The assistant offered the visitor a person here (1.0.47, the Yes/No card): accept with POST
   * /v1/conversations/{id}/handoff and this message's id as `proposalId`. Not an answer: its text, when any, is what the
   * model wrote with it (none for a message that only asked for a person). Absent otherwise.
   */
  handoffProposed: z.literal(true).optional(),
  /**
   * The run that writes (or wrote) this assistant answer (1.0.42; absent on replies by a person and on
   * older answers). While `status` is `streaming`, follow it with GET /v1/runs/{runId}/events.
   */
  runId: Id.optional(),
  createdAt: Timestamp,
});
export type Message = z.infer<typeof Message>;

export const Conversation = z.object({
  id: Id,
  title: z.string().nullable(),
  /** Set once a human handoff was requested in this conversation. */
  handoffRequestedAt: Timestamp.nullable().optional(),
  /**
   * How the latest request for a person ended, while the assistant answers: `resolved` (the team closed it),
   * `released` (handed back to the assistant; the team may still pick it up), `expired` (nobody joined within the
   * limit, 1.0.47: show the busy text and the contacts) or `cancelled` (by the visitor, 1.0.47). null: no request,
   * still waiting, or a person is answering. Absent before 1.0.42. Clients should treat an unknown value as ended.
   */
  handoffEnded: z.enum(["resolved", "released", "expired", "cancelled"]).nullable().optional(),
  /**
   * Since when the visitor has waited for a person (1.0.47): `handoffAskedAt` while they wait; null when not waiting.
   * For the minutes waited, the same in every tab.
   */
  handoffWaitingSince: Timestamp.nullable().optional(),
  /**
   * When the server ends the wait if nobody joins (1.0.47; then `handoffEnded: "expired"` and a `conversation.updated`
   * event). null: not waiting, or a wait without a limit (recorded outside operator hours, or asked before the upgrade).
   */
  handoffExpiresAt: Timestamp.nullable().optional(),
  /**
   * When the latest wait for a person started (1.0.47, the server's clock): the request, or asking again after a
   * hand-back (`handoffRequestedAt` then keeps the hand-back time). `handoffExpiresAt` counts from it. Kept after the
   * wait ends; null when nobody asked for a person.
   */
  handoffAskedAt: Timestamp.nullable().optional(),
  /**
   * When the latest request ended as `handoffEnded` says (1.0.47, the server's clock): when it was closed, ended at the
   * limit or cancelled, or handed back. null while `handoffEnded` is null.
   */
  handoffEndedAt: Timestamp.nullable().optional(),
  /**
   * `assistant`: questions go to POST /runs. `human`: a person on the team is handling the
   * conversation; send messages with POST /messages and follow GET /events for replies.
   */
  mode: z.enum(["assistant", "human"]).optional(),
  /** Display name of the person handling the conversation in `human` mode. */
  agentName: z.string().nullable().optional(),
  /**
   * The answer being written now (a queued or running run), or null (1.0.42; only from
   * GET /v1/conversations/{id}). Follow it with GET /v1/runs/{id}/events: from the start, or
   * after the last event seen with `Last-Event-ID`.
   */
  activeRunId: Id.nullable().optional(),
  /** When the visitor acknowledged the widget's privacy notice in this conversation (1.0.43); null = not (yet). */
  privacyAcknowledgedAt: Timestamp.nullable().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Conversation = z.infer<typeof Conversation>;

export const CreateConversationRequest = z.object({
  title: Text().max(200).optional(),
  /**
   * The version of the widget's privacy notice the visitor acknowledged (1.0.46): recorded on the new conversation as
   * POST /v1/conversations/{id}/privacy-ack records it. Needed when the widget asks for it before a conversation starts.
   */
  privacyAckVersion: z.string().min(1).max(64).optional(),
});

export const ConversationList = z.object({
  items: z.array(Conversation),
  nextCursor: z.string().nullable(),
});
export type ConversationList = z.infer<typeof ConversationList>;

export const MessageList = z.object({
  items: z.array(Message),
  nextCursor: z.string().nullable(),
});
export type MessageList = z.infer<typeof MessageList>;

/** Context the host page passes along (current page, product area...). */
export const PageContext = z
  .object({
    url: Text().max(2048).optional(),
    title: Text().max(300).optional(),
    locale: Text().max(35).optional(),
    /** The visitor's IANA time zone (from the browser), so "today" means the visitor's today. */
    timeZone: Text().max(64).optional(),
    /** Free-form string key/values. Never trusted for authorization. */
    attributes: z.record(Text().max(64), Text().max(500)).optional(),
  })
  .refine((v) => Object.keys(v.attributes ?? {}).length <= 20, {
    message: "at most 20 attributes",
  });
export type PageContext = z.infer<typeof PageContext>;

/**
 * A tool implemented by the HOST PAGE (registered with `MAiA.registerTool`).
 * The model may call it; the widget runs the handler in the visitor's browser and
 * posts the result to POST /v1/runs/{id}/tool-results.
 */
export const ClientToolDef = z.object({
  name: ToolName,
  description: z.string().min(1).max(1024),
  parameters: ToolParameters.default({ type: "object", properties: {} }),
});
export type ClientToolDef = z.infer<typeof ClientToolDef>;

export const CreateRunRequest = z.object({
  content: Text().trim().min(1).max(4000),
  context: PageContext.optional(),
  /** Tools the host page offers for this question (ignored unless the assistant allows page tools). */
  clientTools: z.array(ClientToolDef).max(20).optional(),
  /** Images and files uploaded with POST /v1/conversations/{id}/attachments, sent with this question. */
  attachmentIds: z.array(Id).max(ATTACHMENTS_PER_MESSAGE).optional(),
  /** Client-generated key; resubmitting the same key returns the same run. */
  idempotencyKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .optional(),
});
export type CreateRunRequest = z.infer<typeof CreateRunRequest>;

/** Search the assistant's knowledge without generating an answer (e.g. a help-center search box). */
export const SearchRequest = z.object({
  query: Text().trim().min(1).max(500),
  limit: z.number().int().min(1).max(10).default(5),
  /** The version of the widget's privacy notice the visitor acknowledged (1.0.46); needed when the widget asks for it before a search. */
  privacyAckVersion: z.string().min(1).max(64).optional(),
});
export type SearchRequest = z.input<typeof SearchRequest>;

export const SearchResponse = z.object({
  /** Best passages first (`index` is the rank, from 1), only from knowledge this visitor may read. */
  results: z.array(Citation),
});
export type SearchResponse = z.infer<typeof SearchResponse>;

// ---------------------------------------------------------------------------
// Help center (the knowledge as articles a visitor can browse)
// ---------------------------------------------------------------------------

/** One knowledge source the visitor may read, shown as a group of articles. */
export const HelpCollection = z.object({
  id: Id,
  name: z.string(),
  articleCount: z.number().int().nonnegative(),
});
export type HelpCollection = z.infer<typeof HelpCollection>;

export const HelpCollectionList = z.object({ items: z.array(HelpCollection) });
export type HelpCollectionList = z.infer<typeof HelpCollectionList>;

export const HelpArticleSummary = z.object({
  id: Id,
  collectionId: Id,
  title: z.string(),
  /** The original page, when the article came from a website. */
  url: z.string().nullable(),
  /** When the article was last updated (or published), ISO 8601, if it says. */
  date: z.string().nullable(),
  /** The start of the article, or the passage that matched a search. */
  snippet: z.string(),
});
export type HelpArticleSummary = z.infer<typeof HelpArticleSummary>;

export const HelpArticleList = z.object({
  items: z.array(HelpArticleSummary),
  /** Pass as `cursor` for the next page (browsing only; a search returns the best matches at once). */
  nextCursor: z.string().nullable(),
});
export type HelpArticleList = z.infer<typeof HelpArticleList>;

export const HelpArticle = HelpArticleSummary.extend({
  /** The article as markdown (headings, paragraphs, lists). */
  content: z.string(),
});
export type HelpArticle = z.infer<typeof HelpArticle>;

export const RunStatus = z.enum(["queued", "running", "completed", "failed", "cancelled"]);
export type RunStatus = z.infer<typeof RunStatus>;

export const Run = z.object({
  id: Id,
  conversationId: Id,
  status: RunStatus,
  createdAt: Timestamp,
});
export type Run = z.infer<typeof Run>;

export const CreateRunResponse = z.object({
  run: Run,
  userMessage: Message,
});
export type CreateRunResponse = z.infer<typeof CreateRunResponse>;

/** Answer to a `tool.input_required` event. */
export const ToolResultRequest = z.object({
  callId: Id,
  /** For `kind: "confirmation"`: whether the visitor allowed the action. */
  approved: z.boolean().optional(),
  /** For `kind: "client"`: the handler's return value (string or JSON). */
  output: z.unknown().optional(),
  /** For `kind: "client"`: true when the handler failed; `output` then describes the error. */
  isError: z.boolean().optional(),
});
export type ToolResultRequest = z.infer<typeof ToolResultRequest>;

export const HandoffRequest = z.object({
  /** Why the visitor wants a person (optional, free text). */
  reason: Text().max(1000).optional(),
  /**
   * The proposal the visitor accepts (1.0.47): the id of a message with `handoffProposed`. The request then takes the
   * proposal's reason (the visitor's words, or the model's) unless `reason` is sent. Without it: the person button.
   */
  proposalId: Id.optional(),
});
export type HandoffRequest = z.infer<typeof HandoffRequest>;

/** A visitor message while a person handles the conversation (no AI answer is generated). */
export const PostMessageRequest = z.object({
  content: Text().trim().min(1).max(4000),
});
export type PostMessageRequest = z.infer<typeof PostMessageRequest>;

/**
 * Conversation events (Server-Sent Events on GET /v1/conversations/{id}/events):
 * messages written outside a run (by the visitor in another tab, or by a person
 * on the team) and changes to the conversation such as a person joining.
 * Each frame has `id: <event id>`; reconnect with Last-Event-ID to resume.
 */
export const ConversationEvent = z.discriminatedUnion("type", [
  z.object({ id: z.number().int().positive(), conversationId: Id, ts: Timestamp, type: z.literal("message.created"), data: z.object({ message: Message }) }),
  z.object({ id: z.number().int().positive(), conversationId: Id, ts: Timestamp, type: z.literal("conversation.updated"), data: z.object({ conversation: Conversation }) }),
]);
export type ConversationEvent = z.infer<typeof ConversationEvent>;
export type ConversationEventType = ConversationEvent["type"];

/**
 * The parts of a handoff message (1.0.46), for showing them apart: `lang`, the language of the text it ends with, when
 * known; `lead`, a line in the visitor's language before a text in another one (`message` is then the line, a line
 * break and that text).
 */
const HandoffParts = {
  lang: z.string().optional(),
  lead: z.object({ text: z.string(), lang: z.string() }).optional(),
};

/**
 * A request for a person and the operator hours (1.0.47), all absent when the organization set none. `recorded`:
 * whether the request was passed on to the team (false: outside hours, nothing recorded; the message says how to reach
 * the team). `available`: whether someone answers now. `opensAt`: when they are back, while closed (null: not within
 * 400 days).
 */
const HandoffAvailability = {
  available: z.boolean().optional(),
  recorded: z.boolean().optional(),
  opensAt: Timestamp.nullable().optional(),
};

export const HandoffResult = z.object({
  /** Text to show the visitor (configured per assistant). */
  message: z.string(),
  url: z.string().nullable(),
  requestedAt: Timestamp,
  /** When the server ends the wait if nobody joins (1.0.47); null: no limit. As Conversation.handoffExpiresAt. */
  expiresAt: Timestamp.nullable().optional(),
  ...HandoffParts,
  ...HandoffAvailability,
});
export type HandoffResult = z.infer<typeof HandoffResult>;

export const FeedbackRequest = z.object({
  rating: Feedback,
  comment: Text().max(2000).optional(),
});
export type FeedbackRequest = z.infer<typeof FeedbackRequest>;

// ---------------------------------------------------------------------------
// Run events (Server-Sent Events on GET /v1/runs/{id}/events)
//
// Each SSE frame: `id: <seq>`, `event: <type>`, `data: <RunEvent JSON>`.
// Reconnect with the `Last-Event-ID` header to resume after <seq>.
// The stream ends after a terminal event (run.completed/failed/cancelled).
// ---------------------------------------------------------------------------

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof Usage>;

const base = { seq: z.number().int().positive(), runId: Id, ts: Timestamp };

export const RunEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("run.started"), data: z.object({ modelAlias: z.string() }) }),
  z.object({
    ...base,
    type: z.literal("retrieval.completed"),
    data: z.object({ sources: z.array(Citation) }),
  }),
  z.object({
    ...base,
    type: z.literal("message.started"),
    data: z.object({ messageId: Id }),
  }),
  z.object({
    ...base,
    type: z.literal("message.delta"),
    data: z.object({ messageId: Id, text: z.string() }),
  }),
  z.object({
    ...base,
    type: z.literal("message.completed"),
    data: z.object({
      message: Message,
      /**
       * How this answer was written (1.0.43): `quotes` (only passages of the sources, also a request for a person
       * handed over in that mode), `model`, or null when no model was asked (a guardrail refusal, a request for a person
       * handed over at once). A client's start screen follows it; null changes nothing. Absent on older servers.
       */
      answerMode: z.enum(["quotes", "model"]).nullable().optional(),
    }),
  }),
  z.object({
    ...base,
    type: z.literal("run.completed"),
    data: z.object({
      usage: Usage.nullable(),
      /**
       * As on `message.completed` (1.0.43), for a client that did not get that event. Absent on older servers and when
       * a stream ends a run that lost its final event.
       */
      answerMode: z.enum(["quotes", "model"]).nullable().optional(),
    }),
  }),
  z.object({
    ...base,
    type: z.literal("run.failed"),
    data: z.object({ code: z.string(), message: z.string() }),
  }),
  /** Stopped before it finished: not a failure. With `reason` (and `message`, safe to show, in the answer's language) when the server stopped it. */
  z.object({ ...base, type: z.literal("run.cancelled"), data: z.object({ reason: z.string().optional(), message: z.string().optional() }) }),
  /** A tool started running (server-side). `title` is a human-readable label. */
  z.object({
    ...base,
    type: z.literal("tool.started"),
    data: z.object({ callId: Id, name: z.string(), title: z.string() }),
  }),
  /**
   * The run is waiting for the widget: run a page tool (`kind: "client"`) or ask
   * the visitor to approve an action (`kind: "confirmation"`). Answer with
   * POST /v1/runs/{id}/tool-results. Unanswered requests time out.
   */
  z.object({
    ...base,
    type: z.literal("tool.input_required"),
    data: z.object({
      callId: Id,
      name: z.string(),
      title: z.string(),
      kind: z.enum(["client", "confirmation"]),
      input: z.record(z.string(), z.unknown()),
      timeoutMs: z.number().int(),
    }),
  }),
  z.object({
    ...base,
    type: z.literal("tool.completed"),
    data: z.object({ callId: Id, name: z.string(), isError: z.boolean() }),
  }),
  /** Suggested follow-up questions for a completed answer. */
  z.object({
    ...base,
    type: z.literal("message.suggestions"),
    data: z.object({ messageId: Id, suggestions: z.array(z.string()) }),
  }),
  /**
   * The assistant offers the visitor a person instead of handing over (1.0.47, with `handoff.confirm`): show the card
   * on message `messageId` (which then has `handoffProposed`) with these texts, in the visitor's language. Nothing was
   * sent to the team: "yes" is POST /v1/conversations/{id}/handoff with `proposalId: messageId`; "no" sends nothing.
   */
  z.object({
    ...base,
    type: z.literal("handoff.proposed"),
    data: z.object({ messageId: Id, question: z.string(), line: z.string(), yes: z.string(), no: z.string(), lang: z.string().optional() }),
  }),
  /** The assistant handed the conversation to a human. */
  z.object({
    ...base,
    type: z.literal("handoff.requested"),
    data: z.object({ message: z.string(), url: z.string().nullable(), ...HandoffParts, ...HandoffAvailability }),
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
export type RunEventType = RunEvent["type"];

export const TERMINAL_EVENTS: ReadonlySet<RunEventType> = new Set([
  "run.completed",
  "run.failed",
  "run.cancelled",
]);

export function isTerminalEvent(type: string): boolean {
  return TERMINAL_EVENTS.has(type as RunEventType);
}

// ---------------------------------------------------------------------------
// Host -> assistant identity token (documented here so every language can sign it)
// ---------------------------------------------------------------------------

export const UserTokenClaims = z.object({
  sub: z.string().min(1).max(256),
  exp: z.number().int(),
  iat: z.number().int().optional(),
  name: z.string().max(200).optional(),
  email: z.string().max(320).optional(),
  /** Knowledge access groups this user may read, in addition to `public` and `users`. */
  groups: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)).max(50).optional(),
});
export type UserTokenClaims = z.infer<typeof UserTokenClaims>;

/** Access tags every session gets, by kind. Documents are filtered by tag overlap. */
export const ACCESS_PUBLIC = "public";
export const ACCESS_USERS = "users";

export * from "./admin.js";
export * from "./tools.js";
export * from "./text.js";

// ---------------------------------------------------------------------------
// Long-term memory (signed-in users)
// ---------------------------------------------------------------------------

/** Something the assistant remembers about a signed-in user, across conversations. */
export const Memory = z.object({
  id: Id,
  content: z.string(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Memory = z.infer<typeof Memory>;
export const MemoryList = z.object({ items: z.array(Memory) });
export type MemoryList = z.infer<typeof MemoryList>;

// ---------------------------------------------------------------------------
// Privacy acknowledgement (1.0.43)
// ---------------------------------------------------------------------------

/**
 * `details` of a 428 `privacy_ack_required`: what to show before the first question, in the session's
 * language. A text-only client shows `text` and the `links`, then acknowledges with `version`.
 */
export const PrivacyAckNotice = z.object({
  version: z.string(),
  /** The text without link markup. */
  text: z.string(),
  /** The same text with Markdown links. */
  markdown: z.string(),
  /** The pages the text links, in order (the privacy notice first when the text links it). */
  links: z.array(z.object({ label: z.string(), url: z.string() })),
  /** The privacy notice. */
  url: z.string(),
  /** Asked again after this many days; null = only when the notice or the text changes. */
  reaskDays: z.number().int().nullable(),
});
export type PrivacyAckNotice = z.infer<typeof PrivacyAckNotice>;

export const PrivacyAckRequest = z.object({
  /** The `version` the visitor saw (from the public config or the 428). */
  version: z.string().min(1).max(64),
});
export type PrivacyAckRequest = z.infer<typeof PrivacyAckRequest>;

export const PrivacyAckResult = z.object({
  /** false: the widget asks for no acknowledgement (nothing was recorded). */
  required: z.boolean(),
  version: z.string().nullable(),
  acknowledgedAt: Timestamp.nullable(),
});
export type PrivacyAckResult = z.infer<typeof PrivacyAckResult>;
