/**
 * What one language file of the server holds. A new language is a file `<code>.ts` that exports one
 * `ServerLanguage` (`satisfies`, so a missing text fails the build) and a line in index.ts; the widget
 * needs its own file too (packages/widget/src/i18n), and a test checks that both lists agree.
 */

/** Codes of run.failed events that carry a server-written message. */
export type FailureCode = "model_error" | "timeout" | "internal_error" | "executor_lost";

/** Texts the server writes into a conversation, and short texts for the team. */
export interface Messages {
  extractiveIntro: string;
  extractiveNothing: string;
  refusal: string;
  failed: Record<FailureCode, string>;
  /** run.cancelled of a question cut off by a pause of the widget (reason `widget_paused`): not a failure. */
  paused: string;
  /** Defaults of assistant settings, used when the assistant keeps the English default. */
  handoff: string;
  /**
   * Before the admin's handoff message, kept as written, for a visitor who writes in another language: only that the
   * request went to the team and that its message follows in its own language (no promise of a reply, a time or a channel).
   */
  handoffOriginal: string;
  guardrailRefusal: string;
  guardrailSupport: string;
  /** Reply drafts: the placeholder example the model is shown, and why no draft could be written. */
  draftPlaceholder: string;
  draftNeedsModel: string;
  draftNoVisitor: string;
  draftNothingNew: string;
  draftFailed: string;
  /** Name visitors see for a person on the team who has none of their own. */
  teamName: string;
  /**
   * Shown on the start screen while answers come only as quotes (no language model answers): they are passages of
   * the sources, not a written summary. Sent to clients in the public config (`languages[L].quotesNotice`).
   */
  quotesModeNotice: string;
  /** Operator hours (1.0.47): a request for a person outside them, when it is not recorded. */
  handoffUnavailable: string;
  /** When the team is back: `{when}` is the opening (dayAtTime, or "today", "tomorrow" in the language). */
  nextAvailable: string;
  /** While open and closing soon: `{time}` is the closing time. */
  availableUntil: string;
  /** A request recorded outside hours: `{when}` as in nextAvailable. */
  handoffRecorded: string;
  /** A day and a time: `{day}` ("tomorrow", "Monday", "14 December") and `{time}` ("9:00"), as the language writes them. */
  dayAtTime: string;
  /** Answer languages (1.0.47): the question is in a language the widget does not answer in. `{languages}`: their names in this language. */
  answersOnlyIn: string;
  /** Under an answer citing a passage in another language: `{language}`, its name in this language; `{refs}`, the citation markers ([1], [2]). */
  officialIn: string;
}

/** A form of address: the polite "you" (Lei, Sie, vous, usted, 您) or the familiar one (tu, du, tú, 你). */
export type AddressForm = "formal" | "informal";

/**
 * The form of address of a language's `messages` (1.0.47), and its texts in the other form where they differ (only the
 * keys that change). An assistant set to a form the language has no texts in gets `messages` as they are.
 */
export interface LanguageAddress {
  /** The form `messages` use; absent: the language has only one (English). */
  default?: AddressForm;
  formal?: Partial<Messages>;
  informal?: Partial<Messages>;
}

export interface ServerLanguage {
  /** The language's own name ("Italiano"), for visitors choosing a language. */
  name: string;
  /** Its English name ("Italian"), for instructions to a model. */
  englishName: string;
  address: LanguageAddress;
  messages: Messages;
  /** Texts a new assistant in the console starts with. */
  newAssistant: { greeting: string; disclaimer: string };
  /** The first assistant `seed` creates (each text can be replaced with an option or a SEED_* variable). */
  seed: { assistantName: string; greeting: string; suggestions: string[]; disclaimer: string };
}
