/** State the chat UI's modules share: the settings in force and the view on screen. */
import type { PublicWidgetConfig } from "@m-ai-a/protocol";
import type { Client } from "./client.js";
import type { PrivacyAck } from "./privacy-ack.js";
import type { Strings } from "./i18n/types.js";
import type { Variants } from "./theme.js";

/** Texts, language and settings in force. One object, updated in place when the config arrives: read it at use time. */
export interface Env {
  t: Strings;
  lang: string;
  /** Language of the AI notice texts, which the page's own texts never replace (it may differ from lang). */
  aiLang: string;
  /** The widget's public settings; null until loaded. */
  cfg: PublicWidgetConfig | null;
  /** Layout variants of the theme; set when the panel is built, before anything is drawn. */
  vars: Variants | null;
  /** How the last answer here was written (quotes only, or by a model); unset until one arrives after the config. */
  answers?: "quotes" | "model";
}

/**
 * Answers are only quotes now: the last answer says so, else the config (`answerMode`). The start screen then
 * says so and offers only the suggestions quotes can answer.
 */
export const quotesNow = (env: Pick<Env, "cfg" | "answers">): boolean => (env.answers ? env.answers === "quotes" : env.cfg?.answerMode === "quotes");

/** The help center tabs (Home, Messages, Help) are on. */
export const tabsOn = (env: Env): boolean => env.cfg?.features.helpCenter === true;

/**
 * "home", "help" and "article" exist only with the help center tabs; "signin" only on widgets for signed-in users;
 * "paused" while the widget is paused.
 */
export type View = "chat" | "history" | "home" | "help" | "article" | "signin" | "paused";
export type Tab = "home" | "messages" | "help";

/** The view on screen, and the bottom tab the visitor is in (help center tabs only). */
export class Nav {
  private current: View = "chat";
  /** Counts view changes, so work that finishes later can tell whether the visitor moved meanwhile. */
  moves = 0;
  tab: Tab = "home";
  get view(): View {
    return this.current;
  }
  set view(v: View) {
    this.current = v;
    this.moves++;
  }
}

/** What the views need from the panel. */
export interface Screen {
  env: Env;
  nav: Nav;
  client: Client;
  /** The scrolling area the views draw into. */
  body: HTMLElement;
  /** Header, footer and tab bar for the current view. */
  chrome(): void;
  /** An error above the composer. */
  banner(text: string): void;
  /** A new, empty conversation, shown. */
  newChat(): void;
  /** Read out by screen readers. */
  announce(text: string): void;
  /** The version of the privacy notice the visitor acknowledged here, else null (sent with a search). */
  ackVersion(): string | null;
  /** The acknowledgement of the privacy notice in the Help tab, where the widget asks for it before a search. */
  searchAck: PrivacyAck;
}
