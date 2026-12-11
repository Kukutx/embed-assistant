/**
 * Acknowledgement of the privacy notice before the first question (1.0.43): a short block above the
 * input box. Not a consent. The browser keeps the version acknowledged (and when) with the visitor's
 * other data, or this page alone where the browser keeps nothing; the server refuses what the visitor
 * writes until the conversation holds it (see the controller).
 */
import type { Client } from "./client.js";
import { h, link } from "./dom.js";
import { webUrl } from "./links.js";
import type { Env } from "./state.js";

/** Same rule as the protocol's ackParts: `[words]` link the notice, `[words](https://…)` another page (parentheses in pairs); no brackets = all of it. */
const ACK_LINK = /\[([^[\]\n]+)\](?:\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\))?/gi;

export interface AckPart {
  text: string;
  link: boolean;
  url: string | null;
}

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

/** What to show: the version, the text with its links, the notice. */
interface Notice {
  version: string;
  text: string;
  url: string;
  reaskDays: number | null;
}

/** A locale's language, lowercase (`pt-BR` → `pt`). */
const languageOf = (locale: string) => locale.trim().toLowerCase().split(/[-_]/)[0];

/** Same rule as the protocol's textInLanguage: the text for a locale's language (`pt-BR` reads `pt`), own keys only. */
export function textFor(texts: Readonly<Record<string, string>>, locale: string | null | undefined): string | null {
  const code = locale && languageOf(locale);
  return (code && Object.prototype.hasOwnProperty.call(texts, code) && texts[code]?.trim()) || null;
}

const DAY_MS = 86_400_000;

/** "version,time" as the browser keeps an acknowledgement: of this version, recently enough for its `days` (reaskDays). */
export const keptAck = (kept: string | null, version: string, days: number | null | undefined): boolean => {
  const [v, at] = (kept ?? "").split(",");
  return v === version && (!days || Date.now() - Number(at) < days * DAY_MS);
};

export class PrivacyAck {
  readonly el: HTMLDivElement;
  private readonly text: HTMLParagraphElement;
  private readonly button: HTMLButtonElement;
  /** The notice the server sent with a refusal, in the language of the session that asked. */
  private fromServer: Notice | null = null;
  /** "version,time" acknowledged on this page when the browser did not keep it (storage blocked or full); emptied for another visitor (see App.newVisitor). */
  mem = "";

  constructor(
    private readonly env: Env,
    private readonly client: Client,
    /** The language the page asked for, if any. */
    private readonly locale: () => string | undefined,
    /** Acknowledged: the input box takes over. */
    private readonly done: () => void,
  ) {
    this.text = h("p", { class: "ga-ack-text" });
    // The group is named by the block's title (see render); the button by its own words, read after the text.
    this.button = h("button", { class: "ga-btn ga-btn-primary ga-ack-btn", type: "button" });
    this.el = h("div", { class: "ga-ack", role: "group", hidden: true }, this.text, this.button);
    this.button.addEventListener("click", () => this.acknowledge());
  }

  /**
   * The notice in force, or null when the widget asks for none. After a refusal: the config's, with the server's days,
   * when the config has the server's version and its text is in the language asked for (a version covers every
   * language's texts and addresses, so they are the same, whichever language the session that asked was in); else the
   * server's: a config of an older version has not the current texts, and where the widget cannot show the language
   * asked for (its file could not be read, no text of the widget's own in it) the server's wording is in it.
   */
  private notice(): Notice | null {
    const s = this.fromServer;
    const own = this.configNotice();
    if (s && own?.version === s.version && own.asked) return { ...own, reaskDays: s.reaskDays };
    return s ?? own;
  }

  /** The notice of the config read at load, in the language shown; `asked`: its text is in the language asked for. */
  private configNotice(): (Notice & { asked: boolean }) | null {
    const { cfg, t, lang } = this.env;
    const a = cfg?.privacyAck;
    if (!a) return null;
    const asked = this.locale() ?? lang;
    // The widget's own text in the visitor's language, then the built-in one when the widget speaks it, then the main
    // texts' language's (the widget's default language on servers that send no mainLocale).
    const own = textFor(a.texts, asked);
    const speaks = languageOf(asked) === lang;
    const text = own ?? (speaks ? t.privacyAckText : null) ?? textFor(a.texts, cfg.mainLocale ?? cfg.defaultLocale) ?? t.privacyAckText;
    // The notice in the language shown, when that language's texts have an address of their own.
    return { version: a.version, text, url: cfg.theme.privacyUrl || a.url, reaskDays: a.reaskDays, asked: own !== null || speaks };
  }

  /** The visitor acknowledged this version here, recently enough: `days` are that version's (reaskDays of its notice). */
  given(version: string, days: number | null | undefined): boolean {
    // Given on this page and not written (storage blocked, full, or another identity's): that one counts.
    return keptAck(this.mem || this.client.get("privacyAck"), version, days);
  }

  /** The version the visitor acknowledged, while the widget asks for one; else null. */
  acknowledged(): string | null {
    const n = this.notice();
    return n && this.given(n.version, n.reaskDays) ? n.version : null;
  }

  /** An acknowledgement is still missing before the visitor writes. Draws the block too: given meanwhile in another tab, it goes. */
  needed(): boolean {
    this.render();
    return !this.el.hidden;
  }

  /** Draws the block, or hides it when nothing is missing. */
  render() {
    const n = this.notice();
    const { t } = this.env;
    const shown = !this.el.hidden;
    this.el.hidden = !n || this.given(n.version, n.reaskDays);
    // Given (also in another tab) while the focus was in the block (its button or a link): the focus moves on (done).
    if (shown && this.el.hidden && this.inBlock()) this.done();
    if (this.el.hidden || !n) return;
    this.el.setAttribute("aria-label", t.privacy);
    const notice = webUrl(n.url);
    this.text.replaceChildren(
      ...ackParts(n.text).map((p) => {
        const href = p.link ? webUrl(p.url ?? notice) : null;
        return href ? link(t, href, "inline", {}, p.text) : p.text;
      }),
    );
    this.button.textContent = t.privacyAckButton;
  }

  /** Asked for (with `details` of a 428 privacy_ack_required: the server's notice): shown, with the focus on its button. */
  require(details: unknown) {
    const d = details as { version?: unknown; markdown?: unknown; url?: unknown; reaskDays?: unknown } | null;
    if (typeof d?.version === "string" && typeof d.markdown === "string" && typeof d.url === "string") {
      this.fromServer = { version: d.version, text: d.markdown, url: d.url, reaskDays: typeof d.reaskDays === "number" ? d.reaskDays : null };
    }
    this.render();
    if (!this.el.hidden) this.button.focus();
  }

  /** The focus is in the block: on its button or one of its links. */
  private inBlock(): boolean {
    return this.el.contains((this.el.getRootNode() as ShadowRoot).activeElement);
  }

  private acknowledge() {
    const n = this.notice();
    if (!n) return;
    const v = `${n.version},${Date.now()}`;
    this.client.set("privacyAck", v);
    this.mem = this.client.get("privacyAck") === v ? "" : v;
    // Once: render calls done() itself when the focus was in the block (the same check, or a click that leaves the
    // focus on a link, as a screen reader's may, would search twice).
    const focused = this.inBlock();
    this.render();
    if (!focused) this.done();
  }
}
