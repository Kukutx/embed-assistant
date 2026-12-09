/** DOM helpers, links that open like the site's own, and the chat UI's icons (static strings, safe for innerHTML). */
import { fileKind, fileSize } from "./format.js";
import type { Strings } from "./i18n/types.js";
import { opensNewTab } from "./links.js";
import type { RenderOptions } from "./markdown.js";

const svg = (body: string, size = 18, cls = "") =>
  `<svg${cls ? ` class="${cls}"` : ""} viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
// Shapes drawn at more than one size.
const P = {
  check: '<path d="M20 6L9 17l-5-5"/>',
  cross: '<path d="M18 6L6 18M6 6l12 12"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  page: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5',
};
/** Icons. */
export const I = {
  send: svg('<path d="M12 19V5M5 12l7-7 7 7"/>'),
  stop: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/></svg>',
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  compose: svg('<path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/><path d="M18.4 3.6a2 2 0 0 1 2.9 2.9L12 15.8 8 17l1.2-4z"/>'),
  home: svg('<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9v11.5h13V9"/>', 20),
  chat: svg('<path d="M21 12a8.5 8.5 0 0 1-12.4 7.6L3.5 21l1.4-4.8A8.5 8.5 0 1 1 21 12z"/>', 20),
  help: svg('<circle cx="12" cy="12" r="9"/><path d="M9.6 9.2a2.5 2.5 0 1 1 3.3 2.4c-.6.2-.9.8-.9 1.4v.5M12 16.8h.01"/>', 20),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>', 16),
  file: svg(`${P.page}"/>`),
  chevron: svg('<path d="M9 6l6 6-6 6"/>', 16, "ga-dir"),
  more: svg('<circle cx="5" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="19" cy="12" r="1.2" fill="currentColor"/>', 20),
  history: svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>'),
  back: svg('<path d="M15 18l-6-6 6-6"/>'),
  close: svg(P.cross),
  expand: svg('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>'),
  collapse: svg('<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>'),
  copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>', 16),
  check: svg(P.check, 16),
  /** The chosen item of a group in the menu (the language). */
  selected: svg(P.check),
  up: svg('<path d="M7 10v12M15 5.9 14 10h5.8a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 18.4 22H7V10l4-8a3 3 0 0 1 4 3.9z"/>', 16),
  down: svg('<path d="M17 14V2M9 18.1 10 14H4.2a2 2 0 0 1-2-2.3l1.4-8A2 2 0 0 1 5.6 2H17v12l-4 8a3 3 0 0 1-4-3.9z"/>', 16),
  trash: svg('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>', 16),
  arrow: svg('<path d="M5 12h14M13 6l6 6-6 6"/>', 16, "ga-dir"),
  external: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>', 16),
  info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>', 18),
  pause: svg('<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>', 20),
  person: svg(P.person),
  tool: svg('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>', 13),
  ok: svg(P.check, 13),
  x: svg(P.cross, 13),
  mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
};

/** Icons a start-screen link can show (theme.links[].icon). */
export const LINK_ICONS: Record<string, string> = {
  link: svg('<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>', 20),
  doc: svg(`${P.page}M9 13h6M9 17h6"/>`, 20),
  calendar: svg('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>', 20),
  user: svg(P.person, 20),
  alert: svg('<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>', 20),
  phone: svg('<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>', 20),
  mail: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>', 20),
  pin: svg('<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>', 20),
};

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, string | boolean | number | undefined> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k === "class") e.className = String(v);
    else if (k === "html") e.innerHTML = String(v); // only ever used with the static icon strings above
    else if (k === "text") e.textContent = String(v);
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

/** The three animated dots of a status line. */
export const DOTS = "<i></i><i></i><i></i>";

/** A view's loading indicator. */
export const loading = (): HTMLElement => h("div", { class: "ga-status ga-loading" }, h("span", { class: "ga-dots", html: DOTS }));

/** A button's name, also shown as its tooltip. */
export function label(b: HTMLElement, text: string) {
  b.setAttribute("aria-label", text);
  b.title = text;
}

type LinkKind = "inline" | "card" | "plain";

/**
 * A link that opens like the site's own links: same site in this tab (a chevron on cards),
 * another site in a new tab, with an icon and a hidden "opens in a new tab".
 */
export function link(t: Strings, href: string, kind: LinkKind, props: Record<string, string | undefined>, ...children: (Node | string | null)[]): HTMLAnchorElement {
  const a = h("a", { ...props, href }, ...children);
  finishLink(t, a, kind);
  return a;
}

function finishLink(t: Strings, a: HTMLAnchorElement, kind: LinkKind) {
  const external = opensNewTab(a.href);
  if (external) {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  } else {
    a.removeAttribute("target");
    a.removeAttribute("rel");
  }
  if (kind === "card") a.insertAdjacentHTML("beforeend", external ? I.external : I.chevron);
  if (external) {
    const label = a.getAttribute("aria-label");
    if (label) a.setAttribute("aria-label", `${label} ${t.newTab}`);
    else a.append(h("span", { class: "ga-sr", text: ` ${t.newTab}` }));
    // In text the icon comes last: Firefox may wrap after it, and hidden words after it would put a piece of the link on the next line.
    if (kind === "inline") a.insertAdjacentHTML("beforeend", I.external);
  }
}

/** Options for answers rendered as Markdown. */
export function markdownOptions(t: Strings, extra: RenderOptions = {}): RenderOptions {
  return { ...extra, link: (a) => finishLink(t, a, "inline"), labels: { table: t.tableLabel, code: t.codeLabel } };
}

/** Icon, name and "PDF · 240 KB" of a file. */
export function fileLabel(name: string | null, size: number | undefined): HTMLElement {
  const meta = [fileKind(name), size ? fileSize(size) : ""].filter(Boolean).join(" · ");
  return h("span", { class: "ga-file-label" }, h("span", { class: "ga-file-icon", html: I.file }), h("span", { class: "ga-file-text" }, h("b", { text: name || "file" }), meta ? h("small", { text: meta }) : null));
}
