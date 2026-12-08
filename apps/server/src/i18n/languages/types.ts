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
  /** Defaults of assistant settings, used when the assistant keeps the English default. */
  handoff: string;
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
  /**
   * Lines a channel (a chat app such as WhatsApp or Telegram; 1.0.44, see channels/) sends besides answers. The AI
   * notice that opens each conversation is the assistant's disclaimer, else `newAssistant.disclaimer`.
   */
  channel: {
    /** Under the notice; `{url}` is the widget's privacy notice. */
    privacy: string;
    /** The one line for a question whose answer failed (a restart in the middle of an answer too). */
    failed: string;
    /** The question could not be asked for a minute (the server busy or stopping). */
    busy: string;
    /** Once per conversation for each kind the first version does not read. */
    unread: { audio: string; image: string; file: string; other: string };
    /** The conversation returns to the assistant after a person handled it. */
    released: string;
    /** An action asked for a confirmation, which a chat cannot show. */
    declined: string;
    /** The person asked to receive nothing more. */
    stopped: string;
    /** Whole messages that ask to receive nothing more (compared without case and surrounding spaces or punctuation). */
    stopWords: string[];
    /** Under options numbered on a channel without buttons. */
    chooseNumber: string;
  };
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
