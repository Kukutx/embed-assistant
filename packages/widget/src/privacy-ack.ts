/**
 * Acknowledgement of the privacy notice before the first question (1.0.43): a short block above the
 * input box. Not a consent. The browser keeps the version acknowledged (and when) with the visitor's
 * other data; the server refuses questions until the conversation holds it (see the controller).
 */
import type { Client } from "./client.js";
import { h, link } from "./dom.js";
import { webUrl } from "./links.js";
import type { Env } from "./state.js";

/** Same rule as the protocol's ackParts: `[words]` link the notice, `[words](https://…)` another page; no brackets = all of it. */
const ACK_LINK = /\[([^[\]\n]+)\](?:\((https?:\/\/[^\s()]+)\))?/g;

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

/** The text of `texts` for a locale: the tag itself, then its language; case does not matter. */
function textFor(texts: Record<string, string>, locale: string | null | undefined): string | null {
  const tag = locale?.trim().toLowerCase().replace(/_/g, "-");
  if (!tag) return null;
  const byTag = new Map(Object.entries(texts).map(([k, v]) => [k.toLowerCase(), v]));
  return byTag.get(tag) ?? byTag.get(tag.split("-")[0]!) ?? null;
}

const DAY_MS = 86_400_000;

export class PrivacyAck {
  readonly el: HTMLDivElement;
  private readonly text: HTMLParagraphElement;
  private readonly button: HTMLButtonElement;
  /** The notice the server sent with a refusal, newer than the config read earlier. */
  private fromServer: Notice | null = null;

  constructor(
    private readonly env: Env,
    private readonly client: Client,
    /** The language the page asked for, if any. */
    private readonly locale: () => string | undefined,
    /** Acknowledged: the input box takes over. */
    private readonly done: () => void,
  ) {
    this.text = h("p", { class: "ea-ack-text", id: "ea-ack-text" });
    this.button = h("button", { class: "ea-btn ea-btn-primary ea-ack-btn", type: "button", "aria-describedby": "ea-ack-text" });
    this.el = h("div", { class: "ea-ack", role: "group", "aria-labelledby": "ea-ack-text", hidden: true }, this.text, this.button);
    this.button.addEventListener("click", () => this.acknowledge());
  }

  /** The notice in force, or null when the widget asks for none. */
  private notice(): Notice | null {
    if (this.fromServer) return this.fromServer;
    const { cfg, t, lang } = this.env;
    const a = cfg?.privacyAck;
    if (!a) return null;
    const asked = this.locale() ?? lang;
    // The widget's own text in the visitor's language, then the built-in one when the widget speaks it, then the widget's default language's.
    const speaks = asked.toLowerCase().split(/[-_]/)[0] === lang;
    const text = textFor(a.texts, asked) ?? (speaks ? t.privacyAckText : null) ?? textFor(a.texts, cfg.defaultLocale) ?? t.privacyAckText;
    return { version: a.version, text, url: a.url, reaskDays: a.reaskDays };
  }

  /** The visitor acknowledged this version here, recently enough. */
  given(version: string, reaskDays: number | null = this.notice()?.reaskDays ?? null): boolean {
    const [v, at] = (this.client.get("privacyAck") ?? "").split(",");
    if (v !== version) return false;
    return reaskDays === null || Date.now() - Number(at) < reaskDays * DAY_MS;
  }

  /** The version the visitor acknowledged, while the widget asks for one; else null. */
  acknowledged(): string | null {
    const n = this.notice();
    return n && this.given(n.version, n.reaskDays) ? n.version : null;
  }

  /** An acknowledgement is still missing before the first question. */
  needed(): boolean {
    const n = this.notice();
    return !!n && !this.given(n.version, n.reaskDays);
  }

  /** Draws the block, or hides it when nothing is missing. */
  render() {
    const n = this.notice();
    const { t } = this.env;
    this.el.hidden = !n || this.given(n.version, n.reaskDays);
    if (this.el.hidden || !n) return;
    const notice = webUrl(n.url);
    this.text.replaceChildren(
      ...ackParts(n.text).map((p) => {
        const href = p.link ? webUrl(p.url ?? notice) : null;
        return href ? link(t, href, "inline", {}, p.text) : p.text;
      }),
    );
    this.button.textContent = t.privacyAckButton;
  }

  /** The server asked for it (`details` of a 428 privacy_ack_required): its notice is shown. */
  require(details: unknown) {
    const d = details as { version?: unknown; markdown?: unknown; url?: unknown; reaskDays?: unknown } | null;
    if (typeof d?.version === "string" && typeof d.markdown === "string" && typeof d.url === "string") {
      this.fromServer = { version: d.version, text: d.markdown, url: d.url, reaskDays: typeof d.reaskDays === "number" ? d.reaskDays : null };
    }
    this.render();
  }

  focus() {
    if (!this.el.hidden) this.button.focus();
  }

  private acknowledge() {
    const n = this.notice();
    if (!n) return;
    this.client.set("privacyAck", `${n.version},${Date.now()}`);
    this.render();
    this.done();
  }
}
