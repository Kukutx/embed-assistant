/**
 * Admin API (`/v1/admin/*`). Authenticated with a tenant admin API key:
 * `Authorization: Bearer ga_admin_...`. Never called from host pages.
 */
import { z } from "zod";
import { ToolName, ToolParameters } from "./tools.js";
import { because, isStorableText, OneLine, STORABLE_TEXT_HINT, VisibleLine } from "./text.js";

const Id = z.string().min(1).max(64);
const Timestamp = z.string();

export const AccessTag = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

/** Absolute http(s) URL. Other schemes (javascript:, data:, file:) are rejected everywhere. */
export const HttpUrl = z
  .string()
  .max(2048)
  .regex(/^https?:\/\/[^\s]+$/i, "must be an http(s) URL");

export const DEFAULT_HANDOFF_MESSAGE =
  "I've passed your request to a member of staff. We'll get back to you as soon as possible.";

/** Validation message for a time zone (see isTimeZone). */
export const TIME_ZONE_HINT = "must be an IANA time zone such as Europe/Rome, or UTC (not an offset such as +02:00)";

/** See AnswerStyle.quotesMinRelevance. */
const QuotesFloor = z.number().min(0).max(1).nullable();

/**
 * How the assistant addresses the visitor (1.0.47): `default` = the usual form of each language; `formal` = the polite
 * "you" where the language has one (Lei, Sie, vous, usted, 您); `informal` = the familiar one (tu, du, tú, 你).
 * Separate from `tone`.
 */
export const AddressForm = z.enum(["default", "formal", "informal"]);
export type AddressForm = z.infer<typeof AddressForm>;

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
    .refine((tz) => isTimeZone(tz), because(TIME_ZONE_HINT, "time_zone"))
    .nullable()
    .default(null),
  /**
   * Answers that only quote passages (no language model): how well a passage must fit the question to be
   * quoted, 0 to 1 (the share of the question's words found in it that its title or heading also has);
   * below it for every passage, the answer says nothing was found. 0 = quote the best matches whatever
   * they are; null = the server's QUOTES_MIN_RELEVANCE.
   */
  quotesMinRelevance: QuotesFloor.default(null),
  /** Form of address (1.0.47, see AddressForm); absent = `default` (responses leave out `default`). */
  address: AddressForm.optional(),
});
export type AnswerStyle = z.infer<typeof AnswerStyle>;
export const DEFAULT_STYLE: AnswerStyle = { tone: "neutral", length: "medium", timeZone: null, quotesMinRelevance: null };
/**
 * `style` on update (PATCH, preview drafts). `quotesMinRelevance` and `address` omitted, as by clients written before
 * them, are unchanged; null is the server's.
 */
export const AnswerStyleUpdate = AnswerStyle.extend({ quotesMinRelevance: QuotesFloor.optional() });
export type AnswerStyleUpdate = z.infer<typeof AnswerStyleUpdate>;

/**
 * True for a time zone name the runtime knows (IANA, e.g. Europe/Rome, or UTC). UTC offsets such as
 * "+02:00" are refused: the database reads them with the opposite sign, so days would not match.
 */
export function isTimeZone(tz: string): boolean {
  // Also the minus sign U+2212, which the runtime reads as an offset as well.
  if (/^[+\-\u2212]/.test(tz.trim())) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * A time zone name as given, with only its letter case corrected ("europe/rome" → "Europe/Rome"). An alias stays itself
 * (Asia/Kolkata is not rewritten as Asia/Calcutta, nor US/Pacific as America/Los_Angeles). As given when the runtime
 * does not know the name or cannot tell its case.
 */
export function fixTimeZoneCase(tz: string): string {
  const lower = tz.toLowerCase();
  const sameName = (name: string | undefined) => (name?.toLowerCase() === lower ? name : undefined);
  return sameName(temporalZoneName(tz)) ?? sameName(resolvedZoneName(tz)) ?? tz;
}

/** The name Temporal gives a time zone: the one given, in its own case (runtimes with Temporal only). */
function temporalZoneName(tz: string): string | undefined {
  const temporal = (globalThis as { Temporal?: { ZonedDateTime: new (ns: bigint, tz: string) => { timeZoneId: string } } }).Temporal;
  try {
    return temporal ? new temporal.ZonedDateTime(BigInt(0), tz).timeZoneId : undefined;
  } catch {
    return undefined;
  }
}

/** The name Intl gives a time zone; for an alias it may be another zone's name. */
function resolvedZoneName(tz: string): string | undefined {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

const LANGUAGE_CODE = /^[a-z]{2,3}$/;
const LANGUAGE_CODE_HINT = "a language code such as it, en or zh, lowercase and without a region";

/**
 * A language alone, lowercase and without a region, as the server tells languages apart: `it`, `en`, `zh`.
 * Refused with the reason `language_code`.
 */
export const LanguageCode = z
  .string()
  .refine((v) => LANGUAGE_CODE.test(v), because(LANGUAGE_CODE_HINT, "language_code"))
  // The rule as a pattern in the OpenAPI document (a refinement alone has none).
  .meta({ pattern: LANGUAGE_CODE.source });

/** At most this many languages in a text's versions per language. */
export const MAX_TEXT_LANGUAGES = 30;

/**
 * Something per language code (`{ "it": …, "en": … }`): one rule for language keys everywhere. More than
 * MAX_TEXT_LANGUAGES is refused with the reason `languages_max`.
 */
export const ByLanguage = <T extends z.ZodType>(shape: T) =>
  z
    .record(LanguageCode, shape)
    .refine((m) => Object.keys(m).length <= MAX_TEXT_LANGUAGES, because(`at most ${MAX_TEXT_LANGUAGES} languages`, "languages_max"));

/**
 * Versions of a text an admin writes, by language code; a visitor whose language has one reads it (textInLanguage).
 * `text`: the longest a version may be, or its own rule.
 */
export const TextByLanguage = (text: number | z.ZodType<string>) => ByLanguage(typeof text === "number" ? z.string().trim().min(1).max(text) : text);

/** The language of a locale tag (`pt-BR`, `PT_br` and `pt` give `pt`), or null when it has none. */
export function baseLanguage(locale: string | null | undefined): string | null {
  const code = locale?.trim().toLowerCase().split(/[-_]/)[0];
  return code && LANGUAGE_CODE.test(code) ? code : null;
}

/** The entry of `byLanguage` for a locale's language (`pt-BR` and `pt` read `pt`), or null. Own keys only. */
export function inLanguage<T>(byLanguage: Readonly<Record<string, T>> | null | undefined, locale: string | null | undefined): T | null {
  const code = baseLanguage(locale);
  return code && byLanguage && Object.hasOwn(byLanguage, code) ? (byLanguage[code] ?? null) : null;
}

/** The version of `texts` (see TextByLanguage) for a locale's language (`pt-BR` and `pt` read `pt`), or null. Own keys only. */
export function textInLanguage(texts: Readonly<Record<string, string>> | null | undefined, locale: string | null | undefined): string | null {
  return inLanguage(texts, locale)?.trim() || null;
}

/** At most this many languages in a widget's answer languages (AnswerLanguages.list). */
export const MAX_ANSWER_LANGUAGES = 8;

/**
 * The languages a widget answers in (1.0.47). `visitor`: the visitor's language, as before. `list`: only the
 * languages of `list`, in order: a question in another language, or one too short to tell, is answered in one of
 * them, at the latest in the first. `list` is read only in `list` mode (saved only then); its first language must be
 * the widget's main language (refused with `languages_default`), and it is refused empty (`languages_empty`) or with
 * a language twice (`languages_duplicate`). Any language code is accepted. `sourceNote`: under an answer that cites
 * a passage in another language than the answer's, say which language the official text is in.
 */
export const AnswerLanguages = z
  .object({
    mode: z.enum(["visitor", "list"]).default("visitor"),
    list: z.array(LanguageCode).max(MAX_ANSWER_LANGUAGES).default([]),
    sourceNote: z.boolean().default(false),
  })
  .refine((a) => a.mode !== "list" || a.list.length > 0, { ...because("list at least one language, or answer in the visitor's language", "languages_empty"), path: ["list"] })
  .refine((a) => new Set(a.list).size === a.list.length, { ...because("each language once", "languages_duplicate"), path: ["list"] });
export type AnswerLanguages = z.infer<typeof AnswerLanguages>;
export const DEFAULT_ANSWER_LANGUAGES: AnswerLanguages = { mode: "visitor", list: [], sourceNote: false };

/** What the visitor gets when nobody joined within `waitMinutes` (1.0.47): `contacts`, the contact page, phone and e-mail of these settings. */
export const HandoffAfterWait = z.enum(["contacts"]);
export type HandoffAfterWait = z.infer<typeof HandoffAfterWait>;
/** The default limit on a wait for a person, in minutes (1.0.47). */
export const DEFAULT_HANDOFF_WAIT_MINUTES = 3;

export const HandoffConfig = z.object({
  enabled: z.boolean(),
  /** Shown to the visitor after a handoff (the main text: for visitors whose language has none in `messages`). Trimmed: blank is refused. */
  message: z.string().trim().min(1).max(1000),
  /**
   * The message in other languages, by language code (`{ "zh": "…", "en": "…" }`): a visitor whose
   * language is found in what they write (else their page's language) reads that one. Omitted on update: unchanged.
   */
  messages: TextByLanguage(1000).optional(),
  /** Optional contact page, ticket form or chat link offered with the message. */
  url: HttpUrl.nullable(),
  /** Label of the handoff button in the widget (default: localized "Talk to a person"). */
  label: z.string().max(60).nullable(),
  /**
   * Name visitors see when the person answering has no name of their own (e.g. an API key).
   * null: a localized "Support team". Omitted on update: unchanged.
   */
  agentName: VisibleLine().min(1).max(80).nullable().optional(),
  /**
   * Ask the visitor before passing them to a person (1.0.47): the person button, a message that only asks for a person
   * and the model's handoff tool show a Yes/No card first, and nothing reaches the team before "Yes". Omitted on create:
   * true; on update: unchanged. Assistants saved before 1.0.47 read as true. Always present in responses.
   */
  confirm: z.boolean().optional(),
  /**
   * How long a request waits for a person before the server ends it (1.0.47), in minutes from 1 to 60: then the visitor
   * is told the team is busy and gets `afterWait`. Omitted on create: 3; on update: unchanged. Always present in responses.
   */
  waitMinutes: z.number().int().min(1).max(60).optional(),
  /** What the visitor gets after the limit (1.0.47). Omitted on create: `contacts`; on update: unchanged. Always present in responses. */
  afterWait: HandoffAfterWait.optional(),
  /** The office's phone number, offered with the contacts (1.0.47); null = none. Omitted on update: unchanged. */
  phone: z.string().trim().min(3).max(40).regex(/^\+?[0-9][0-9 ()./-]*$/, "a phone number such as +39 06 1234 5678").nullable().optional(),
  /** The office's e-mail address, offered with the contacts (1.0.47); null = none. Omitted on update: unchanged. */
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)).nullable().optional(),
});
export type HandoffConfig = z.infer<typeof HandoffConfig>;

// Operator hours (1.0.47): when people of the organization answer requests for a person.

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TIME_HINT = "a time such as 09:00 or 17:30 (24-hour clock); an end may be 24:00";

/** Minutes since midnight of "HH:MM" (an end may be "24:00" = 1440), or null when it is not such a time. */
export function clockMinutes(time: string, end = false): number | null {
  if (end && time === "24:00") return 1440;
  const m = CLOCK.exec(time);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * A range of local time on one day: `from` "HH:MM", `to` "HH:MM" or "24:00", end not included. A range never crosses
 * midnight: one ending at 24:00 runs on into the next day's range from 00:00. A malformed time is refused with
 * `hours_time`, an end not after the start with `hours_order`.
 */
export const TimeRange = z
  .object({
    from: z.string().refine((v) => clockMinutes(v) !== null, because(TIME_HINT, "hours_time")),
    to: z.string().refine((v) => clockMinutes(v, true) !== null, because(TIME_HINT, "hours_time")),
  })
  .refine(
    (r) => {
      const from = clockMinutes(r.from);
      const to = clockMinutes(r.to, true);
      return from === null || to === null || to > from;
    },
    { ...because("the end must come after the start, on the same day", "hours_order"), path: ["to"] },
  );
export type TimeRange = z.infer<typeof TimeRange>;

/** At most this many ranges on one day (week day or exception). */
export const MAX_DAY_RANGES = 4;
/** At most this many exceptions (holidays, special days). */
export const MAX_HOURS_EXCEPTIONS = 200;

/** The ranges of one day, at most MAX_DAY_RANGES; none = closed. Ranges that overlap are refused with `hours_overlap`. */
const DayRanges = z
  .array(TimeRange)
  .max(MAX_DAY_RANGES)
  .superRefine((ranges, ctx) => {
    const spans = ranges.map((r, i) => ({ i, from: clockMinutes(r.from), to: clockMinutes(r.to, true) }));
    for (const a of spans)
      for (const b of spans)
        if (a.i < b.i && a.from !== null && a.to !== null && b.from !== null && b.to !== null && a.from < b.to && b.from < a.to)
          ctx.addIssue({ code: "custom", ...because("ranges of the same day must not overlap", "hours_overlap"), path: [b.i] });
  });

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** True for a day of the calendar written YYYY-MM-DD; `yearly`: any year, so 29 February is always a day. */
export function isCalendarDate(date: string, yearly = false): boolean {
  const m = DATE.exec(date);
  if (!m) return false;
  const year = yearly ? 2000 : Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The day exceptions name (`MM-DD` for a yearly one, the whole date otherwise), to find the same day twice. */
const exceptionDay = (e: { date: string; yearly: boolean }) => (e.yearly ? `yearly ${e.date.slice(5)}` : e.date);

/**
 * A day with other hours than its week day: `date` YYYY-MM-DD (refused with `hours_date` when it is not a day);
 * `yearly`: every year on that month and day (the year is ignored; a yearly 29 February applies only in leap years);
 * `ranges` empty = closed all day. On a day with both, an exact date wins over a yearly one.
 */
export const HoursException = z
  .strictObject({
    date: z.string(),
    yearly: z.boolean().default(false),
    ranges: DayRanges.default([]),
    /** For the team, e.g. "Christmas". */
    note: OneLine().max(100).nullable().default(null),
  })
  .refine((e) => isCalendarDate(e.date, e.yearly), { ...because("a day such as 2026-12-25", "hours_date"), path: ["date"] });
export type HoursException = z.infer<typeof HoursException>;

/** What a request for a person gets outside hours: `contact`, nothing is recorded and the visitor sees how to reach the team; `message`, it is recorded for when the team is back. */
export const OutsideHours = z.enum(["contact", "message"]);
export type OutsideHours = z.infer<typeof OutsideHours>;

/** True when a schedule opens at some time: a range on a week day or on an exception. */
const opensSometime = (h: { weekly: Record<string, unknown[]>; exceptions: { ranges: unknown[] }[] }) =>
  Object.values(h.weekly).some((d) => d.length > 0) || h.exceptions.some((e) => e.ranges.length > 0);

/**
 * When people of the organization answer requests for a person (1.0.47), in local time of `timeZone` (refused with
 * `time_zone` when unknown, stored as given with its letter case corrected: Europe/Rome). One schedule per organization;
 * no schedule = always open. Unknown keys are refused, here, in `weekly` (only mon..sun) and in each exception; a
 * schedule without any range (week days and exceptions) is refused with `hours_never_open`: to stop requests for a
 * person, turn the handoff off.
 */
export const OperatorHours = z
  .strictObject({
    timeZone: z
      .string()
      .max(64)
      .refine((tz) => isTimeZone(tz), because(TIME_ZONE_HINT, "time_zone"))
      .overwrite(fixTimeZoneCase),
    weekly: z.strictObject({
      mon: DayRanges.default([]),
      tue: DayRanges.default([]),
      wed: DayRanges.default([]),
      thu: DayRanges.default([]),
      fri: DayRanges.default([]),
      sat: DayRanges.default([]),
      sun: DayRanges.default([]),
    }),
    /** Days with other hours; the same day twice (two exact dates, or two yearly ones) is refused with `hours_duplicate_date`. */
    exceptions: z
      .array(HoursException)
      .max(MAX_HOURS_EXCEPTIONS)
      .default([])
      .superRefine((list, ctx) => {
        const seen = new Set<string>();
        list.forEach((e, i) => {
          const day = exceptionDay(e);
          if (seen.has(day)) ctx.addIssue({ code: "custom", ...because("each day once", "hours_duplicate_date"), path: [i, "date"] });
          seen.add(day);
        });
      }),
    outsideHours: OutsideHours.default("contact"),
    /**
     * `contact` mode: what the visitor reads instead of the handoff confirmation (main text: for visitors whose language
     * has none in `messages`); null = a built-in text with the next opening. Not used in `message` mode.
     */
    message: z.string().trim().min(1).max(1000).nullable().default(null),
    /** The message in other languages, by language code. Omitted: none. */
    messages: TextByLanguage(1000).optional(),
  })
  .refine(opensSometime, { ...because("open at least one time range, on a week day or an exception", "hours_never_open"), path: ["weekly"] });
export type OperatorHours = z.infer<typeof OperatorHours>;

/** Whether people answer now, computed by the server: `opensAt` when closed, `closesAt` when open; null = not within 400 days, or never. */
export const OperatorHoursStatus = z.object({
  open: z.boolean(),
  opensAt: Timestamp.nullable(),
  closesAt: Timestamp.nullable(),
});
export type OperatorHoursStatus = z.infer<typeof OperatorHoursStatus>;

/** GET /v1/admin/operator-hours: the schedule (null = always open) and, with one, its status now. */
export const OperatorHoursView = z.object({ hours: OperatorHours.nullable(), status: OperatorHoursStatus.nullable() });
export type OperatorHoursView = z.infer<typeof OperatorHoursView>;

/** PUT /v1/admin/operator-hours: the whole schedule, or null for always open. */
export const OperatorHoursInput = z.object({ hours: OperatorHours.nullable() });
export type OperatorHoursInput = z.infer<typeof OperatorHoursInput>;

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

/**
 * An assistant's visitor texts in one more language (1.0.43). Every field is optional: one left out shows the main
 * text, except `suggestions`, which a language without its own list shows none of (a suggestion is sent as typed, so
 * it would bring an answer in another language). Same limits as the main fields; `suggestions` is replaced as a whole.
 */
export const AssistantTextVersion = z
  .object({
    /** The chat header (main: `name`). */
    name: z.string().trim().min(1).max(100),
    greeting: z.string().trim().min(1).max(500),
    placeholder: z.string().trim().min(1).max(120),
    disclaimer: z.string().trim().min(1).max(300),
    suggestions: z.array(z.string().trim().min(1).max(120)).max(6),
    /** The handoff button (main: `handoff.label`). */
    handoffLabel: z.string().trim().min(1).max(60),
    /** The team's name (main: `handoff.agentName`); the server picks it by the language the visitor writes in. */
    teamName: VisibleLine().min(1).max(80),
    /** Main: `guardrails.refusalMessage` and `.supportMessage`; the server picks them as the team's name. */
    refusalMessage: z.string().trim().min(1).max(1000),
    supportMessage: z.string().trim().min(1).max(1000),
  })
  .partial();
export type AssistantTextVersion = z.infer<typeof AssistantTextVersion>;

/**
 * Where an assistant's suggested questions come from besides the typed ones (1.0.43), after them and in this order:
 * the items of a feed (a knowledge source of type `suggestions`), then the verified answers visitors use most (the
 * first question line of each, in the team's words). Defaults: none and off.
 */
export const SuggestionSources = z.object({
  feedSourceId: Id.nullable().default(null),
  verifiedAnswers: z.boolean().default(false),
});
export type SuggestionSources = z.infer<typeof SuggestionSources>;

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
  /** Accept tools registered by the host page (`MAiA.registerTool`). */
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
  /** The visitor texts in other languages, by language code (1.0.43); `{}` when there are none. Absent before 1.0.43 (= `{}`). */
  texts: z.record(z.string(), AssistantTextVersion).default({}),
  /**
   * The language the main texts are written in (1.0.43). null: the language of the widget showing them, as before;
   * an assistant serving widgets in several languages names it, so each widget shows the right version. Absent before
   * 1.0.43 (= null).
   */
  mainLanguage: LanguageCode.nullable().default(null),
  /** Absent before 1.0.43 (= no feed, no verified answers). */
  suggestionSources: SuggestionSources.default({ feedSourceId: null, verifiedAnswers: false }),
  /**
   * The template it was created from (GET /v1/admin/assistant-templates), or null. The readiness check
   * reads the template's safeguards and audience tags from it. Absent before 1.0.43.
   */
  templateId: z.string().nullable().optional(),
  version: z.number().int(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Assistant = z.infer<typeof Assistant>;

/** An assistant template's id (lowercase letters, digits and dashes). */
export const TemplateId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a template id such as public-services");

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
  /** Replaced as a whole when sent; an empty version is dropped. */
  texts: ByLanguage(AssistantTextVersion),
  mainLanguage: LanguageCode.nullable(),
  /** Replaced as a whole when sent. */
  suggestionSources: SuggestionSources,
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
  texts: AssistantFields.texts.default({}),
  mainLanguage: AssistantFields.mainLanguage.default(null),
  suggestionSources: SuggestionSources.default({ feedSourceId: null, verifiedAnswers: false }),
  /** The template the form started from; unknown ids are refused. Not part of the version history. */
  templateId: TemplateId.nullable().optional(),
  changeNote: z.string().trim().max(300).optional(),
});
export type AssistantInput = z.infer<typeof AssistantInput>;
/** Fields as an update takes them (PATCH, preview drafts). */
const UpdateFields = { ...AssistantFields, style: AnswerStyleUpdate };
/** PATCH body: only the fields present are changed (no defaults are applied). */
export const AssistantPatch = z.object(UpdateFields).partial().extend({
  /** Why it changed; kept in the version history. */
  changeNote: z.string().trim().max(300).optional(),
  /** Link it to another template, or null to unlink it (its safeguards are then no longer checked). */
  templateId: TemplateId.nullable().optional(),
});

/**
 * Where a suggested question comes from (1.0.43): typed in the console, copied from visitors' top questions in
 * Insights, a feed, the verified answers visitors use most.
 */
export const SuggestionOrigin = z.enum(["typed", "top-question", "feed", "answers"]);
export type SuggestionOrigin = z.infer<typeof SuggestionOrigin>;

/** One suggested question of an assistant and what the last check of its sources found (1.0.43). */
export const SuggestionStatus = z.object({
  text: z.string(),
  origin: SuggestionOrigin,
  /** The sources answer it now (answers that only quote them would quote something); null = not checked yet. */
  answered: z.boolean().nullable(),
  /** ...also with the keyword search alone, as when the embeddings provider is down; null = not checked yet. */
  quotesReady: z.boolean().nullable(),
  /** Shown to visitors while a language model answers, and while answers are only quotes. */
  shown: z.object({ model: z.boolean(), quotes: z.boolean() }),
  /** Feed and verified-answer items: the item, to hide it or show it again. */
  itemId: z.string().optional(),
  /** Hidden by a person: never shown, also when later reads bring it back. */
  hidden: z.boolean().optional(),
});
export type SuggestionStatus = z.infer<typeof SuggestionStatus>;

/** What visitors see now (1.0.43): each list of an assistant's suggested questions, by language. */
export const AssistantSuggestions = z.object({
  lists: z.array(
    z.object({
      /**
       * The language of the list; null = the main texts of an assistant that names no language, shown in its widgets'
       * language. When its widgets have different languages, the main texts come once per language, each named.
       */
      language: z.string().nullable(),
      /** The main texts' list (`suggestions`), else the version's (`texts[language].suggestions`). */
      main: z.boolean(),
      items: z.array(SuggestionStatus),
    }),
  ),
  /** When the sources were last checked; null = never. */
  checkedAt: Timestamp.nullable(),
  /** A check is waiting or running: the marks may change in a moment. */
  checking: z.boolean(),
});
export type AssistantSuggestions = z.infer<typeof AssistantSuggestions>;

/**
 * Add a question to an assistant's typed suggestions from Insights' top questions (1.0.43). Personal data in it is
 * masked. `fromVisitor`: the text is a visitor's words as Insights shows them (not rewritten): where it came from
 * is kept and shown while it stays unchanged.
 */
export const AddSuggestion = z.object({
  /** The list to add it to: a version's language, or omitted / null / the main language for the main list. */
  language: LanguageCode.nullable().optional(),
  text: z.string().trim().min(1).max(120),
  fromVisitor: z.boolean().optional(),
});
export type AddSuggestion = z.infer<typeof AddSuggestion>;

/** Hide a feed or verified-answer item from an assistant's suggested questions, or show it again (1.0.43). */
export const SuggestionItemPatch = z.object({ hidden: z.boolean() });
export type SuggestionItemPatch = z.infer<typeof SuggestionItemPatch>;

/**
 * Try a configuration before saving it: the question is answered with the saved assistant (or a new one's
 * defaults) changed by `draft`, without a conversation and without side effects.
 */
export const AssistantPreviewInput = z.object({
  /** The assistant to start from; omit it to try a new assistant. */
  assistantId: Id.optional(),
  /** Unsaved changes, as in PATCH; a new assistant needs at least its sources here. */
  draft: z.object(UpdateFields).partial().default({}),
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
  /**
   * Fields that differ from the previous version. `style.quotesMinRelevance` (answers without an AI
   * model) is listed on its own; `style` then means the tone, length or time zone.
   */
  changes: z.array(z.string()),
});
export type AssistantVersion = z.infer<typeof AssistantVersion>;
export const AssistantVersionList = z.object({ items: z.array(AssistantVersion) });
export const AssistantVersionDetail = AssistantVersion.extend({ config: AssistantConfig });
export const RestoreVersionInput = z.object({ note: z.string().trim().max(300).optional() });

/**
 * A site address as browsers send it in the Origin header: scheme and host in lower case, without
 * a default port or trailing slash (IDN hosts in punycode). Anything else is returned unchanged.
 */
export function normalizeOrigin(value: string): string {
  const v = value.trim();
  const m = /^(https?:\/\/[^/\s?#]+)\/?$/i.exec(v);
  if (!m) return v;
  try {
    const origin = new WhatwgUrl(m[1]!).origin;
    return origin && origin !== "null" ? origin : v;
  } catch {
    return v;
  }
}

/** A DNS label: letters, digits and inner hyphens, 1 to 63 characters. */
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

/** A normalized wildcard entry: scheme, one leading `*.`, two or more labels (the last not a number), optional port. */
const WILDCARD_ORIGIN = new RegExp(`^(https?://)\\*\\.((?:${LABEL}\\.)+(?=[a-z0-9-]*[a-z])${LABEL})(:[1-9][0-9]{0,4})?$`);

/** A port at the end of an origin, if any, is 1 to 65535 without leading zeros. */
const portOk = (v: string) => {
  const m = /:(\d+)$/.exec(v);
  return !m || (/^[1-9]\d{0,4}$/.test(m[1]!) && Number(m[1]) <= 65_535);
};

/**
 * The parts of a wildcard entry such as https://*.example.com (normalized), or null when the
 * entry is not one. It stands for every subdomain at any depth, not example.com itself. Whether
 * the suffix is a public one (co.uk, github.io) is checked by the server.
 */
export function wildcardOrigin(entry: string): { scheme: string; suffix: string; port: string } | null {
  const m = WILDCARD_ORIGIN.exec(entry);
  return m && portOk(entry) ? { scheme: m[1]!, suffix: m[2]!, port: m[3] ?? "" } : null;
}

/**
 * An allowed site: an origin (normalized on save), `*` for any site, or (1.0.42) a wildcard host
 * such as https://*.example.com for its subdomains; other uses of `*` are refused.
 */
export const Origin = z
  .string()
  .overwrite(normalizeOrigin)
  .refine((v) => v.includes("*") || (/^https?:\/\/[^/\s]+$/.test(v) && portOk(v)), because("an origin like https://example.com, or *", "origin_format"))
  .refine(
    (v) => v === "*" || !v.includes("*") || wildcardOrigin(v) !== null,
    because("a wildcard must look like https://*.example.com: the scheme, then *. and at least two labels", "origin_wildcard"),
  );

/** Built-in icons of the button and header. */
export const WidgetIcon = z.enum(["chat", "help", "support", "sparkle"]);
/**
 * The saved icon: a built-in icon, or `brand` (1.0.42) for the organization's logo from the console look, served by
 * GET /v1/widgets/{widgetId}/logo. The public config never sends `brand`: it sends that address as `iconUrl`.
 */
export const WidgetIconChoice = z.enum([...WidgetIcon.options, "brand"]);
/** The icon a widget shows when `brand` is chosen and the organization has no logo. */
export const BRAND_ICON_FALLBACK = "chat";
/** Widget design: default; institutional (public administration, Bootstrap Italia look, the site's brand colour); minimal; rounded. */
export const WidgetPreset = z.enum(["default", "institutional", "minimal", "rounded"]);
/** Icon of a start-screen link. */
export const LinkIcon = z.enum(["link", "doc", "calendar", "user", "alert", "phone", "mail", "pin"]);
/** Where the widget keeps the visitor's conversation and session: `session` forgets them when the tab closes (shared PCs). */
export const WidgetStorage = z.enum(["local", "session"]);
/** Who may use the assistant: every visitor, or only users the site signed in (identity token). */
export const WidgetAccess = z.enum(["everyone", "signed-in"]);
/**
 * What visitors see while a widget is paused (1.0.45): `hide`, no button (the chat is gone from the page); `notice`, the
 * button stays and the chat shows a fixed notice with the widget's notice and links instead of the input box.
 */
export const PauseMode = z.enum(["hide", "notice"]);
export type PauseMode = z.infer<typeof PauseMode>;

/** Refused web addresses (another scheme, no host name), with a stable reason for clients. */
const WEB_URL_HINT = because("an http:// or https:// URL with a host name", "web_url");

/** An http(s) link a visitor can open. */
const WebUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => /^https?:\/\/\S+$/.test(v) && isWebUrl(v), WEB_URL_HINT);

/** The WHATWG URL parser, global in every runtime this package targets (browsers, Node); typed here since the package uses neither lib. */
const WhatwgUrl = (globalThis as unknown as { URL: new (input: string) => { protocol: string; hostname: string; origin: string } }).URL;

function isWebUrl(value: string): boolean {
  try {
    const url = new WhatwgUrl(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}
/**
 * Links in a privacy acknowledgement text: `[words]` links the widget's privacy notice, `[words](https://…)`
 * another page (terms of use, a second notice). A text without brackets is a link to the notice as a whole.
 * An address may hold parentheses in pairs (`https://example.com/privacy_(it)`), as in Markdown.
 */
const ACK_LINK = /\[([^[\]\n]+)\](?:\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\))?/gi;

/** A piece of an acknowledgement text: plain text, or a link (`url` null = the widget's privacy notice). */
export interface AckPart {
  text: string;
  link: boolean;
  url: string | null;
}

/** An acknowledgement text split into text and links (see ACK_LINK). */
export function ackParts(text: string): AckPart[] {
  const parts: AckPart[] = [];
  let at = 0;
  for (const m of text.matchAll(ACK_LINK)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index), link: false, url: null });
    parts.push({ text: m[1]!, link: true, url: m[2] ?? null });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), link: false, url: null });
  return parts.some((p) => p.link) ? parts : [{ text, link: true, url: null }];
}

/** A notice address the acknowledgement's Markdown link reads back whole (parentheses in pairs). */
const linksWhole = (url: string) => ackParts(`[x](${url})`)[0]!.url === url;
const LINKS_WHOLE = because("parentheses in the address of the privacy notice must come in pairs", "url_parentheses");

/**
 * Every link of the text opens a web page: an address is http(s) with a host name, and `[words]` is never
 * followed by `(` that is not one (`[words](javascript:…)`, `[words](mailto:…)`, an address with a space).
 */
const ackLinksOk = (t: string) =>
  ackParts(t).every((p, i, all) => (p.url ? isWebUrl(p.url) : !(p.link && all[i + 1]?.text.startsWith("("))));

const AckText = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(isStorableText, STORABLE_TEXT_HINT)
  .refine(ackLinksOk, because("links must be http:// or https:// addresses", "web_url"));

/** What a widget may also ask the privacy acknowledgement before (PrivacyAckSettings.alsoBefore, 1.0.46). */
export const PRIVACY_ACK_ALSO_BEFORE = ["conversation", "search"] as const;
export type PrivacyAckAlsoBefore = (typeof PRIVACY_ACK_ALSO_BEFORE)[number];

/**
 * Acknowledgement of the privacy notice before the first question (1.0.43). Not a consent: the visitor
 * confirms having read the notice. Needs `privacyUrl`. Off by default.
 */
export const PrivacyAckSettings = z.object({
  enabled: z.boolean().default(false),
  /**
   * The text per language code (`it`, `en`, `pt`…: the language alone, lowercase, as every text per language), with
   * its links (see ackParts). A language without a text gets the built-in one (PRIVACY_ACK_TEXTS), else the text of
   * the widget's default language.
   */
  texts: TextByLanguage(AckText).default({}),
  /** Ask again after this many days; null = only when the notice address or a text changes. */
  reaskDays: z.number().int().min(1).max(3650).nullable().default(null),
  /**
   * What else waits for the acknowledgement (1.0.46), besides questions, requests for a person, messages to them and
   * uploads, which always do: `conversation` (starting one), `search` (POST /v1/search and the help center's search).
   * Absent or empty = neither; the data protection officer decides. Not part of the version: visitors are not asked again.
   */
  alsoBefore: z
    .array(z.enum(PRIVACY_ACK_ALSO_BEFORE))
    .max(PRIVACY_ACK_ALSO_BEFORE.length)
    .refine((a) => new Set(a).size === a.length, "each at most once")
    .optional(),
});
export type PrivacyAckSettings = z.infer<typeof PrivacyAckSettings>;

/**
 * Built-in acknowledgement texts, one per language the widget speaks. The Italian one is the base text
 * proposed for approval; the others translate it. The widget keeps the same texts (checked by its tests).
 */
export const PRIVACY_ACK_TEXTS: Readonly<Record<string, string>> = {
  it: "Ho letto l'[informativa privacy]",
  en: "I have read the [privacy notice]",
  zh: "我已阅读[隐私声明]",
  es: "He leído la [política de privacidad]",
  fr: "J'ai lu la [politique de confidentialité]",
  de: "Ich habe die [Datenschutzhinweise] gelesen",
  ja: "[プライバシーポリシー]を読みました",
  pt: "Li o [aviso de privacidade]",
};

/** Styles of the floating button (1.0.47): see `launcherStyle`. */
export const LAUNCHER_STYLES = ["icon", "pill", "avatar", "avatar-capsule"] as const;
export type LauncherStyle = (typeof LAUNCHER_STYLES)[number];
/** Sizes of the floating button in px (1.0.47); 56 is the size without the setting. */
export const LAUNCHER_SIZES = [56, 64, 72] as const;

/**
 * Theme fields added in 1.0.41, written once for the theme input and both responses.
 * Absent or null = the preset's default.
 */
const ThemeExtras = {
  /** Stacking order of the button. */
  zIndex: z.number().int().min(0).max(2147483647).nullable().optional(),
  /** Stacking order of the open panel; absent = above accessibility and cookie widgets. Added in 1.0.43. */
  zIndexOpen: z.number().int().min(0).max(2147483647).nullable().optional(),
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
  /** Acknowledgement of that notice before the first question (1.0.43). Absent = off. */
  privacyAck: PrivacyAckSettings.optional(),
  /** Answer feedback as icons or as text buttons. */
  feedbackStyle: z.enum(["icons", "text"]).optional(),
  /** Author and time over each message. */
  messageMeta: z.enum(["none", "name-time"]).optional(),
  /** Headings on the start screen. */
  sections: z.boolean().optional(),
  /** Floating button shape; absent = the preset's (round in every built-in preset). */
  launcherShape: z.enum(["circle", "square"]).optional(),
  /**
   * Floating button (1.0.47). `icon`: round, the label only names it. `pill`: icon and label (without a label, the
   * button's built-in name). `avatar`: the image fills a round button with a ring in the accent colour, no label.
   * `avatar-capsule`: the avatar with a capsule beside it holding the label, where the hint shows. Absent = as before
   * 1.0.47: round, a pill when `launcherLabel` is set.
   */
  launcherStyle: z.enum(LAUNCHER_STYLES).optional(),
  /** Floating button size in px (1.0.47); absent = 56. */
  launcherSize: z.literal(LAUNCHER_SIZES).optional(),
  /**
   * The hint next to the button (1.0.47). `once` (absent): `teaser`, once per browser tab. `rotate`: `teaser`, then the
   * suggested questions in the visitor's language, 4 seconds each, then 8 seconds without, at most 3 rounds a page,
   * until the visitor closes it or opens the chat; a click on a question asks it.
   */
  teaserMode: z.enum(["once", "rotate"]).optional(),
  /** `teaser` also while the pointer is over the button or the button has the keyboard focus (1.0.47); absent = off. */
  teaserOnHover: z.boolean().optional(),
  /**
   * A moving version of the button's image (https, 1.0.47): shown for 5 seconds after the page loads, with the hint and
   * on hover, never under reduced motion; `iconUrl` (or the logo) stays the image at rest.
   */
  iconUrlAnimated: z
    .string()
    .max(2048)
    .regex(/^https:\/\/\S+$/, "an https:// image URL")
    .nullable()
    .optional(),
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
  /** Icon of the button and header: built-in, or `brand` for the organization's logo. Absent before 1.0.22 (= chat). */
  icon: WidgetIconChoice.optional(),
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

export const QuickLink = z.object({
  label: OneLine().min(1).max(60),
  url: WebUrl,
  description: OneLine().max(140).nullable().default(null),
  /** Absent or null = the generic link icon. */
  icon: LinkIcon.nullable().optional(),
});
export type QuickLink = z.infer<typeof QuickLink>;

/**
 * A widget's visitor texts in one more language (1.0.43): the theme's texts and the sign-in message. Every field is
 * optional (one left out shows the main text); same limits as the main fields; `links` is replaced as a whole.
 */
export const WidgetTextVersion = z
  .object({
    subtitle: OneLine().min(1).max(80),
    intro: z.string().trim().min(1).max(300),
    notice: OneLine().min(1).max(200),
    noticeUrl: WebUrl,
    links: z.array(QuickLink).max(6),
    suggestionsTitle: OneLine().min(1).max(60),
    linksTitle: OneLine().min(1).max(60),
    launcherLabel: OneLine().min(1).max(40),
    teaser: OneLine().min(1).max(140),
    // Checked always: a version is saved apart from the acknowledgement's switch, and the 428 links it.
    privacyUrl: WebUrl.refine(linksWhole, LINKS_WHOLE),
    signInMessage: VisibleLine().min(1).max(200),
    signInUrl: WebUrl,
  })
  .partial();
export type WidgetTextVersion = z.infer<typeof WidgetTextVersion>;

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
  /** `signed-in`: anonymous sessions are refused; visitors see a sign-in message instead of the chat. */
  access: WidgetAccess,
  /** The site's sign-in page, linked from that message. */
  signInUrl: z.string().nullable(),
  /** Text of that message; null = the widget's own, in the visitor's language. */
  signInMessage: z.string().nullable(),
  /** The visitor texts in other languages, by language code (1.0.43); `{}` when there are none. Absent before 1.0.43 (= `{}`). */
  texts: z.record(z.string(), WidgetTextVersion).default({}),
  /** The languages it answers in (1.0.47); absent before (= the visitor's). */
  answerLanguages: AnswerLanguages.default(DEFAULT_ANSWER_LANGUAGES),
  /** Saved under another SECRET_KEY, so it cannot be read: rotate it. Left out before 1.0.43. */
  identitySecretUnreadable: z.boolean().optional(),
  /**
   * Paused since `at` by `by` (the name the console shows), with what visitors see; null while it runs (1.0.45, absent
   * before = running). Changed only by POST …/pause and …/resume, never by a save of the widget, and a pause or a
   * resume does not change `updatedAt`.
   */
  paused: z.object({ at: Timestamp, by: z.string().nullable(), mode: PauseMode }).nullable().default(null),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Widget = z.infer<typeof Widget>;

/** POST /v1/admin/widgets/{id}/pause: what visitors see while it is paused (the console proposes `hide`). */
export const PauseWidgetInput = z.object({
  mode: PauseMode,
  /**
   * Change only a pause that still holds (1.0.45): when the widget is not paused (someone resumed it meanwhile), 409
   * `not_paused` and nothing changes, instead of pausing it again. For a form that changes what visitors see.
   */
  whilePaused: z.boolean().optional(),
});
export type PauseWidgetInput = z.infer<typeof PauseWidgetInput>;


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
  /** Icon of the floating button and the chat header: built-in, or `brand` for the organization's logo (console look). */
  icon: WidgetIconChoice.default("chat"),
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
})
  // Marked on the address, the value to add.
  .refine((t) => !t.privacyAck?.enabled || !!t.privacyUrl, {
    ...because("the acknowledgement needs the address of the privacy notice (privacyUrl)", "privacy_url_needed"),
    path: ["privacyUrl"],
  })
  // The acknowledgement's Markdown links the notice (a 428's `markdown`): its address must read back whole.
  .refine((t) => !t.privacyAck?.enabled || !t.privacyUrl || linksWhole(t.privacyUrl), { ...LINKS_WHOLE, path: ["privacyUrl"] });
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
  /** The language of the widget's interface and main texts; a regional tag is saved as its language (`pt-BR` as `pt`). */
  defaultLocale: z
    .string()
    .max(35)
    .overwrite((v) => baseLanguage(v) ?? v)
    .nullable(),
  features: FeaturesInput,
  dailyTokenBudget: z.number().int().positive().nullable(),
  /** Who may use the assistant. `signed-in` refuses anonymous sessions (see docs/identity.md). */
  access: WidgetAccess,
  /** The site's sign-in page, offered to visitors who are not signed in. */
  signInUrl: WebUrl.nullable(),
  /** What those visitors read instead of the chat; null = the widget's own text. */
  signInMessage: VisibleLine().max(200).nullable(),
  /** Replaced as a whole when sent; an empty version is dropped, and one in the widget's own language is not used. */
  texts: ByLanguage(WidgetTextVersion),
  /** Replaced as a whole when sent (1.0.47). In `list` mode the widget's main language must be listed (`languages_default`). */
  answerLanguages: AnswerLanguages,
};

export const WidgetInput = z.object({
  assistantId: WidgetFields.assistantId,
  name: WidgetFields.name,
  allowedOrigins: WidgetFields.allowedOrigins.default([]),
  theme: ThemeInput.default({ preset: "default", accentColor: "#2563eb", mode: "auto", position: "bottom-right", radius: 16, icon: "chat", iconUrl: null, launcherLabel: null, teaser: null, teaserDelay: 8, notice: null, noticeUrl: null, links: [] }),
  defaultLocale: WidgetFields.defaultLocale.default(null),
  features: FeaturesInput.default({ feedback: true, sources: true, history: true, voice: false, attachments: false, helpCenter: false }),
  dailyTokenBudget: WidgetFields.dailyTokenBudget.default(null),
  access: WidgetFields.access.default("everyone"),
  signInUrl: WidgetFields.signInUrl.default(null),
  signInMessage: WidgetFields.signInMessage.default(null),
  texts: WidgetFields.texts.default({}),
  answerLanguages: WidgetFields.answerLanguages.default(DEFAULT_ANSWER_LANGUAGES),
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
 * `suggestions`: a JSON list of suggested questions read on a schedule (1.0.43, see SuggestionFeedConfig); never
 * indexed: assistants show its items through `suggestionSources.feedSourceId`, never through `sourceIds`.
 */
export const SourceType = z.enum(["url", "sitemap", "website", "manual", "answers", "api", "suggestions"]);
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

/** Day or month first, for dates written with the year last. */
export const ApiDateOrder = z.enum(["dmy", "mdy"]);
export type ApiDateOrder = z.infer<typeof ApiDateOrder>;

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
  /** How a date with the year last is read (`01/02/2026`): `dmy` day first (when left out), `mdy` month first. */
  dateOrder: ApiDateOrder.optional(),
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
  /** Left out: `dmy`. */
  dateOrder: ApiDateOrder.optional(),
  headerNames: z.array(z.string()),
  /** Saved under another SECRET_KEY, so they cannot be read: enter them again. Left out before 1.0.43. */
  headersUnreadable: z.boolean().optional(),
});
export type ApiSourceSettings = z.infer<typeof ApiSourceSettings>;

/** Which item fields make a suggested question. Values are dotted paths into each item; defaults follow `content_feed`. */
export const SuggestionFeedFields = z.object({
  /** The phrase shown. */
  text: JsonPath.min(1).default("title"),
  /** The item's language; missing or empty: the source's `language`. */
  language: JsonPath.default("lang"),
  /** Its place in the list (lower first); missing or empty: the order of the list. */
  rank: JsonPath.default("data.rank"),
  /** The page people chose for it, used by the check of the sources; optional. */
  url: JsonPath.default("data.target.url"),
  /** A stable key of the item; missing: its language and text. */
  id: JsonPath.default("id"),
});
export type SuggestionFeedFields = z.infer<typeof SuggestionFeedFields>;

const SuggestionFeedFieldsShape = {
  /** Where the items are in the response (see ApiSourceConfig.itemsPath). */
  itemsPath: JsonPath.default("items"),
  fields: SuggestionFeedFields.default(SuggestionFeedFields.parse({})),
  /** The language of items that name none; omitted: the installation's (DEFAULT_LANGUAGE). */
  language: LanguageCode.optional(),
  pagination: ApiPagination.default({ type: "nextUrl", nextPath: "next" }),
};

/**
 * Settings of a `suggestions` source (1.0.43), generic for any JSON list; the defaults read a `content_feed` feed.
 * At most 100 items are read (`maxPages`, capped). `headers` are write-only, as for `api` sources.
 */
export const SuggestionFeedConfig = z.object({
  ...SuggestionFeedFieldsShape,
  headers: RequestHeaders.optional(),
});
export type SuggestionFeedConfig = z.infer<typeof SuggestionFeedConfig>;

/** A `suggestions` source's settings as the API returns them (header values left out). */
export const SuggestionFeedSettings = z.object({
  itemsPath: z.string(),
  fields: SuggestionFeedFields,
  language: LanguageCode.optional(),
  pagination: ApiPagination,
  headerNames: z.array(z.string()),
  /** Saved under another SECRET_KEY, so they cannot be read: enter them again. */
  headersUnreadable: z.boolean().optional(),
});
export type SuggestionFeedSettings = z.infer<typeof SuggestionFeedSettings>;

/** Longest description of a knowledge source. */
export const SOURCE_DESCRIPTION_MAX = 500;
/**
 * What a source holds, in a few words ("Offices: opening hours, addresses, phone numbers and e-mails").
 * Search compares descriptions with the question to tell which source it is about; it takes effect
 * once two or more of an assistant's sources have one. Empty = none.
 */
const SourceDescription = z.string().trim().max(SOURCE_DESCRIPTION_MAX);

/** The highest page limit of a crawl, and item limit of an api source (`maxPages`). */
export const SOURCE_MAX_PAGES = 5000;

/**
 * List sources (`api`, and `sitemap` for a sitemap.xml or llms.txt, 1.0.45): the last sync refused the list, so it
 * removed nothing. The list held less than half of the items (pages) of the last complete sync, or of the documents
 * the source holds when they are more, or none (a partial list answered with `200` looks the same). When the list
 * really is shorter now, accept it once with `POST /v1/admin/sources/{id}/sync` and
 * `{ "acceptShorterList": { "id": <id> } }`. Null once a sync refuses nothing, and after a change of the source's
 * address, settings or item (page) limit.
 */
export const ShorterList = z.object({
  /**
   * This list, as shown: the id an acceptance names. Another list (another source's, other documents to remove,
   * other counts, other settings) has another id; the same list refused again by a later sync keeps it.
   */
  id: z.string(),
  /** Different items the API listed (one listed twice counts once); for a sitemap or llms.txt, the pages it listed. */
  items: z.number().int(),
  /**
   * What the list was measured against: the items of the last complete sync under these settings, or, when
   * `held`, the documents the source holds (more than that sync listed, or there is none under these settings).
   */
  lastComplete: z.number().int(),
  /** `lastComplete` counts the documents the source holds, not the items of its last complete sync. */
  held: z.boolean(),
  /** Documents the list no longer holds: accepting it removes exactly these, or nothing. */
  toRemove: z.number().int(),
  /** Titles of a few of them (at most 5, numbers in them in order: "n. 4" before "n. 10"). */
  titles: z.array(z.string()),
  /** What lists them: an API (`api`), a sitemap (`sitemap`) or an llms.txt index (`llms_txt`); clients word the list with it. */
  listedBy: z.enum(["api", "sitemap", "llms_txt"]),
});
export type ShorterList = z.infer<typeof ShorterList>;

/** Body of `POST /v1/admin/sources/{id}/sync`; optional (no body, or one not sent as JSON: an ordinary sync). */
export const SourceSyncInput = z.object({
  /**
   * `api` and `sitemap` sources: accept the shorter list the last sync refused, for one sync, by its `id` (the
   * source's `shorterList.id` as it was read; when the source refuses another list by then, 409 `changed`). That
   * sync removes the documents the list no longer holds, also below half or with an empty list, but only the
   * `toRemove` documents of that list, under the settings it was read with, after a complete read (`api`: every
   * page, within the item limit, no item failed; `sitemap`: every sitemap file, within the page limit, few enough
   * pages failed to remove what is gone) that lists at least its `items` items; otherwise it removes nothing, and a
   * list that changed meanwhile is offered again. An accepted empty list removes every document of the source.
   */
  acceptShorterList: z.object({ id: z.string().min(1).max(64) }).optional(),
});
export type SourceSyncInput = z.infer<typeof SourceSyncInput>;

/**
 * Why the last sync of a crawled source read it only in part, so that it removed nothing but the documents of the
 * pages it found gone (1.0.45): a code with its figures, for clients to word in their own language (`lastError` holds
 * the server's own words). `page_limit`: it stopped at the source's page (`api`: item) limit, `maxPages`, with more
 * found (`website`) or listed (`sitemap`, `api`); `sitemap_files`: a sitemap index lists more sitemap files than a
 * sync reads (`limit`: 50); `sitemap_unread`: a sitemap the site lists in its robots.txt could not be read
 * (`website`; `url`: its address); `pages_unread`: pages of a website crawl could not be read, so the pages only they
 * link to are unknown (`count`: those that failed, and those read before that now ask for a sign-in); `start_unread`:
 * a website's start page could not be read (`url`: its address); `pages_cut` (1.0.47): pages larger than a sync reads
 * whole (8,388,608 characters of HTML, scripts, styles, comments and noscript aside, 100,000 elements or 200,000 texts
 * between tags) were read only up to there (`count`; `url`, when there: the address of the first, 1.0.47); `linked` of
 * them, when there, are pages of a `website` whose links are followed, so the pages linked only from the rest are
 * unknown and nothing was removed (`url` is then one of those); without it the read removed what was gone as usual.
 * `gone_removed`, first when there: the read in part removed the documents of pages it found gone (`count`), and
 * nothing else.
 */
export const SourceSyncNote = z.discriminatedUnion("code", [
  z.object({ code: z.literal("page_limit"), params: z.object({ limit: z.number().int() }) }),
  z.object({ code: z.literal("sitemap_files"), params: z.object({ limit: z.number().int() }) }),
  z.object({ code: z.literal("sitemap_unread"), params: z.object({ url: z.string() }) }),
  z.object({ code: z.literal("pages_unread"), params: z.object({ count: z.number().int() }) }),
  z.object({ code: z.literal("start_unread"), params: z.object({ url: z.string() }) }),
  z.object({ code: z.literal("pages_cut"), params: z.object({ count: z.number().int(), linked: z.number().int().optional(), url: z.string().optional() }) }),
  z.object({ code: z.literal("gone_removed"), params: z.object({ count: z.number().int() }) }),
]);
export type SourceSyncNote = z.infer<typeof SourceSyncNote>;

export const KnowledgeSource = z.object({
  id: Id,
  name: z.string(),
  type: SourceType,
  /** What the source holds, in the admin's words; null when not set. */
  description: z.string().nullable(),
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
  /** `suggestions` sources (1.0.43): how the feed is read; null for other types. `documentCount` counts its items that can show. */
  feed: SuggestionFeedSettings.nullable().optional(),
  /** `api` and `sitemap` sources: the list the last sync refused, which can be accepted; null otherwise. Left out before 1.0.45. */
  shorterList: ShorterList.nullable().optional(),
  /**
   * Crawled sources: why their last sync read them only in part (nothing was removed); empty when it read them in
   * full, while a sync is queued or running, after a failed sync, and once the address or page limit changes. Left
   * out before 1.0.45.
   */
  syncNotes: z.array(SourceSyncNote).optional(),
  lastIngestedAt: Timestamp.nullable(),
  createdAt: Timestamp,
});
export type KnowledgeSource = z.infer<typeof KnowledgeSource>;

export const KnowledgeSourceInput = z
  .object({
    name: z.string().min(1).max(200),
    type: SourceType,
    /** What the source holds, in a few words (see SourceDescription). */
    description: SourceDescription.nullable().optional(),
    url: HttpUrl.nullable().default(null),
    /** Who may see answers from this source: `public`, `users`, or a custom group. */
    access: z.array(AccessTag).min(1).max(20).default(["public"]),
    /** sitemap, llms.txt and website: maximum pages to fetch. api: maximum items to read. */
    maxPages: z.number().int().min(1).max(SOURCE_MAX_PAGES).default(200),
    /** Crawled sources: re-crawl every N hours (null = only on demand). Omitted: only on demand, a suggestions feed daily. */
    syncIntervalHours: z.number().int().min(1).max(720).nullable().optional(),
    /** api sources only (required there): how to read the API at `url`. */
    config: ApiSourceConfig.optional(),
    /** suggestions sources only: how to read the feed at `url` (omitted: the defaults). */
    feed: SuggestionFeedConfig.optional(),
  })
  .refine((v) => v.type === "manual" || v.type === "answers" || v.url !== null, {
    message: "url is required for url, sitemap, website, api and suggestions sources",
    path: ["url"],
  })
  .refine((v) => v.type !== "api" || v.config !== undefined, {
    message: "config is required for api sources",
    path: ["config"],
  });
export type KnowledgeSourceInput = z.infer<typeof KnowledgeSourceInput>;

/** PATCH body for a source. Changing access re-tags every stored passage immediately. Fields left out stay as they are. */
export const KnowledgeSourcePatch = z
  .object({
    name: z.string().min(1).max(200),
    /** null or "" removes it. */
    description: SourceDescription.nullable(),
    url: HttpUrl,
    access: z.array(AccessTag).min(1).max(20),
    maxPages: z.number().int().min(1).max(SOURCE_MAX_PAGES),
    syncIntervalHours: z.number().int().min(1).max(720).nullable(),
    /** api sources: replaces the settings. Without `headers`, the stored headers are kept; `{}` removes them. */
    config: ApiSourceConfig,
    /** suggestions sources: replaces the settings, headers as for `config`. */
    feed: SuggestionFeedConfig,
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

/** Read a feed of suggested questions with these settings without saving anything (1.0.43). Headers as for test-api. */
export const SuggestionFeedTestInput = z.object({
  url: HttpUrl,
  feed: SuggestionFeedConfig,
  sourceId: Id.optional(),
});
export type SuggestionFeedTestInput = z.infer<typeof SuggestionFeedTestInput>;

/** Why an item of a feed is not used: no text, shorter than 3 or longer than 120 characters, personal data, a repeat. */
export const SuggestionFeedSkip = z.enum(["no_text", "too_short", "too_long", "personal_data", "duplicate"]);

export const SuggestionFeedTestResult = z.object({
  /** Items read (100 at most). */
  itemCount: z.number().int(),
  /** The first ten, by rank, each with why it would be skipped (null: used); personal data in their texts is masked. */
  items: z.array(
    z.object({
      text: z.string(),
      language: z.string(),
      rank: z.number(),
      url: z.string().nullable(),
      externalId: z.string(),
      skipped: SuggestionFeedSkip.nullable(),
    }),
  ),
});
export type SuggestionFeedTestResult = z.infer<typeof SuggestionFeedTestResult>;

/** Largest file uploaded to a knowledge source. */
export const KNOWLEDGE_FILE_MAX_BYTES = 20 * 1024 * 1024;

/** Why a file was not added (1.0.42): stable codes for clients. */
export const FileUploadCode = z.enum(["file_type", "file_empty", "file_unreadable", "file_too_large"]);
export type FileUploadCode = z.infer<typeof FileUploadCode>;

/** Result of uploading files to a source (one entry per file). */
export const FileUploadResult = z.object({
  results: z.array(
    z.object({
      name: z.string(),
      documentId: z.string().nullable(),
      title: z.string().nullable(),
      changed: z.boolean(),
      /** A message for people, when the file was not added. */
      error: z.string().nullable(),
      /** Why the file was not added; null when it was. */
      code: FileUploadCode.nullable().optional(),
      /** For `file_too_large`: the largest size accepted, in bytes. */
      limit: z.number().int().optional(),
      /**
       * For `file_too_large`, an HTML or Word file within the size but too large to read whole (1.0.47): the most
       * characters of HTML (scripts, styles, comments and noscript aside), elements and texts between tags that are
       * read.
       */
      pageLimits: z.object({ chars: z.number().int(), elements: z.number().int(), texts: z.number().int() }).optional(),
    }),
  ),
});
export type FileUploadResult = z.infer<typeof FileUploadResult>;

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
  /**
   * The first question line is still a visitor's words, as copied from Insights or a conversation (1.0.43): it is
   * not offered as a suggested question until a person rewrites it. Cleared when the first line is edited. Absent
   * from older servers: false.
   */
  questionFromVisitor: z.boolean().default(false),
  updatedBy: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type VerifiedAnswer = z.infer<typeof VerifiedAnswer>;

export const VERIFIED_QUESTION_MAX = 2000;
export const VERIFIED_ANSWER_MAX = 20_000;

export const VerifiedAnswerInput = z.object({
  /** Omit to add a new answer; set to replace an existing one. */
  id: Id.optional(),
  question: z.string().trim().min(1).max(VERIFIED_QUESTION_MAX),
  answer: z.string().trim().min(1).max(VERIFIED_ANSWER_MAX),
  /**
   * The question was copied from what a visitor wrote (Insights, a conversation): personal data in it
   * (e-mail addresses, tax codes, IBAN, VAT, card and phone numbers) is masked before saving.
   */
  fromVisitor: z.boolean().optional(),
  /**
   * Whether the first question line is a visitor's words (1.0.43; see VerifiedAnswer.questionFromVisitor). Omitted:
   * kept while the first line is unchanged, else set by `fromVisitor`.
   */
  questionFromVisitor: z.boolean().optional(),
});
export type VerifiedAnswerInput = z.infer<typeof VerifiedAnswerInput>;

/**
 * Bulk import (e.g. from a spreadsheet), saved whole or not at all. A row whose first question line
 * matches an existing answer (or an earlier row) replaces it. Rows that cannot be saved (no question,
 * no answer, too long) are left out and listed in `errors`; text with NUL or other control
 * characters (a binary file) refuses the whole request with 400 `file_binary`.
 */
export const VerifiedAnswerImport = z.object({
  items: z
    .array(
      z.object({
        question: z.string(),
        answer: z.string(),
        /** The row's line in the imported file, given back in `errors` (1.0.42). */
        line: z.number().int().min(1).optional(),
      }),
    )
    .min(1)
    .max(1000),
  /** The file line of items[0] when each row is one line (1.0.42): a row without `line` is then at firstLine + its index. */
  firstLine: z.number().int().min(1).optional(),
});
export type VerifiedAnswerImport = z.infer<typeof VerifiedAnswerImport>;

/** A row left out of an import: its index in `items`, its line in the file (when known), a stable code and a message. */
export const VerifiedAnswerImportError = z.object({
  index: z.number().int(),
  line: z.number().int().nullable(),
  code: z.enum(["question_missing", "answer_missing", "question_too_long", "answer_too_long"]),
  message: z.string(),
});
export type VerifiedAnswerImportError = z.infer<typeof VerifiedAnswerImportError>;

export const VerifiedAnswerImportResult = z.object({
  created: z.number().int(),
  updated: z.number().int(),
  unchanged: z.number().int(),
  /** Rows left out (1.0.42), each listed in `errors`. */
  skipped: z.number().int().optional(),
  errors: z.array(VerifiedAnswerImportError).optional(),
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

/** Where a model sends the data: `network` = a server on the operator's own network (or no model at all), `external` = an outside service. */
export const DataLocation = z.enum(["network", "external"]);
export type DataLocation = z.infer<typeof DataLocation>;

/**
 * Where a model or search provider processes the data (1.0.45): `eu` in a member state of the European Union,
 * `non_eu` outside it or possibly outside it (a global endpoint), `unknown` when its address does not say.
 * A default comes from the address (docs/configuration.md); the operator can correct it. Nothing is enforced by it yet.
 */
export const Region = z.enum(["eu", "non_eu", "unknown"]);
export type Region = z.infer<typeof Region>;

/** Member states of the European Union, as ISO 3166-1 alpha-2 codes (Greece is GR). */
export const EU_COUNTRIES: readonly string[] = ["AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK"];
/** True for the code of an EU member state (any case). */
export const isEuCountry = (code: string | null | undefined): boolean => !!code && EU_COUNTRIES.includes(code.toUpperCase());

/** ISO 3166-1 alpha-2 country codes (officially assigned). */
export const COUNTRY_CODES: readonly string[] = (
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN " +
  "CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM " +
  "HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK " +
  "ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI " +
  "VN VU WF WS YE YT ZA ZM ZW"
).split(" ");

export const ModelDeploymentInfo = z.object({
  id: z.string(),
  provider: z.string(),
  model: z.string(),
  available: z.boolean(),
  vision: z.boolean().optional(),
  /** Connected in the console (a model connection id); otherwise from the server's configuration. */
  connected: z.boolean().optional(),
  /** Judged from its address (a strict allowlist, docs/configuration.md), unless the operator says otherwise. */
  location: DataLocation.optional(),
  /** An outside service the operator trusts with the data of `private` assistants (a setting, not the address). */
  trustedPrivate: z.boolean().optional(),
  /** Where it processes the data: the operator's setting, else the default for its address (1.0.45). */
  region: Region.optional(),
});
export type ModelDeploymentInfo = z.infer<typeof ModelDeploymentInfo>;

/**
 * Something about an alias the console shows. `private_alias_missing`: no model of `private` can
 * answer (none is defined, or only the quotes-only mode), so its assistants answer with quotes only.
 * `private_model_dropped`: an outside model not trusted for private data is listed for `private` and
 * not used (`deployment`). `model_order_ignored`: the saved order leaves no model that can answer now,
 * so the usual order is used. `private_outside_only`: only trusted outside models answer `private` now.
 * `private_outside_first`: the saved order puts a trusted outside model before those on this network.
 * `alias_missing`: assistants use an alias nobody defines, or none of whose models can be called, so
 * the `standard` models answer them. `model_unreachable`: a console connection whose address this
 * server refuses (`deployment`), so it never answers; `fix` says what helps.
 */
export const ModelAliasProblem = z.object({
  code: z.enum(["private_alias_missing", "private_model_dropped", "model_order_ignored", "private_outside_only", "alias_missing", "private_outside_first", "model_unreachable"]),
  deployment: z.string().optional(),
  /** `model_unreachable` only. `outbound`: an address OUTBOUND_ALLOW_PRIVATE_NETWORKS=true would allow; `address`: one never called (a cloud metadata service), to change. */
  fix: z.enum(["outbound", "address"]).optional(),
});
export type ModelAliasProblem = z.infer<typeof ModelAliasProblem>;

/** A search model (embeddings or reranker) as one alias uses it. */
export const SearchModelInfo = z.object({
  id: z.string(),
  model: z.string(),
  location: DataLocation,
  trustedPrivate: z.boolean().optional(),
  /** False when it would send the text further than the alias's models do: search goes without it (keywords only, or no reranking). */
  used: z.boolean(),
  /** Where it processes the text: the server's setting (`EMBEDDINGS_REGION`, `RERANK_REGION`, `region`), else the default for its address (1.0.45). */
  region: Region.optional(),
});
export type SearchModelInfo = z.infer<typeof SearchModelInfo>;

export const ModelAliasInfo = z.object({
  alias: z.string(),
  /** In the order they are tried. */
  deployments: z.array(ModelDeploymentInfo),
  /** The server's deployments this tenant left out of the alias (model order). */
  unused: z.array(ModelDeploymentInfo).optional(),
  /** True when this tenant saved an order for the alias. */
  ordered: z.boolean().optional(),
  /** Models listed for `private` that are not used: outside this network and not trusted for private data. */
  dropped: z.array(ModelDeploymentInfo).optional(),
  problems: z.array(ModelAliasProblem).optional(),
  /** The search models of this server and whether this alias uses them. */
  search: z.object({ embeddings: SearchModelInfo.nullable(), reranker: SearchModelInfo.nullable() }).optional(),
  /**
   * Stands for the model that answers the alias first (the quotes-only mode when no language model can): it
   * changes when another model comes first, or the same connection calls another provider, address or model.
   * Quality-test runs record it, and the readiness check asks for a new run when it differs. Compare it before
   * and after a change; it means nothing else. null when nothing answers. Absent before 1.0.43.
   */
  firstModelKey: z.string().nullable().optional(),
});
export type ModelAliasInfo = z.infer<typeof ModelAliasInfo>;

/**
 * Which model answers an alias first, for one tenant. `order`: deployment ids to try first, in
 * this order; the others follow in their usual order, and the quotes-only mode stays last.
 * `unused`: server deployments left out of the alias (models connected in the console choose
 * their aliases themselves). Unknown ids are ignored.
 */
export const ModelOrderInput = z.object({
  order: z.array(z.string().min(1).max(200)).max(100),
  unused: z.array(z.string().min(1).max(200)).max(100).default([]),
});
export type ModelOrderInput = z.infer<typeof ModelOrderInput>;

export const ModelOrder = z.object({
  alias: z.string(),
  order: z.array(z.string()),
  unused: z.array(z.string()),
  updatedAt: Timestamp,
});
export type ModelOrder = z.infer<typeof ModelOrder>;

// ---------------------------------------------------------------------------
// Model connections: AI models a tenant's admins connect in the console
// ---------------------------------------------------------------------------

export const ModelProvider = z.enum(["anthropic", "openai-compatible"]);
export type ModelProvider = z.infer<typeof ModelProvider>;
export const ModelAliasName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "lowercase letters, digits, - and _, starting with a letter (max 32)");

/** Whether a model connection is near the end date an admin gave it (see ModelConnection.availableUntil). */
export const ModelAvailability = z.enum(["ok", "expiring", "expired"]);
export type ModelAvailability = z.infer<typeof ModelAvailability>;

/**
 * How a model's answers are marked as AI-generated in a machine-readable way (AI Act art. 50(2)), as the
 * admin or operator states it; the server checks nothing about any provider. The one list of methods: a new
 * one is one entry here (the console words known ids and shows others as they are). `marks: false` = not marked.
 */
export const OUTPUT_MARKINGS = [
  /** The model maker marks the output itself (for example Claude on Anthropic's API or Bedrock). */
  { id: "upstream", marks: true },
  /** vLLM's own watermark (`--watermark-config`, gumbel sampling), with a key kept by whoever runs the server. */
  { id: "vllm-gumbel", marks: true },
  /** Known not to be marked. */
  { id: "none", marks: false },
] as const satisfies readonly { id: string; marks: boolean }[];
export const OutputMarking = z.enum(OUTPUT_MARKINGS.map((m) => m.id) as [OutputMarkingId, ...OutputMarkingId[]]);
export type OutputMarkingId = (typeof OUTPUT_MARKINGS)[number]["id"];
/** True when a stated method marks the answers; false for `none`, not stated (null) and ids this version does not know. */
export const marksOutput = (id: string | null | undefined): boolean => OUTPUT_MARKINGS.some((m) => m.id === id && m.marks);
export const OutputMarkingList = z.object({ items: z.array(z.object({ id: z.string(), marks: z.boolean() })) });

/** A calendar day, YYYY-MM-DD. */
export const CalendarDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "a date such as 2027-06-30")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, "not a calendar date");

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
  /** Saved under another SECRET_KEY, so it cannot be read: enter it again (the model is left out meanwhile). Left out before 1.0.43. */
  apiKeyUnreadable: z.boolean().optional(),
  /** Aliases this model serves, before the server's own models for them. */
  aliases: z.array(z.string()),
  vision: z.boolean(),
  contextTokens: z.number().int().nullable(),
  enabled: z.boolean(),
  /**
   * An outside service trusted with the data of `private` assistants: a contracted provider your
   * data-protection officer accepted. Without it, a model outside this network cannot serve `private`.
   */
  trustedPrivate: z.boolean(),
  /**
   * Where it sends the data: by its address (docs/configuration.md); always `external` for Claude,
   * and for every connection while this server may not call private addresses.
   */
  location: DataLocation.optional(),
  /** Price per million input tokens, to estimate costs (any currency); null = not set. */
  inputPricePerMillion: z.number().nullable().optional(),
  /** Price per million output tokens, to estimate costs; null = not set. */
  outputPricePerMillion: z.number().nullable().optional(),
  /**
   * Last day the model or its key may be used (a model the provider retires, a key that expires); null = not set.
   * Absent before 1.0.43.
   */
  availableUntil: z.string().nullable().optional(),
  /**
   * `expiring`: `availableUntil` is within MODEL_EXPIRY_WARNING_DAYS; `expired`: it has passed; `ok` otherwise or
   * without a date. Only a warning: the model keeps being used. Absent before 1.0.43.
   */
  availability: ModelAvailability.optional(),
  /** Whole days from today (in the `tz` asked for, UTC by default) to `availableUntil`, negative once passed; null without a date. */
  daysLeft: z.number().int().nullable().optional(),
  /** How its answers are marked as AI-generated (an id of OUTPUT_MARKINGS); null = not stated. Absent before 1.0.43. */
  outputMarking: z.string().nullable().optional(),
  /** Where it processes the data: the admin's setting, else the default for its address (`regionAuto`). Absent before 1.0.45. */
  region: Region.optional(),
  /** True when `region` is the default for its address (no setting saved). Absent before 1.0.45. */
  regionAuto: z.boolean().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ModelConnection = z.infer<typeof ModelConnection>;

const PricePerMillion = z.number().min(0).max(1_000_000).nullable();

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
  /** Trusted with private data although outside this network (see ModelConnection). */
  trustedPrivate: z.boolean(),
  /** Optional; used only to estimate costs. */
  inputPricePerMillion: PricePerMillion,
  outputPricePerMillion: PricePerMillion,
  /** Optional last day of use (the model retires, the key expires): warnings start MODEL_EXPIRY_WARNING_DAYS before it. */
  availableUntil: CalendarDay.nullable(),
  /** How its answers are marked as AI-generated (an id of OUTPUT_MARKINGS); null = not stated. */
  outputMarking: OutputMarking.nullable(),
  /** Where it processes the data, when the default for its address is wrong; null = the default (1.0.45). A change of address or model sets it back to null, unless it sets another value too. */
  region: Region.nullable(),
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
  trustedPrivate: ModelConnectionFields.trustedPrivate.default(false),
  inputPricePerMillion: ModelConnectionFields.inputPricePerMillion.default(null),
  outputPricePerMillion: ModelConnectionFields.outputPricePerMillion.default(null),
  availableUntil: ModelConnectionFields.availableUntil.default(null),
  outputMarking: ModelConnectionFields.outputMarking.default(null),
  region: ModelConnectionFields.region.default(null),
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

/** Where a connection with these details would send the data, by the server's own rule (for forms). */
export const ModelLocationQuery = z.object({
  provider: ModelProvider,
  /** Any text: an address that is not a valid http(s) URL is outside. */
  baseUrl: z.string().max(2048).optional(),
  /** The model's name, for addresses where it decides the region (an AWS Bedrock inference profile such as `eu.` or `global.`). */
  model: z.string().max(200).optional(),
});
export type ModelLocationQuery = z.infer<typeof ModelLocationQuery>;

/**
 * The viewer's time zone (an IANA name such as Europe/Rome), in which the days to a model's end date are counted,
 * as the overview counts its days. Absent, or a zone the server does not know: UTC.
 */
const ViewerTimeZone = z.string().max(64).optional();
export const ModelConnectionListQuery = z.object({ tz: ViewerTimeZone });
export const ModelLocation = z.object({
  location: DataLocation,
  /** The default region for these details (what `regionAuto` gives once saved). Absent before 1.0.45. */
  region: Region.optional(),
});
export type ModelLocation = z.infer<typeof ModelLocation>;
export const ModelConnectionTestResult = z.object({
  ok: z.boolean(),
  /** The start of the model's reply to a one-line test prompt. */
  reply: z.string(),
  /** A short message for people (never the model server's own answer, which goes to the server logs). */
  error: z.string().nullable(),
  /** Why it failed (1.0.42): a stable code for clients; null when it worked. */
  code: z.enum(["auth_failed", "no_credit", "model_not_found", "rate_limited", "unreachable", "timeout", "bad_response", "upstream_error", "secret_unreadable", "too_large"]).nullable().optional(),
  /** The model server's HTTP status, when it answered with an error. */
  status: z.number().int().nullable().optional(),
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
  /** When a person last handed the conversation back to the assistant without closing it (1.0.42); a new request or a take-over clears it. */
  handoffReleasedAt: Timestamp.nullable().optional(),
  /** Since when the request has been waiting for a person (1.0.42): the last hand-back after it, else the request; null when not waiting. */
  waitingSince: Timestamp.nullable().optional(),
  /** The open request was recorded outside the operator hours (1.0.47): nobody could answer it then. Absent otherwise. */
  handoffOutsideHours: z.boolean().optional(),
  /** How the latest request ended, as the visitor's Conversation says it (1.0.47: also `expired` and `cancelled`); null while waiting, handled or none. */
  handoffEnded: z.enum(["resolved", "released", "expired", "cancelled"]).nullable().optional(),
  /** When the server ends the wait if nobody joins (1.0.47); null: not waiting, or no limit (outside hours, or asked before the upgrade). */
  handoffExpiresAt: Timestamp.nullable().optional(),
  /**
   * How long the visitor waited for the latest request that ended (1.0.47): until a person joined, or it ended at the
   * limit, was cancelled, closed or handed back; the webhooks' `waitedSeconds`. null while waiting, without a request,
   * and for a wait that ended before 1.0.47.
   */
  handoffWaitedSeconds: z.number().int().nullable().optional(),
  /**
   * When the visitor's latest wait for a person started (1.0.47), as the visitor's Conversation says it: the request,
   * or asking again after a hand-back, while `waitingSince` keeps the hand-back time for the queue. The wait's limit
   * counts from it. Kept after the wait ends (the visitor waits while `waitingSince` is set and `handoffEnded` is null);
   * null when nobody asked for a person.
   */
  handoffAskedAt: Timestamp.nullable().optional(),
  mode: z.enum(["assistant", "human"]).optional(),
  /** The person handling the conversation in `human` mode. */
  assignee: z.object({ id: Id.nullable(), name: z.string() }).nullable().optional(),
  /** When the visitor acknowledged the widget's privacy notice here (1.0.43); null = not asked or not given. */
  privacyAcknowledgedAt: Timestamp.nullable().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type AdminConversation = z.infer<typeof AdminConversation>;

/** Inbox filter: `waiting` = handoff requested, nobody has joined; `active` = a person is handling it; `resolved`. */
export const HandoffState = z.enum(["waiting", "active", "resolved", "any"]);
/** Conversation list order (1.0.42): `recent` = most recently active first; `waiting_oldest` = longest waiting first (with `handoff=waiting` only). */
export const ConversationSort = z.enum(["recent", "waiting_oldest"]);
export const AssignRequest = z.object({
  /**
   * Name shown to the visitor. Default: a console user's own name, else the assistant's
   * `handoff.agentName`, else a localized "Support team". An API key's label is never shown.
   */
  displayName: VisibleLine().min(1).max(80).optional(),
  /** Take over from another person. */
  force: z.boolean().default(false),
});
/** A reply the AI drafted for a person on the team to edit and send (nothing is sent or stored). */
export const AgentDraft = z.object({
  draft: z.string(),
  /** The documents the draft was written from. */
  sources: z.array(z.object({ title: z.string(), url: z.string().nullable() })),
  /** Parts in square brackets the person still has to fill in or remove: "[check: …]" notes, masked data such as "[email]". */
  toFill: z.array(z.string()),
});
export type AgentDraft = z.infer<typeof AgentDraft>;
export const DraftQuery = z.object({
  /** `true`: draft even though the team wrote last (a follow-up); otherwise that is a 409 `no_new_visitor_message`. */
  followUp: z.enum(["true", "false"]).optional(),
});

export const AgentReplyRequest = z.object({
  content: z.string().trim().min(1).max(8000).refine(isStorableText, because(STORABLE_TEXT_HINT, "text_unstorable")),
  /** As in AssignRequest; in a conversation an API key took over, the name it took over with. */
  displayName: VisibleLine().min(1).max(80).optional(),
});
export const ReleaseRequest = z.object({
  /** Mark the handoff as resolved (default) or put it back in the waiting queue. */
  resolve: z.boolean().default(true),
});

export const UsageSummary = z.object({
  /** Midnight UTC: the period is whole UTC days, today the last (1.0.45). */
  from: Timestamp,
  to: Timestamp,
  /** Answers and tokens from the usage ledger: answers whose conversation was deleted since still count. */
  runs: z.number().int(),
  /** Failures, feedback and first-token times: of the answers still stored. */
  failedRuns: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  feedbackUp: z.number().int(),
  feedbackDown: z.number().int(),
  p50FirstTokenMs: z.number().nullable(),
  p95FirstTokenMs: z.number().nullable(),
});
export type UsageSummary = z.infer<typeof UsageSummary>;

/** The time each row of a usage export covers, in the export's time zone. */
export const UsageBucket = z.enum(["hour", "day", "month"]);
export type UsageBucket = z.infer<typeof UsageBucket>;
/** What the rows of a usage export are split by: the whole organisation, or each assistant, widget or model connection. */
export const UsageGroup = z.enum(["organisation", "assistant", "widget", "connection"]);
export type UsageGroup = z.infer<typeof UsageGroup>;
/** The longest range one usage export covers, in days of its time zone, by bucket. */
export const USAGE_EXPORT_MAX_DAYS: Readonly<Record<UsageBucket, number>> = { hour: 31, day: 366, month: 366 };

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
/** A calendar day (its start in the export's time zone) or a moment with its offset, RFC 3339. */
const UsageTime = z
  .string()
  .max(40)
  .refine(
    (v) => (DAY_PATTERN.test(v) ? CalendarDay.safeParse(v).success : INSTANT_PATTERN.test(v) && !Number.isNaN(Date.parse(v))),
    because("a day such as 2026-11-01, or a moment with its offset such as 2026-11-01T00:00:00+01:00", "time"),
  );
/** True for a calendar day (YYYY-MM-DD), which a usage export reads in its time zone. */
export const isCalendarDay = (v: string): boolean => DAY_PATTERN.test(v);

export const UsageExportQuery = z.object({
  /** Start, included: a day (its midnight in `tz`) or a moment with its offset. */
  from: UsageTime,
  /** End, left out: a day (its midnight in `tz`, so `to=2026-12-01` ends with 30 November) or a moment. Default: now. */
  to: UsageTime.optional(),
  bucket: UsageBucket.default("day"),
  by: UsageGroup.default("organisation"),
  /** IANA time zone of the buckets and of `from` and `to` given as days, as for the overview; default UTC. */
  tz: z.string().max(64).refine(isTimeZone, because(TIME_ZONE_HINT, "time_zone")).default("UTC"),
  format: z.enum(["json", "csv"]).default("json"),
  /** CSV only: `semicolon` also writes decimals with a comma, as spreadsheets in Italian and many other languages expect. */
  separator: z.enum(["comma", "semicolon"]).default("comma"),
});
export type UsageExportQuery = z.infer<typeof UsageExportQuery>;

export const UsageExportRow = z.object({
  /** The bucket's start as a local label: `2026-10-25 02:00` (hour), `2026-10-25` (day), `2026-10` (month). */
  bucket: z.string(),
  /** Start and end of the bucket with the time zone's offset (an hour repeated when clocks go back has two rows). */
  bucketStart: Timestamp,
  bucketEnd: Timestamp,
  /** The tenant, assistant, widget or deployment id; null for runs no model answered (`by=connection`). */
  groupId: z.string().nullable(),
  groupName: z.string().nullable(),
  /** Conversations started in the bucket, those handed to a person, and those resolved by the assistant (as on the overview); null with `by=connection`. */
  conversations: z.number().int().nullable(),
  handoffs: z.number().int().nullable(),
  resolved: z.number().int().nullable(),
  /** Questions (runs) started in the bucket, and those that failed: stopped runs (a cancel, a paused widget) are not failures. */
  runs: z.number().int(),
  failedRuns: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  /** At the prices of the connected models (any currency); null when no connected model has a price. */
  estimatedCost: z.number().nullable(),
  /** Some tokens of the row ran on an outside model without a price, so the cost is too low. */
  costPartial: z.boolean(),
});
export type UsageExportRow = z.infer<typeof UsageExportRow>;

export const UsageExport = z.object({
  from: Timestamp,
  to: Timestamp,
  timeZone: z.string(),
  bucket: UsageBucket,
  by: UsageGroup,
  /** True when a connected model has a price, so `estimatedCost` is filled. */
  costEstimated: z.boolean(),
  /** Buckets and groups without activity are left out; oldest bucket first. */
  items: z.array(UsageExportRow),
});
export type UsageExport = z.infer<typeof UsageExport>;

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
  /** Saved under another SECRET_KEY, so they cannot be read: enter them again. Left out before 1.0.43. */
  headersUnreadable: z.boolean().optional(),
  /** Ask the visitor to approve each call (use for anything that changes data). */
  confirm: z.boolean(),
  /** Only offer this action to signed-in users, and forward their identity in `GA-User-*` headers. */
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
  /**
   * Why it was not called: `secret_unreadable` (1.0.43), its saved headers cannot be read; `placeholder_in_host`
   * (1.0.45), its address takes its scheme, host or port from the arguments (saved before that was refused);
   * `secret_origin_changed` (1.0.45), the arguments would take its saved headers to another site.
   */
  code: z.enum(["secret_unreadable", "placeholder_in_host", "secret_origin_changed"]).optional(),
});

// ---------------------------------------------------------------------------
// MCP servers: remote Model Context Protocol servers whose tools assistants can use
// ---------------------------------------------------------------------------

/**
 * The hints of an MCP tool's `annotations` that are kept (1.0.45); other keys are dropped. They come from the
 * server and are not trusted: shown to people, never acted on.
 */
export const McpToolAnnotations = z.object({
  title: z.string().optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});
export type McpToolAnnotations = z.infer<typeof McpToolAnnotations>;

/** Whether a person approved a tool as the server lists it now (1.0.45). */
export const McpToolApprovalState = z.enum(["approved", "new", "changed"]);

/** A tool advertised by a remote MCP server (cached at the last refresh). */
export const McpRemoteTool = z.object({
  name: z.string(),
  title: z.string().nullable(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  /** The server marks it read-only (`readOnlyHint`). Not trusted (1.0.45): the tool still asks the visitor unless a person approved it to run without asking. */
  readOnly: z.boolean(),
  /** The server's hints (1.0.45). Left out in a list cached before 1.0.45. */
  annotations: McpToolAnnotations.optional(),
  /**
   * `sha256:<hex>` of the tool's definition: name, title, description, input schema and annotations (1.0.45;
   * the format is in docs/mcp.md, "Tool digests"). Send it to approve the tool as shown.
   */
  digest: z.string().optional(),
  /**
   * In answers (1.0.45): `approved` as a person approved it; `new` never approved, and `changed` since its approval:
   * both are off (the model does not see them) until a person approves them as listed now.
   */
  approval: McpToolApprovalState.optional(),
  /**
   * In answers, only for a tool in use (approved as listed now, allowed, the server enabled): whether each call asks
   * the visitor first, that is both the server's `confirm` and the approval's (1.0.45).
   */
  confirm: z.boolean().optional(),
  /**
   * What the refresh noticed in the server's listing (1.0.45), left out when nothing: `hidden_characters`, invisible
   * characters (Unicode category Cf, and since 1.0.46 the other default-ignorable code points such as variation
   * selectors) were removed from its texts, or (1.0.46) line and paragraph separators made line feeds; `duplicate_name`,
   * the server listed other tools with this name and only the first is kept; `schema_unchecked`, its input schema uses
   * JSON Schema features this server cannot check, so arguments reach the server unchecked.
   */
  warnings: z.array(z.enum(["hidden_characters", "duplicate_name", "schema_unchecked"])).optional(),
});
export type McpRemoteTool = z.infer<typeof McpRemoteTool>;

/** A tool as a person approved it: what the model sees (1.0.45). */
export const McpApprovedTool = z.object({
  name: z.string(),
  title: z.string().nullable(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: McpToolAnnotations,
  /**
   * The digest approved. null for a tool recorded at the upgrade to 1.0.45, or approved from a list cached before it:
   * that one is compared by title, description, input schema and read-only hint.
   */
  digest: z.string().nullable(),
  /** Ask the visitor before each call (when the server asks at all, `confirm`). Off only where a person chose so, such as a tool that only reads. */
  confirm: z.boolean(),
  approvedAt: Timestamp,
  /** Who approved it; null when recorded at the upgrade to 1.0.45. */
  approvedBy: z.string().nullable(),
});
export type McpApprovedTool = z.infer<typeof McpApprovedTool>;

/** One tool of a server, as listed now and as approved (1.0.45). */
export const McpToolStatus = z.object({
  name: z.string(),
  /** `removed`: approved, but the server no longer lists it (the model does not see it). */
  state: z.enum(["approved", "new", "changed", "removed"]),
  /** As the server listed it at the last refresh; null when it no longer lists it. */
  current: McpRemoteTool.nullable(),
  /** As approved; null until a person approves it. */
  approved: McpApprovedTool.nullable(),
  /** What differs between the two (for `changed`). */
  changes: z.array(z.enum(["title", "description", "inputSchema", "annotations"])),
  /** In the server's `allowedTools`, or the server has no such list. */
  allowed: z.boolean(),
  /** The model can use it now: approved as listed now (not changed), allowed, and the server enabled. */
  inUse: z.boolean(),
});
export type McpToolStatus = z.infer<typeof McpToolStatus>;

export const McpToolReview = z.object({
  /** The caller may approve: a person signed in to the console with `config:write` (Owner, Admin). */
  canApprove: z.boolean(),
  /** Why not: `person_only` for an API key, `permission` for the role. null when the caller may. */
  approveBlocked: z.enum(["person_only", "permission"]).nullable(),
  /** The most tools one approval may name: approve more in several requests. */
  maxPerApproval: z.number().int(),
  tools: z.array(McpToolStatus),
});
export type McpToolReview = z.infer<typeof McpToolReview>;

/** The most tools one approval may name. */
export const MCP_APPROVE_MAX = 200;

export const McpToolApprovalInput = z.object({
  tools: z
    .array(
      z.object({
        /** Exact tool name: an approval never covers another tool, one added later included. */
        name: z.string().min(1).max(128),
        /** The tool's `digest` as shown: when it changed since, nothing is approved (409, `reason: changed`). */
        digest: z.string().min(1).max(100),
        /** Ask the visitor before each call. Default on; off only for a tool a person judged safe to run unasked, such as one that only reads. */
        confirm: z.boolean().default(true),
      }),
    )
    .min(1)
    .max(MCP_APPROVE_MAX)
    .refine((t) => new Set(t.map((x) => x.name)).size === t.length, because("each tool once", "tools_repeated")),
});
export type McpToolApprovalInput = z.infer<typeof McpToolApprovalInput>;

export const McpServer = z.object({
  id: Id,
  /** Short slug; the model sees tools as `<name>__<tool>`. */
  name: z.string(),
  title: z.string(),
  /** Streamable HTTP endpoint. */
  url: z.string(),
  /** Header names configured (values are write-only and stored encrypted). */
  headerNames: z.array(z.string()),
  /** Saved under another SECRET_KEY, so they cannot be read: enter them again. Left out before 1.0.43. */
  headersUnreadable: z.boolean().optional(),
  /** Ask the visitor before calls. Since 1.0.45 each approved tool has its own setting too (`McpApprovedTool.confirm`), and a call asks when both do. */
  confirm: z.boolean(),
  /** Only offer these tools to signed-in users. */
  requireUser: z.boolean(),
  /** Tool names to expose; null = all. Since 1.0.45 a tool is exposed only once a person approves it, too. */
  allowedTools: z.array(z.string()).nullable(),
  enabled: z.boolean(),
  tools: z.array(McpRemoteTool),
  /** Tools listed now and allowed that wait for a person's approval, new or changed (1.0.45). */
  pendingTools: z.number().int().optional(),
  protocolVersion: z.string().nullable(),
  serverName: z.string().nullable(),
  lastError: z.string().nullable(),
  /** Why the last connection failed (1.0.42), with `lastError`; null when it worked. */
  lastErrorCode: z.enum(["unreachable", "timeout", "http_error", "tls", "blocked_address", "bad_response", "secret_unreadable"]).nullable().optional(),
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
  /** A request for a person waited `waitMinutes` without anyone joining: the server ended it (1.0.47). */
  "handoff.expired",
  /** The visitor cancelled a waiting request for a person (1.0.47). */
  "handoff.cancelled",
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
  /** Saved under another SECRET_KEY, so it cannot be read: rotate it. Left out before 1.0.43. */
  secretUnreadable: z.boolean().optional(),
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
  name: VisibleLine().min(1).max(100),
  scopes: z.array(ApiKeyScope).min(1).default(["admin"]),
  access: z.array(AccessTag).min(1).max(50).default(["public"]),
});
export const CreatedApiKey = z.object({ apiKey: ApiKey, key: z.string() });
/** Rename a key; its secret, scope and access stay the same. */
export const ApiKeyPatch = z.object({ name: VisibleLine().min(1).max(100) });

// ---------------------------------------------------------------------------
// Tenant settings and insights
// ---------------------------------------------------------------------------

/** Largest console logo, after decoding. */
export const BRAND_LOGO_MAX_BYTES = 200 * 1024;
/** One line of visible text (see VisibleLine). */
const BrandText = (max: number) => VisibleLine().min(1).max(max);

/**
 * A contact that looks like a link must be safe to open: https:// or mailto: (or a bare e-mail address).
 * Any other text (an office, a phone extension) is kept as plain text.
 */
export function isSafeContact(value: string): boolean {
  if (/\s/.test(value)) return true;
  if (/^mailto:/i.test(value)) return /^mailto:[^\s@/?#]+@[^\s@/?#]+\.[^\s@/?#]+$/i.test(value);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^(javascript|vbscript|data|file|blob):/i.test(value)) return true;
  return /^https:\/\//i.test(value) && isWebUrl(value);
}

/**
 * How the admin console looks for one organization (tenant). null = the product default.
 * The logo is a PNG, JPEG or WebP data URL (no SVG, which can carry scripts); the server also checks its bytes.
 */
export const ConsoleBrand = z.object({
  /** Replaces the product name in the menu, the sign-in page and the browser tab. */
  name: BrandText(60).nullable(),
  /** Line under the name. null = a localized "Admin console". */
  subtitle: BrandText(60).nullable(),
  /** Logo or icon, also used as the browser tab icon. */
  logo: z
    .string()
    .max(Math.ceil(BRAND_LOGO_MAX_BYTES / 3) * 4 + 32)
    .refine((v) => /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v), because("must be a PNG, JPEG or WebP image as a base64 data URL", "logo_type"))
    .nullable(),
  /** Accent colour of buttons, links and highlights; dark-mode and text colours are derived from it. */
  accentColor: z
    .string()
    .overwrite((v) => v.trim().toLowerCase())
    .regex(/^#[0-9a-f]{6}$/, "must be a colour like #1a5fb4")
    .nullable(),
  /** Whom to ask for help, e.g. "IT help desk, ext. 1234", an e-mail address or an https:// page. */
  supportContact: BrandText(120).refine(isSafeContact, because("a link must be an https:// address or an e-mail address", "contact_scheme")).nullable(),
});
export type ConsoleBrand = z.infer<typeof ConsoleBrand>;
/** Fields left out stay as they are; null resets one to the default. */
export const ConsoleBrandPatch = ConsoleBrand.partial();
/**
 * The sign-in page's brand (GET /auth/brand): `logoUrl` is the logo's address (GET /auth/brand/logo, with a
 * version that changes with the image), null without a logo. `logo` repeats the image inline for consoles
 * that do not read `logoUrl` yet; it will be removed.
 */
export const SignInBrand = ConsoleBrand.extend({
  logoUrl: z.string().nullable(),
  /** The installation's language (DEFAULT_LANGUAGE, 1.0.43): the console's language when neither a saved choice nor the browser gives one it has. */
  language: z.string().optional(),
});
export type SignInBrand = z.infer<typeof SignInBrand>;

/** What a new widget or assistant starts with on this installation (GET /v1/admin/defaults, 1.0.43). */
export const AdminDefaults = z.object({
  /** The installation's language (DEFAULT_LANGUAGE): new widgets speak it, and new assistants' main texts are in it. */
  language: z.string(),
  /** The languages the widget has an interface for, each by its own name ("Italiano"): the choices for a widget and for versions. */
  languages: z.array(z.object({ code: z.string(), name: z.string() })),
  /** The texts a new assistant starts with, in `language`. */
  assistant: z.object({ greeting: z.string(), disclaimer: z.string() }),
  /**
   * Refusal and handoff messages that reach each visitor in their language by themselves (the built-in ones in any
   * language and earlier wording, and the templates'): an assistant whose message is one of them needs no version of it.
   */
  selfTranslating: z.object({ refusal: z.array(z.string()), handoff: z.array(z.string()) }),
  /**
   * For each form of address, the languages whose built-in visitor texts change when an assistant uses it (1.0.47):
   * those with their own version of the texts in that form. Answers follow the form in every language.
   */
  address: z.object({ formal: z.array(z.string()), informal: z.array(z.string()) }),
});
export type AdminDefaults = z.infer<typeof AdminDefaults>;

export const TenantSettings = z.object({
  /**
   * Conversations untouched for this many days are deleted permanently. null = the server default
   * (`serverDefaults.retentionDays`; kept forever when that is null too).
   * Only owners change it: a PATCH by another role that sends a different value is refused (`owner_only`).
   */
  retentionDays: z.number().int().min(1).max(3650).nullable(),
  /** Daily model-token budget of each widget without its own budget (each widget counts separately). null = server default. */
  dailyTokenBudget: z.number().int().positive().nullable(),
  /** Analyse the last 7 days every week and send the `insights.digest` webhook. */
  weeklyDigest: z.boolean(),
  /** Read-only: the server's defaults, used when the values above are null. null = none (keep forever, no daily limit). */
  serverDefaults: z.object({ retentionDays: z.number().int().nullable(), dailyTokenBudget: z.number().int().nullable() }).optional(),
  /** How the admin console looks: name, logo, accent colour, support contact. */
  brand: ConsoleBrand,
  /**
   * People of this organization may sign in with a password of the console's own (1.0.44). Only owners change it
   * (`owner_only`, action `settings.local-passwords`); turning it off needs single sign-on enabled with an owner linked to it.
   */
  localPasswords: z.boolean().optional(),
});
export type TenantSettings = z.infer<typeof TenantSettings>;
export const TenantSettingsPatch = TenantSettings.omit({ serverDefaults: true })
  .extend({
    brand: ConsoleBrandPatch,
    localPasswords: z.boolean(),
    /** With `localPasswords: true`: keep the passwords people had before; without it they are cleared and people get a new link. */
    keepPasswords: z.boolean(),
  })
  .partial();

// ---------------------------------------------------------------------------
// Vendor settings: who supplies and runs this installation (one set per installation)
// ---------------------------------------------------------------------------

/** A security contact for security.txt (RFC 9116): an e-mail address (optionally `mailto:`) or an https:// page. */
export const isSecurityContact = (value: string): boolean =>
  /^(?:mailto:)?[^\s@/?#:]+@[^\s@/?#]+\.[^\s@/?#]+$/i.test(value) || (/^https:\/\/\S+$/i.test(value) && isWebUrl(value));

/**
 * The vendor's identity and commitments, for the documents a data-protection officer or a tender asks for
 * (1.0.45). Empty by default: documents show what is missing. null = not set.
 */
export const VendorSettings = z.object({
  /** The company's legal name. */
  legalName: z.string().nullable(),
  /** Its registered address, on one line. */
  address: z.string().nullable(),
  /** The data-protection officer's or privacy contact: a name, an e-mail address or a page. */
  privacyContact: z.string().nullable(),
  /** Where to report a vulnerability (security.txt `Contact`): an e-mail address or an https:// page. */
  securityContact: z.string().nullable(),
  /** How long each version receives security updates after its release, in months. */
  supportPeriodMonths: z.number().int().nullable(),
  /** Who hosts the installation (a cloud provider, a data centre, the customer itself). */
  hostingProvider: z.string().nullable(),
  /** The country the installation runs in (ISO 3166-1 alpha-2): models on its network count as `eu` only in an EU member state. */
  hostingCountry: z.string().nullable(),
});
export type VendorSettings = z.infer<typeof VendorSettings>;

/** Fields left out stay as they are; null clears one. */
export const VendorSettingsPatch = z
  .object({
    legalName: VisibleLine().min(1).max(200).nullable(),
    address: VisibleLine().min(1).max(500).nullable(),
    privacyContact: VisibleLine().min(1).max(300).refine(isSafeContact, because("a link must be an https:// address or an e-mail address", "contact_scheme")).nullable(),
    securityContact: OneLine().min(1).max(300).refine(isSecurityContact, because("must be an e-mail address or an https:// address", "contact_scheme")).nullable(),
    supportPeriodMonths: z.number().int().min(1).max(600).nullable(),
    hostingProvider: VisibleLine().min(1).max(200).nullable(),
    hostingCountry: z
      .string()
      .trim()
      .toUpperCase()
      .refine((v) => COUNTRY_CODES.includes(v), because("must be an ISO 3166-1 country code such as IT", "country"))
      .nullable(),
  })
  .partial();
export type VendorSettingsPatch = z.infer<typeof VendorSettingsPatch>;

export const VendorSettingsView = z.object({
  vendor: VendorSettings,
  /** False when this caller cannot change them here: the operator manages them (PATCH /v1/platform/vendor), with the platform API on or more than one tenant. */
  editable: z.boolean(),
  /** The hosting country is an EU member state; null without a country. */
  hostingInEu: z.boolean().nullable(),
  updatedAt: Timestamp.nullable(),
  /** Who saved them last, as the console names people (or "platform operator"); null when a person of another tenant did. */
  updatedBy: z.string().nullable(),
  /** The country codes the server accepts, with whether each is in the EU, for a form to offer. */
  countries: z.array(z.object({ code: z.string(), eu: z.boolean() })),
});
export type VendorSettingsView = z.infer<typeof VendorSettingsView>;

const CountedQuestion = z.object({ question: z.string(), count: z.number().int(), lastAskedAt: Timestamp });

export const Insights = z.object({
  from: Timestamp,
  to: Timestamp,
  conversations: z.number().int(),
  questions: z.number().int(),
  /** Questions without an answer: retrieval found nothing, or (from 1.0.46) an answer only from the sources searched again and cites none. */
  unanswered: z.number().int(),
  handoffs: z.number().int(),
  feedbackUp: z.number().int(),
  feedbackDown: z.number().int(),
  /** Share of rated answers that were rated up (0..1), null without ratings. */
  satisfaction: z.number().nullable(),
  topQuestions: z.array(CountedQuestion),
  /** Questions without an answer (as `unanswered`), most frequent first: write or fix these docs first. */
  knowledgeGaps: z.array(CountedQuestion),
  /** Answers rated down, most recent first. */
  downvoted: z.array(z.object({ conversationId: Id, messageId: Id, question: z.string(), answer: z.string(), comment: z.string().nullable(), createdAt: Timestamp })),
  tools: z.array(z.object({ name: z.string(), calls: z.number().int(), errors: z.number().int() })),
  /** Questions refused or answers replaced by guardrails, by rule. */
  guardrails: z.array(z.object({ kind: GuardrailKind, count: z.number().int() })),
  /**
   * Conversations the assistant resolved on its own: it answered, nobody asked for a person,
   * no answer was rated down and the last question got an answer (see `unanswered`). Absent before 1.0.12.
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
      /** The last question went without an answer (as `unanswered`). */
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
  /**
   * The caller may not read conversations: the lists that quote visitors (`topQuestions`, `knowledgeGaps`,
   * `downvoted`, `searches.gaps`) are empty. Counts are complete. Absent otherwise and before 1.0.43.
   */
  quotesWithheld: z.literal(true).optional(),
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
  /** Questions without an answer: retrieval found nothing, or (from 1.0.46) an answer only from the sources searched again and cites none. */
  unanswered: z.number().int(),
  handoffs: z.number().int(),
  feedbackUp: z.number().int(),
  feedbackDown: z.number().int(),
});
export type OverviewPeriod = z.infer<typeof OverviewPeriod>;

/** A model connection near or past the end date an admin gave it. */
export const ExpiringModel = z.object({
  id: Id,
  name: z.string(),
  model: z.string(),
  availableUntil: z.string(),
  daysLeft: z.number().int(),
  availability: ModelAvailability,
});
export type ExpiringModel = z.infer<typeof ExpiringModel>;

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
    /** Distinct questions without an answer (as Insights' `unanswered`). */
    knowledgeGaps: z.number().int(),
    /** Answers rated not helpful. */
    downvoted: z.number().int(),
    /** Answers that failed with an error. */
    failedAnswers: z.number().int(),
    /** Knowledge sources whose last sync failed. */
    failedSources: z.array(z.object({ id: Id, name: z.string(), error: z.string().nullable() })),
    /** Enabled MCP servers whose last connection failed. */
    failedMcpServers: z.array(z.object({ id: Id, name: z.string(), error: z.string().nullable() })),
    /**
     * Enabled model connections whose `availableUntil` is within MODEL_EXPIRY_WARNING_DAYS or has passed,
     * soonest first. Absent before 1.0.43.
     */
    expiringModels: z.array(ExpiringModel).optional(),
    /** Widgets paused now, longest paused first: since when, by whom, and what visitors see. Absent before 1.0.45. */
    pausedWidgets: z.array(z.object({ id: Id, name: z.string(), pausedAt: Timestamp, pausedBy: z.string().nullable(), mode: PauseMode })).optional(),
  }),
});
export type Overview = z.infer<typeof Overview>;

// ---------------------------------------------------------------------------
// Capacity and forecast: whether the service is healthy, and what needs attention soon
// ---------------------------------------------------------------------------

/** Who wrote an answer: a cloud model, a model server on a private network, the built-in quotes-only mode, or a deployment no longer configured. */
export const ModelKind = z.enum(["cloud", "local", "extractive", "other"]);
export type ModelKind = z.infer<typeof ModelKind>;

/** Stable alert codes; the console turns code and params into plain words. Parameters per code: docs/operations.md. */
export const CapacityAlertCode = z.enum([
  "model_fallbacks",
  "failed_answers",
  "slow_first_token",
  "budget_used_up",
  "budget_runs_out_today",
  "budget_average_high",
  "budget_trend",
  "storage_high",
  "source_sync_failed",
  "source_sync_partial",
  "source_list_refused",
  "search_keyword_only",
  "vector_index_invalid",
  "private_alias_missing",
  "private_model_dropped",
  "model_order_ignored",
  "origin_public_suffix",
  "alias_missing",
  "private_outside_only",
  "private_outside_first",
  "model_unreachable",
  "secret_unreadable",
]);
export type CapacityAlertCode = z.infer<typeof CapacityAlertCode>;

export const CapacityAlert = z.object({
  code: CapacityAlertCode,
  /** `critical`: visitors are affected now; `warning`: it will need attention soon. */
  severity: z.enum(["critical", "warning"]),
  /** Values for the message (numbers, names, ISO times); which ones depends on the code. */
  params: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  /** What the alert is about, when it is one thing. */
  target: z.object({ type: z.enum(["widget", "source", "deployment", "alias"]), id: z.string(), name: z.string() }).nullable(),
});
export type CapacityAlert = z.infer<typeof CapacityAlert>;

const Count = z.number().int();

export const CapacityPeriod = z.object({
  from: Timestamp,
  to: Timestamp,
  /** Questions the assistant answered or tried to. */
  answers: Count,
  failed: Count,
  inputTokens: Count,
  outputTokens: Count,
  /** Answers where a model failed before its first word and the next one took over. */
  failovers: Count,
  /**
   * Failovers of helper calls (search query rewrite, safety check, follow-up suggestions, handoff summary):
   * the answer itself was not affected. Not counted in `failovers`.
   */
  helperFailovers: Count,
  /** Answers in the quotes-only mode because no language model could answer. */
  extractiveNoModel: Count,
  /** Answers in the quotes-only mode because the daily token budget was used up. */
  extractiveBudget: Count,
  /** Answers by the kind of model that wrote them. */
  byKind: z.object({ cloud: Count, local: Count, extractive: Count, other: Count }),
  p50FirstTokenMs: z.number().nullable(),
  p95FirstTokenMs: z.number().nullable(),
  /** Estimated model cost; null when no connected model has a price. */
  cost: z.number().nullable(),
});
export type CapacityPeriod = z.infer<typeof CapacityPeriod>;

export const CapacityDeployment = z.object({
  /** A console connection's id or a deployment id from the server's configuration. */
  id: z.string(),
  /** The connection's name, else the deployment id. */
  name: z.string(),
  model: z.string().nullable(),
  kind: ModelKind,
  /** Connected in the console (else from the server's configuration). */
  connected: z.boolean(),
  answers: Count,
  failed: Count,
  /** Times it failed before its first word of an answer and another deployment took over. */
  failedOver: Count,
  /** The same for helper calls (see CapacityPeriod.helperFailovers). */
  helperFailedOver: Count,
  /** Tokens of the answers it wrote and of the helper calls it served. */
  inputTokens: Count,
  outputTokens: Count,
  p95FirstTokenMs: z.number().nullable(),
  cost: z.number().nullable(),
});
export type CapacityDeployment = z.infer<typeof CapacityDeployment>;

/** One widget's daily token budget (counted per UTC day) and where it is heading. */
export const CapacityBudget = z.object({
  widgetId: Id,
  widgetName: z.string(),
  /** Tokens per UTC day; null = unlimited. */
  budget: Count.nullable(),
  budgetFrom: z.enum(["widget", "tenant", "server"]),
  usedToday: Count,
  usedUp: z.boolean(),
  /** Next midnight UTC, when the budget starts again. */
  resetsAt: Timestamp,
  /** At today's pace, when the budget runs out; null when it lasts until `resetsAt`, is used up or is unlimited. */
  runsOutAt: Timestamp.nullable(),
  /** Average tokens per day over the 7 complete UTC days before today. */
  averageDaily: z.number(),
  /** `averageDaily` / `budget`; null when unlimited. */
  averageShare: z.number().nullable(),
  /** When daily use is growing: in how many days, on that trend, one day's use reaches the budget; null otherwise. */
  daysToBudget: Count.nullable(),
});
export type CapacityBudget = z.infer<typeof CapacityBudget>;

/** Health and forecast for the console's overview: what answered, how fast, budgets, storage, cost and alerts. */
export const CapacityReport = z.object({
  current: CapacityPeriod,
  /** The period of the same length just before `current`. */
  previous: CapacityPeriod,
  /** One entry per calendar day of `current` (in the requested time zone), oldest first. */
  daily: z.array(
    z.object({
      date: z.string(),
      answers: Count,
      failed: Count,
      inputTokens: Count,
      outputTokens: Count,
      failovers: Count,
      /** Answers in the quotes-only mode, for any reason. */
      extractive: Count,
      cost: z.number().nullable(),
    }),
  ),
  /** Deployments that answered, failed over or served helper calls in `current`, most answers first. */
  deployments: z.array(CapacityDeployment),
  budgets: z.array(CapacityBudget),
  storage: z.object({
    attachmentBytes: Count,
    /** UPLOAD_STORAGE_PER_TENANT; null when there is no cap. */
    attachmentCap: Count.nullable(),
    sources: Count,
    documents: Count,
    chunks: Count,
  }),
  /** Estimate from the prices of connected models; null when none has a price. */
  cost: z
    .object({
      period: z.number(),
      previousPeriod: z.number(),
      /** Average per day over `current`. */
      dailyAverage: z.number(),
      /** `dailyAverage` × 30. */
      next30Days: z.number(),
      /** Some answers came from cloud models without a price, so the estimate is too low. */
      partial: z.boolean(),
    })
    .nullable(),
  /** Most urgent first. */
  alerts: z.array(CapacityAlert),
});
export type CapacityReport = z.infer<typeof CapacityReport>;

/** A group of similar visitor questions, with how well the assistant handled them. */
export const QuestionTopic = z.object({
  name: z.string(),
  /** Questions asked (repeats included). */
  questions: z.number().int(),
  conversations: z.number().int(),
  /** Questions without an answer (as Insights' `unanswered`). */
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
  /** Has questions asked under `private`: the digest webhook gives only its counts (no name, examples or suggestion). */
  private: z.literal(true).optional(),
  /**
   * How the name was made: by a language model, or as the group's most frequent question (grouped by
   * shared words). Absent in analyses made before 1.0.43.
   */
  namedBy: z.enum(["model", "question"]).optional(),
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
      /**
       * Distinct questions no model may see (from `private` assistants, beyond every model that could
       * group them): grouped by shared words here, with no suggestion. Absent = none.
       */
      leftOutQuestions: z.number().int().optional(),
    })
    .nullable(),
  error: z.string().nullable(),
  createdAt: Timestamp,
  completedAt: Timestamp.nullable(),
  /**
   * The caller may not read conversations: each topic's `examples` (visitors' questions) is empty; a topic
   * not named by a model (`namedBy` other than `model`, or absent) has an empty `name` and no `suggestion`;
   * `error` is null. Absent otherwise.
   */
  quotesWithheld: z.literal(true).optional(),
});
export type TopicReport = z.infer<typeof TopicReport>;
/** The longest period an Insights report reads, in days. */
export const TOPIC_REPORT_MAX_DAYS = 90;
export const TopicReportRequest = z.object({
  days: z.number().int().min(1).max(TOPIC_REPORT_MAX_DAYS).default(30),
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
 * - `owner`: everything, including managing other owners and the owner-only actions
 *   (changing the retention period, deleting an assistant or a widget, changing or removing the
 *   single sign-on provider).
 * - `admin`: everything except managing owners and the owner-only actions.
 * - `editor`: maintain knowledge; read configuration, conversations and analytics.
 * - `analyst`: read configuration, conversations (and export them) and analytics.
 * - `agent`: read conversations and take over handed-off chats.
 * - `viewer`: statistics only: read configuration and analytics, without the lists that quote visitors.
 */
export const Role = z.enum(["owner", "admin", "editor", "analyst", "agent", "viewer"]);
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
  viewer: ["config:read", "analytics:read"],
};

/**
 * Actions only owners may take, named like audit actions. A refusal is `403 forbidden` with
 * `details: { role, reason: "owner_only", action }`.
 */
export const OwnerAction = z.enum([
  "settings.retention",
  "assistants.delete",
  "widgets.delete",
  "keys.admin",
  "sso.issuer",
  "sso.disable",
  "sso.settings",
  "settings.local-passwords",
  "users.sign-in-reset",
]);
export type OwnerAction = z.infer<typeof OwnerAction>;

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
  /** Has a password of the console's own (1.0.44; left out before). */
  password: z.boolean().optional(),
  /** Linked to the organization's single sign-on (has signed in with it). */
  sso: z.boolean().optional(),
  /** Second factors for password sign-ins; recovery codes are not listed (they are a way back in). */
  secondFactors: z.array(z.enum(["totp", "passkey"])).optional(),
  /**
   * An owner or admin without a second factor must set one up at the next password sign-in from then on
   * (promoted less than 7 days ago); null: at once, or not needed.
   */
  secondFactorDueAt: Timestamp.nullable().optional(),
  /** Password sign-in attempts are held off from some address, or slowed for everyone (Unlock clears it). */
  signInHeld: z.boolean().optional(),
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
  /** How the console looks for the caller's organization (every role sees it). */
  brand: ConsoleBrand,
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
  /** Saved under another SECRET_KEY, so it cannot be read: enter it again. Left out before 1.0.43. */
  clientSecretUnreadable: z.boolean().optional(),
  /** Only these e-mail domains may sign in; empty = any domain (invited users only, unless auto-provisioning). */
  allowedDomains: z.array(z.string()),
  /** Create users on first sign-in with this role; null = invited users only. */
  autoProvisionRole: Role.nullable(),
  /** Register this redirect URI with the identity provider. */
  redirectUri: z.string(),
  updatedAt: Timestamp.nullable(),
  /**
   * When setting it up turned the organization's passwords off (once per set-up, when an enabled owner first signed in
   * with it); null: not yet. Left out before 1.0.44.
   */
  passwordsOffAt: Timestamp.nullable().optional(),
  /**
   * It is enabled and an enabled owner has signed in with it since its issuer, client, secret or e-mail domains last
   * changed (needed to turn passwords off). Left out before 1.0.44.
   */
  ownerLinked: z.boolean().optional(),
});
export type SsoConfig = z.infer<typeof SsoConfig>;
/**
 * Only owners change any of these (another role may send the saved values unchanged): a wrong client,
 * secret or e-mail domain locks everyone out of signing in with single sign-on.
 */
export const SsoConfigInput = z.object({
  /** Switching it off (`sso.disable`) locks out people who sign in only through it. */
  enabled: z.boolean().default(true),
  /** Changing it (`sso.issuer`): who controls the provider can sign in as any invited person. */
  issuer: HttpUrl,
  clientId: z.string().min(1).max(500),
  /** Omit to keep the stored secret. */
  clientSecret: z.string().min(1).max(2000).optional(),
  allowedDomains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, "a domain like example.com")).max(50).default([]),
  autoProvisionRole: Role.exclude(["owner"]).nullable().default(null),
});

export const ConsoleLogin = z.object({ token: z.string(), expiresAt: Timestamp, user: ConsoleUser });

// ---------------------------------------------------------------------------
// Console accounts (1.0.44): passwords, second factor, set-password links.
// Failures carry `details.reason`: sign_in_failed, account_disabled (1.0.46: the password is right, the account
// disabled), tenant_required, password_rule (+ `rule`), link_invalid, pending_expired, code_wrong, passwords_off,
// no_password.
// ---------------------------------------------------------------------------

/** GET /auth/methods: how people can sign in to the console on this server. */
export const AuthMethods = z.object({
  sso: z.object({ enabled: z.boolean(), tenantRequired: z.boolean() }),
  /** `enabled`: some organization allows passwords; `forgotPassword`: the server can send e-mail. */
  password: z.object({ enabled: z.boolean(), forgotPassword: z.boolean() }),
  /** No console account has a password and no single sign-on is set up (a new installation): the admin key comes first. */
  keyFirst: z.boolean(),
});
export type AuthMethods = z.infer<typeof AuthMethods>;

/** Passwords are compared after Unicode NFKC normalization; 15 to 128 characters (rules in `PasswordRule`). */
export const PasswordText = z.string().min(1).max(1024);
export const PasswordRule = z.enum(["too_short", "too_long", "contains_email", "contains_org", "common"]);
export type PasswordRule = z.infer<typeof PasswordRule>;

const SignInEmail = z.string().trim().toLowerCase().min(3).max(320);
const TenantChoice = z.string().trim().min(1).max(100).optional();

export const PasswordSignIn = z.object({ email: SignInEmail, password: PasswordText, tenant: TenantChoice });

export const SecondFactorMethod = z.enum(["totp", "passkey", "recovery"]);
export type SecondFactorMethod = z.infer<typeof SecondFactorMethod>;

/**
 * Where a password sign-in goes next: `done` (a console session, as POST /auth/session gives), `second-factor`
 * (send a code or passkey with `pending`), or `setup` (owners and admins set up a second factor first; `postponable`
 * until `dueAt`). `pending` lasts 5 minutes and opens nothing but the next step.
 */
export const SignInStep = z.discriminatedUnion("next", [
  ConsoleLogin.extend({
    next: z.literal("done"),
    /** Shown once, right after a second factor was set up. */
    recoveryCodes: z.array(z.string()).optional(),
    /** After signing in with a recovery code: how many are left. */
    recoveryCodesLeft: z.number().int().min(0).optional(),
  }),
  z.object({ next: z.literal("second-factor"), pending: z.string(), methods: z.array(SecondFactorMethod) }),
  z.object({
    next: z.literal("setup"),
    pending: z.string(),
    postponable: z.boolean(),
    dueAt: Timestamp.nullable(),
    /** An owner or admin reset the person's second factor since it was last set up. */
    afterReset: z.boolean().optional(),
  }),
]);
export type SignInStep = z.infer<typeof SignInStep>;

export const LinkToken = z.string().min(20).max(200);
export const PasswordLinkCheck = z.object({ token: LinkToken });
/** What a valid set-password link is for (the link is not used up by checking it). */
export const PasswordLinkInfo = z.object({ email: z.string(), organisation: z.string(), purpose: z.enum(["invite", "reset"]), expiresAt: Timestamp });
export type PasswordLinkInfo = z.infer<typeof PasswordLinkInfo>;
export const PasswordLinkUse = z.object({ token: LinkToken, password: PasswordText });
export const ForgotPassword = z.object({ email: SignInEmail, tenant: TenantChoice });

/** POST /v1/admin/users/{id}/password-link. `send` defaults to true when the server can send e-mail. */
export const PasswordLinkInput = z.object({ purpose: z.enum(["invite", "reset"]), send: z.boolean().optional() });
/** `url` only when the link was not e-mailed (no mail set up, `send: false`, or the send failed). */
export const PasswordLinkResult = z.object({ expiresAt: Timestamp, sent: z.boolean(), url: z.string().optional() });
export type PasswordLinkResult = z.infer<typeof PasswordLinkResult>;
/** A pending sign-in's token (from `next: second-factor` or `next: setup`). */
export const SetupPending = z.object({ pending: z.string().min(20).max(200) });
/** `code`: 6 digits from the authenticator app, or a recovery code (`xxxx-xxxx-xxxx`, any case, separators ignored). */
export const SecondFactorCode = z.object({ pending: z.string().min(20).max(200), code: z.string().trim().min(6).max(40) });
/** A new authenticator: the secret in groups of four (for typing), its `otpauth://` address, its QR code (SVG data URL). */
export const TotpSetup = z.object({ secret: z.string(), uri: z.string(), qrSvg: z.string() });
export type TotpSetup = z.infer<typeof TotpSetup>;
export const TotpConfirm = z.object({ code: z.string().trim().min(6).max(12) });
/** Confirms a change to the second factor: the current password, or a current code from the authenticator app. */
export const StepUpInput = z.object({ current: PasswordText.optional(), code: z.string().trim().max(40).optional() });
export const PasswordChange = z.object({ current: PasswordText, password: PasswordText });
/** Recovery codes, shown once. */
export const RecoveryCodes = z.object({ codes: z.array(z.string()) });

/** WebAuthn options for the browser (`PublicKeyCredential…OptionsJSON`), and the browser's answer as JSON. */
export const WebAuthnJSON = z.record(z.string(), z.unknown());
export const PasskeyName = z.string().trim().min(1).max(64);
export const PasskeySignIn = z.object({ pending: z.string().min(20).max(200), response: WebAuthnJSON });
export const PasskeySetup = PasskeySignIn.extend({ name: PasskeyName });
export const PasskeyAdd = z.object({ response: WebAuthnJSON, name: PasskeyName });
export const PasskeyRename = z.object({ name: PasskeyName });

/** GET /v1/admin/me/security: how the signed-in person signs in. */
export const MySecurity = z.object({
  password: z.boolean(),
  passwordChangedAt: Timestamp.nullable(),
  sso: z.boolean(),
  /** The organization allows passwords. */
  localPasswords: z.boolean(),
  /** An owner or admin with a password must use a second factor. */
  secondFactorRequired: z.boolean(),
  secondFactorDueAt: Timestamp.nullable(),
  totp: z.object({ confirmedAt: Timestamp.nullable() }).nullable(),
  secondFactors: z.array(z.enum(["totp", "passkey"])),
  /** Passkeys made for this address of the console. */
  passkeys: z.array(z.object({ id: Id, name: z.string(), createdAt: Timestamp, lastUsedAt: Timestamp.nullable() })),
  recoveryCodesLeft: z.number().int(),
  sessions: z.array(
    z.object({
      method: z.enum(["sso", "password"]),
      factor: SecondFactorMethod.nullable(),
      createdAt: Timestamp,
      lastSeenAt: Timestamp,
      ip: z.string().nullable(),
      userAgent: z.string().nullable(),
      /** The session making this request. */
      current: z.boolean(),
    }),
  ),
});
export type MySecurity = z.infer<typeof MySecurity>;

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
  /** The question was copied from what a visitor wrote: personal data in it is masked before saving. */
  fromVisitor: z.boolean().optional(),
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
  /** The result in English words (kept for older clients). */
  detail: z.string().nullable(),
  /**
   * The result as a stable code with its values (1.0.42; absent in older results), so clients can
   * word it themselves: `missing_terms` {terms}, `forbidden_terms` {terms}, `sources_not_cited`
   * {sources}, `wrong_outcome` {expected, got}, `judge_score` {score (1-5), reason?},
   * `lexical_match` {percent, judge?}: key terms compared without a model; `judge` (1.0.43) when a judge
   * model exists but gave no score, why: `failed`, `timeout` or `no_score` (its reply had none; then
   * `reply` holds the reply's first 200 characters, 1.0.43).
   * null when a check passed with nothing to add.
   */
  code: z.enum(["missing_terms", "forbidden_terms", "sources_not_cited", "wrong_outcome", "judge_score", "lexical_match"]).nullable().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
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
  /** Usage over the last 30 days: conversations stored; tokens of the last 30 UTC days from the usage ledger, deleted conversations included. */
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
  /**
   * The model of `deploymentId` in words, as read now (1.0.47): `name` as its provider calls it (`claude-haiku-5-5`;
   * `extractive` for the quotes-only mode); `provider` the known cloud service it runs on (Anthropic, OpenAI…), null
   * for any other or where it would only repeat `name`; `connection` the name of the organization's console connection,
   * shown whenever another of its connections (disabled ones too) has the same model on the same service (or on none
   * known), else only where it says more than the model and the service; null for the quotes-only mode, the server's
   * own deployments and ids no longer known. `kind` as in the usage report. One no longer known (a connection deleted
   * since) is `kind: "other"` with its id as `name`. null without a deployment.
   */
  model: z.object({ name: z.string(), provider: z.string().nullable(), connection: z.string().nullable(), kind: ModelKind }).nullable().optional(),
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
      failovers: z.array(
        z.object({
          deployment: z.string(),
          error: z.string(),
          /** `helper`: a helper call (query rewrite, safety check, suggestions, handoff summary), not the answer. Absent before 1.0.42 = answer. */
          phase: z.enum(["answer", "helper"]).optional(),
        }),
      ),
      /** Tokens of the helper calls per deployment (1.0.42); they are included in `usage`. */
      helpers: z.array(z.object({ deployment: z.string(), inputTokens: z.number().int(), outputTokens: z.number().int() })).optional(),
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
  /** The run offered the visitor a person (the Yes/No card, 1.0.47) instead of handing over. Absent otherwise. */
  handoffProposed: z.boolean().optional(),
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
    /** Refuse harmful requests (guardrails.moderation); absent = the form's default. Added in 1.0.43. */
    moderation: z.boolean().optional(),
    /** Refuse attempts to override the instructions (guardrails.promptInjection); absent = the form's default. */
    promptInjection: z.boolean().optional(),
    /** Mask personal data; absent = the form's default. */
    redactPii: z.boolean().optional(),
    /** The refusal message in this language; absent = the built-in one. */
    refusalMessage: z.string().optional(),
  }),
  /**
   * Who the template's sites serve, as readiness tags (for example `minors`: some visitors may be under age).
   * Checks with a tag apply only to assistants created from a template that has it. Added in 1.0.43.
   */
  tags: z.array(z.string()).optional(),
  /** Suggested widget texts. */
  /** Suggested widget settings: the hint message, the help center tabs, attachments (images and files). */
  widget: z.object({ teaser: z.string().nullable(), helpCenter: z.boolean(), attachments: z.boolean() }),
});
export type AssistantTemplate = z.infer<typeof AssistantTemplate>;

// ---------------------------------------------------------------------------
// Readiness check: what a widget still needs before visitors use it. One list of
// checks on the server (apps/server/src/readiness/checks.ts); the console words
// each by its id and reason. There is no publish step: it is advice, never a gate.
// ---------------------------------------------------------------------------

/** `blocking`: the widget should not go live without it; `advice`: worth doing. */
export const ReadinessSeverity = z.enum(["blocking", "advice"]);
export type ReadinessSeverity = z.infer<typeof ReadinessSeverity>;
/** `ok`: done; `todo`: open; `confirmed`: a person confirmed it (manual items, or an open item accepted as intended). */
export const ReadinessState = z.enum(["ok", "todo", "confirmed"]);
export type ReadinessState = z.infer<typeof ReadinessState>;

/** Who confirmed an item by hand, and when. */
export const ReadinessConfirmation = z.object({
  /** The console user's name or e-mail, or the API key's name. */
  by: z.string().nullable(),
  at: Timestamp,
  note: z.string().nullable(),
  /** `widget`: for this widget only; `tenant`: for every widget of the organization. */
  scope: z.enum(["widget", "tenant"]),
  /**
   * True when what it confirmed has changed since (the notice's text, the privacy address, the models the
   * assistant uses…, as each check lists in docs/operations.md): the item is open again until a person confirms it
   * again. Absent before 1.0.43.
   */
  outdated: z.boolean().optional(),
});
export type ReadinessConfirmation = z.infer<typeof ReadinessConfirmation>;

export const ReadinessItem = z.object({
  /** Stable check id (docs/operations.md lists them); new checks may appear in any release. */
  id: z.string(),
  severity: ReadinessSeverity,
  state: ReadinessState,
  /** Decided by a person, never by the server: open until an admin confirms it. */
  manual: z.boolean(),
  /** A computed result an admin may accept as intended while it is open (for example answers with quotes only). */
  confirmable: z.boolean(),
  /** The audience or sector tags that made it apply (empty: applies to every widget). */
  tags: z.array(z.string()),
  /** Why it is open or what was found, as a stable code per check; null when there is nothing to add. */
  reason: z.string().nullable(),
  /** Values for the wording: names, dates, counts. */
  params: z.record(z.string(), z.unknown()),
  /** Where it is fixed: a console page (`#/<page>`) and the item to open there, if any. */
  fix: z.object({ page: z.string(), id: z.string().nullable() }),
  /** The confirmation that holds (state `confirmed`), or one that no longer does (`outdated: true`, state `todo`); null otherwise. */
  confirmation: ReadinessConfirmation.nullable(),
  /**
   * What a confirmation given now would cover, for an item a person can confirm now (open, manual or
   * confirmable); null otherwise. Send it back with the confirmation: it then covers what was shown.
   */
  fingerprint: z.string().nullable(),
  /**
   * How many times the item was confirmed or withdrawn (0: never). Send it back with a confirmation or a
   * withdrawal: once another one was recorded since, nothing is recorded (409 `changed`).
   */
  revision: z.number().int().min(0),
});
export type ReadinessItem = z.infer<typeof ReadinessItem>;

export const WidgetReadiness = z.object({
  widgetId: Id,
  widgetName: z.string(),
  assistantId: Id,
  assistantName: z.string(),
  /** No blocking item is open. */
  ready: z.boolean(),
  open: z.object({ blocking: z.number().int(), advice: z.number().int() }),
  /** Open blocking items first, then open advice, then the rest; each group in the checks' order. */
  items: z.array(ReadinessItem),
  checkedAt: Timestamp,
});
export type WidgetReadiness = z.infer<typeof WidgetReadiness>;
export const ReadinessList = z.object({ items: z.array(WidgetReadiness) });
export const ReadinessQuery = z.object({
  /** Only the widgets of this assistant. */
  assistantId: Id.optional(),
  tz: ViewerTimeZone,
});
export const WidgetReadinessQuery = z.object({ tz: ViewerTimeZone });
const ReadinessCheckId = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, "a readiness check id such as privacy_review");
/** The item's `revision` as it was shown. */
const ReadinessRevision = z.number().int().min(0).max(2_147_483_647);
export const ReadinessConfirmInput = z.object({
  check: ReadinessCheckId,
  /** The item's `fingerprint` as it was shown: when the item changed since, 409 `changed` and nothing is recorded. */
  fingerprint: z.string().min(1).max(128),
  /** The item's `revision` as it was shown: once a confirmation or a withdrawal was recorded since, 409 `changed` and nothing is recorded. */
  revision: ReadinessRevision,
  /** For example who decided and on which document ("DPO, opinion of 2027-01-10"). */
  note: z.string().trim().max(500).nullable().default(null),
});
export type ReadinessConfirmInput = z.infer<typeof ReadinessConfirmInput>;
export const ReadinessWithdrawInput = z.object({
  check: ReadinessCheckId,
  /** The item's `revision` as it was shown: when another confirmation was recorded since, 409 `changed` and that one is kept. */
  revision: ReadinessRevision,
});
