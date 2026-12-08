/** The start screen: notice, greeting, the way into the chat and the help search (Home tab), suggested questions, links. */
import type { ChatController } from "../chat/controller.js";
import { I, LINK_ICONS, h, link } from "../dom.js";
import { webUrl } from "../links.js";
import { plainText } from "../markdown.js";
import { quotesNow, tabsOn, type Env } from "../state.js";
import { searchForm } from "./help.js";

export interface HomeDeps {
  env: Env;
  chat: ChatController;
  /** Into the conversation. */
  showChat(): void;
  /** A search from the help box. */
  search(q: string): void;
}

/**
 * The start screen. With the help center tabs, Home (`home`) holds the notice, a way into
 * the conversation, the help search and the links; an empty chat then shows only the greeting.
 */
export function welcome(d: HomeDeps, home = false): HTMLElement {
  const { env } = d;
  const cfg = env.cfg;
  const theme = cfg?.theme;
  const t = env.t;
  const box = h("div", { class: "ea-welcome" });
  const full = home || !tabsOn(env);
  const sections = env.vars!.sections;
  const quotes = quotesNow(env);
  // Answers are only quotes now: said first, in the language of the texts shown (the server's text).
  const langs = cfg?.languages;
  const quotesNote = quotes ? (langs?.[env.lang] ?? langs?.[cfg?.mainLocale ?? ""])?.quotesNotice : undefined;
  if (quotesNote) box.appendChild(h("div", { class: "ea-notice", role: "note", html: I.info }, h("span", { class: "ea-notice-text", text: quotesNote })));
  // An announcement (service status, holiday hours…) comes first, so nobody asks about it in vain.
  const notice = full ? noticeCard(env) : null;
  if (notice) box.appendChild(notice);
  const greeting = cfg?.assistant.greeting ?? "";
  // Long greetings get a smaller size, so the suggestions stay in view.
  box.appendChild(h("h2", { text: greeting, class: greeting.length > 70 ? "ea-long" : undefined }));
  if (theme?.intro?.trim()) box.appendChild(h("p", { class: "ea-intro", text: theme.intro.trim() }));
  if (home) {
    const last = [...d.chat.messages].reverse().find((m) => m.role !== "notice" && m.content);
    const ask = h(
      "button",
      { class: "ea-ask", type: "button" },
      h("span", { class: "ea-ask-text" }, h("b", { text: last ? t.continueChat : t.askQuestion }), last ? h("span", { text: plainText(last.content).slice(0, 120) }) : null),
      h("span", { class: "ea-ask-go", html: I.send }),
    );
    ask.addEventListener("click", () => d.showChat());
    box.appendChild(ask);
    box.appendChild(
      searchForm(t, "", (q) => {
        if (q) d.search(q);
      }),
    );
  }
  // With sections, each list gets a heading ("Frequently asked questions", "Online services").
  const section = (title: string, list: HTMLElement) =>
    sections ? h("div", { class: "ea-section" }, h("h3", { class: "ea-section-title", text: title }), list) : list;
  // While answers are only quotes, only the questions the sources answer that way (none when the server does not say).
  const ready = cfg?.assistant.suggestionsQuotesReady;
  const sugg = (cfg?.assistant.suggestions ?? []).filter((_, i) => !quotes || ready?.[i] === true);
  if (sugg.length) {
    const list = h("div", { class: "ea-suggestions" });
    for (const s of sugg) {
      const b = h("button", { class: "ea-suggestion", type: "button" }, h("span", { text: s }));
      b.insertAdjacentHTML("beforeend", I.arrow);
      b.addEventListener("click", () => d.chat.send(s));
      list.appendChild(b);
    }
    box.appendChild(section(theme?.suggestionsTitle?.trim() || t.faqTitle, list));
  }
  const links = full ? linkList(env) : null;
  if (links) box.appendChild(section(theme?.linksTitle?.trim() || t.servicesTitle, links));
  return box;
}

/** The widget's notice (theme.notice), a link when it has an address; null without one. */
export function noticeCard(env: Env): HTMLElement | null {
  const theme = env.cfg?.theme;
  if (!theme?.notice) return null;
  const url = webUrl(theme.noticeUrl);
  const body = h("span", { class: "ea-notice-text", text: theme.notice });
  const notice = url ? link(env.t, url, "card", { class: "ea-notice" }, body) : h("div", { class: "ea-notice", role: "note" }, body);
  notice.insertAdjacentHTML("afterbegin", I.info);
  // A link keeps its link role (screen readers list it with the other links); the note role goes on a wrapper.
  return url ? h("div", { role: "note" }, notice) : notice;
}

/** The start-screen links (theme.links), or null when there are none. */
export function linkList(env: Env): HTMLElement | null {
  const links = (env.cfg?.theme?.links ?? []).map((l) => ({ ...l, href: webUrl(l.url) })).filter((l) => l.href);
  if (!links.length) return null;
  const list = h("div", { class: "ea-links" });
  for (const l of links) {
    // Absent or unknown: the generic link icon.
    const icon = LINK_ICONS[l.icon ?? "link"] ?? LINK_ICONS.link!;
    const a = link(
      env.t,
      l.href!,
      "card",
      { class: "ea-link-card" },
      h("span", { class: "ea-link-text" }, h("b", { text: l.label }), l.description ? h("span", { text: l.description }) : null),
    );
    a.insertAdjacentHTML("afterbegin", icon);
    list.appendChild(a);
  }
  return list;
}
