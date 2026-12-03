// Console brand: the organization's name, subtitle, logo, accent colour and support contact, set
// under Settings. Applies the accent colours, the tab icon and the tab title; ui.js draws the rest.
// The last brand is cached so theme.js can apply it before the page paints (no flash of the default).
import { tx } from "./i18n.js";

export const PRODUCT_NAME = "embed-assistant";
export const LOGO_MAX_BYTES = 200 * 1024;
export const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"];
const CACHE_KEY = "embed-assistant-admin-brand";
const DEFAULT_ICON = "./icon.svg";
const EMPTY = { name: null, subtitle: null, logo: null, accentColor: null, supportContact: null };
const LOGO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
/** A logo address on this server, such as the sign-in page's `logoUrl`. */
const LOGO_PATH = /^\/(?!\/)[\w\-./?=&%~]*$/;
const HEX = /^#[0-9a-f]{6}$/;

/** Only the known fields, each of the right shape (a cached copy may be old or edited). */
export function cleanBrand(b) {
  const text = (v, max) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);
  const color = typeof b?.accentColor === "string" ? b.accentColor.trim().toLowerCase() : "";
  return {
    name: text(b?.name, 60),
    subtitle: text(b?.subtitle, 60),
    // The sign-in page gets the logo's address (`logoUrl`); signed in, the image itself.
    logo: typeof b?.logoUrl === "string" && LOGO_PATH.test(b.logoUrl) ? b.logoUrl : typeof b?.logo === "string" && LOGO.test(b.logo) ? b.logo : null,
    accentColor: HEX.test(color) ? color : null,
    supportContact: text(b?.supportContact, 120),
  };
}

function readCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
    return c && typeof c === "object" ? c : {};
  } catch {
    return {};
  }
}

let current = { ...EMPTY };
let page = null;

export const currentBrand = () => current;
export const brandName = () => current.name || PRODUCT_NAME;
/** The brand name as a short identifier (lower case, dashes), e.g. for keys in example configurations. */
export const brandSlug = () =>
  brandName().normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "assistant";

let count = "";

/** Sets the browser tab title: "page · brand name", after the count of waiting visitors if any ("(2) …"). */
export function pageTitle(title) {
  page = title;
  document.title = `${count}${tx("{0} · {1}", title, brandName())}`;
}

/** A number shown before the tab title, such as the visitors waiting; empty or 0 removes it. */
export function titleCount(n) {
  count = n ? `(${n}) ` : "";
  if (page) pageTitle(page);
}

/**
 * Uses a brand and remembers it for the next visit. `slot` is "signin" (the sign-in page) or
 * "console" (signed in); they differ when several organizations share one installation.
 */
export function useBrand(b, slot) {
  current = cleanBrand(b);
  const css = rememberBrand(current, slot);
  let style = document.getElementById("brand-style");
  if (!style) {
    style = document.createElement("style");
    style.id = "brand-style";
    document.head.append(style);
  }
  style.textContent = css;
  const link = document.querySelector("link[rel=icon]");
  if (link) {
    link.href = current.logo ?? DEFAULT_ICON;
    // An address has no type in it: the browser reads it from the image.
    const type = !current.logo ? "image/svg+xml" : current.logo.startsWith("data:") ? current.logo.slice(5, current.logo.indexOf(";")) : null;
    if (type) link.type = type;
    else link.removeAttribute("type");
  }
  if (page) pageTitle(page);
}

/** Keeps a brand for the next visit without using it now; returns its CSS. */
export function rememberBrand(b, slot) {
  const brand = cleanBrand(b);
  const css = brandCss(brand.accentColor);
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ ...readCache(), [slot]: { brand, css } }));
  } catch {}
  return css;
}

/** The brand last used in `slot`, for drawing a page before the server answers; null if none. */
export function cachedBrand(slot) {
  const entry = readCache()[slot];
  return entry?.brand ? cleanBrand(entry.brand) : null;
}

/** An https page, an e-mail address or a mailto: link in the support contact, as a link target; null for plain text. */
export function contactHref(text) {
  if (!text) return null;
  if (/^https:\/\/\S+$/i.test(text)) return text;
  if (/^mailto:[^\s@/?#]+@[^\s@/?#]+\.[^\s@/?#]+$/i.test(text)) return text;
  if (/^[^\s@/:?#]+@[^\s@/?#]+\.[^\s@/?#]+$/.test(text)) return `mailto:${text}`;
  return null;
}

// ------------------------------------------------------------------ colours (WCAG)
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (c) => "#" + c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("");
/** Mixes two colours; `w` is the share of the first (0–1). */
const mix = (a, b, w) => {
  const cb = rgb(b);
  return toHex(rgb(a).map((v, i) => v * w + cb[i] * (1 - w)));
};
const alpha = (hex, a) => `rgba(${rgb(hex).join(",")},${a})`;

function luminance(hex) {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two colours (1–21). */
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The colour, or the nearest darker (light background) or lighter (dark background) shade readable on `bg`. */
function readableOn(color, bg, min = 4.5) {
  const towards = luminance(bg) > 0.5 ? "#000000" : "#ffffff";
  for (let w = 1; w >= 0; w -= 0.05) {
    const c = mix(color, towards, w);
    if (contrast(c, bg) >= min) return c;
  }
  return towards;
}

/** The colour, or the nearest darker (light theme) or lighter (dark theme) shade readable on every one of `bgs`. */
function readableOnAll(color, bgs, min = 4.5) {
  const towards = luminance(bgs[0]) > 0.5 ? "#000000" : "#ffffff";
  for (let w = 1; w >= 0; w -= 0.05) {
    const c = mix(color, towards, w);
    if (bgs.every((bg) => contrast(c, bg) >= min)) return c;
  }
  return towards;
}

/** Text on a coloured fill: white or a very dark shade of the fill, whichever contrasts more. */
function textOn(fill) {
  const dark = mix(fill, "#000000", 0.15);
  return contrast(fill, "#ffffff") >= contrast(fill, dark) ? "#ffffff" : dark;
}

/**
 * The colours of admin.css that accent-coloured text, outlines and charts sit on, light and dark, named as
 * there (consoleBrand.test.ts checks they match). The one place the accent tokens are computed from.
 */
export const THEME_COLORS = {
  light: { bg: "#f6f7f9", panel: "#ffffff", side: "#fbfbfc", hover: "#f0f1f4", code: "#f1f2f5", warn: "#93370d", danger: "#b42318" },
  dark: { bg: "#0f1012", panel: "#17181b", side: "#131416", hover: "#1f2125", code: "#222429", warn: "#fdb022", danger: "#f97066" },
};

/**
 * Every background where accent-coloured text, focus outlines or charts appear: pages, panels, the menu, hovered
 * rows, notices and chat bubbles (`code`), the selected item (`active`, from the accent) and the tinted warning
 * and error notices (as admin.css mixes them).
 */
export const accentBackgrounds = (c, active) => [c.panel, c.bg, c.side, c.hover, c.code, active, mix(c.warn, c.panel, 0.14), mix(c.danger, c.panel, 0.1)];

function tokens(accent, ringAlpha, activeBase, activeWeight, activeText, colors) {
  const fg = textOn(accent);
  // Hover moves away from the text colour, so the text stays readable.
  const hover = fg === "#ffffff" ? mix(accent, "#000000", 0.85) : mix(accent, "#ffffff", 0.8);
  const active = mix(accent, activeBase, activeWeight);
  return {
    "--accent": accent,
    "--accent-hover": hover,
    "--accent-fg": fg,
    // Links, focus rings, selected borders and charts: a light accent (yellow, light green) would be unreadable.
    "--accent-ink": readableOnAll(accent, accentBackgrounds(colors, active)),
    "--ring": alpha(accent, ringAlpha),
    "--active": active,
    "--active-fg": readableOn(activeText, active),
  };
}

/** Accent tokens for both themes; the dark theme uses a lighter shade that is readable on its backgrounds. */
export function accentTokens(hex) {
  const { light, dark } = THEME_COLORS;
  const darkAccent = readableOn(mix(hex, "#ffffff", 0.75), dark.panel);
  return {
    light: tokens(hex, 0.35, light.panel, 0.1, hex, light),
    dark: tokens(darkAccent, 0.45, dark.bg, 0.22, mix(hex, "#ffffff", 0.45), dark),
  };
}

/** CSS that replaces the accent tokens of admin.css; empty for the default colour. */
export function brandCss(hex) {
  if (!hex || !HEX.test(hex)) return "";
  const t = accentTokens(hex);
  const block = (o) => Object.entries(o).map(([k, v]) => `${k}:${v}`).join(";");
  return `:root{${block(t.light)}}\n:root[data-theme="dark"]{${block(t.dark)}}\n@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${block(t.dark)}}}`;
}

/** Contrast of an accent colour in the light theme (the dark theme adjusts itself): on the page backgrounds, and of its button text. */
export function accentContrast(hex) {
  const t = accentTokens(hex).light;
  return {
    page: Math.min(contrast(hex, THEME_COLORS.light.panel), contrast(hex, THEME_COLORS.light.bg)),
    text: contrast(hex, t["--accent-fg"]),
  };
}

/** Whether the console is showing its dark theme now. */
export const darkTheme = () =>
  document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
