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
}

export interface ServerLanguage {
  /** The language's own name ("Italiano"), for visitors choosing a language. */
  name: string;
  /** Its English name ("Italian"), for instructions to a model. */
  englishName: string;
  messages: Messages;
  /** Texts a new assistant in the console starts with. */
  newAssistant: { greeting: string; disclaimer: string };
  /** The first assistant `seed` creates (each text can be replaced with an option or a SEED_* variable). */
  seed: { assistantName: string; greeting: string; suggestions: string[]; disclaimer: string };
}
