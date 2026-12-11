/** Contract between the tiny loader and the lazily loaded app bundle. */
import type { PublicWidgetConfig } from "@m-ai-a/protocol";

declare global {
  const __VERSION__: string;
  const __APP_FILE__: string;
  const __LOOK_FILE__: string;
  interface Window {
    MAiA?: MAiAApi;
    EmbedAssistant?: MAiAApi; // the old name, an alias until 1.0.48
    __mAiAMount?: (ctx: MountContext) => AppHandle;
    __mAiALook?: LauncherLook;
  }
}

export interface PageContextInput {
  url?: string;
  title?: string;
  locale?: string;
  attributes?: Record<string, string>;
}

export type UserTokenProvider = () => string | null | undefined | Promise<string | null | undefined>;

export type EventName = "ready" | "open" | "close" | "message" | "error" | "handoff" | "tool" | "feedback" | "reset";

/**
 * A tool the assistant may call in the visitor's browser, e.g. read the cart,
 * open a page or prefill a form. The handler's return value (string or JSON)
 * is sent back to the model. Throwing reports an error to the model.
 */
export interface ToolRegistration {
  /** Letters, digits, _ and -, starting with a letter. */
  name: string;
  /** When the assistant should use it. */
  description: string;
  /** JSON Schema (type "object") of the arguments. */
  parameters?: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => unknown;
}
export type Listener = (detail: unknown) => void;

/** Options read from the script tag (data-*) or passed to MAiA.init(). */
export interface WidgetOptions {
  widgetId: string;
  /** API origin, defaults to the origin the loader was served from. */
  apiBase: string;
  locale?: string | undefined;
  position?: "bottom-right" | "bottom-left" | undefined;
  accentColor?: string | undefined;
  /** Built-in icon for the button and header: chat, help, support or sparkle. */
  icon?: string | undefined;
  /** Your own icon or logo (https URL, square), instead of a built-in icon. */
  iconUrl?: string | undefined;
  /** Text next to the icon on the floating button, e.g. "Ask us". */
  launcherLabel?: string | undefined;
  /** A short message shown next to the button after `teaserDelay` seconds, once per session. */
  teaser?: string | undefined;
  teaserDelay?: number | undefined;
  mode?: "light" | "dark" | "auto" | undefined;
  /**
   * Design preset (presets.ts): "default", "institutional" (public administration, Bootstrap Italia style),
   * "minimal" or "rounded". Overrides the preset saved in the widget settings.
   */
  preset?: string | undefined;
  /** false hides the floating button; open the chat from your own UI. */
  launcher: boolean;
  /** Open on load. */
  open: boolean;
  /** Send the current page URL and title with each question. */
  pageContext: boolean;
  /** false leaves the answer text out of the "message" event (data-message-content="false"). */
  messageContent: boolean;
  /**
   * z-index of the button and the hint as given (data-z-index / MAiAConfig.zIndex). Absent = saved theme,
   * then preset: the value in use is ThemeState.zIndex, also the token --ga-z-index.
   */
  zIndex?: number | undefined;
  /** z-index of the open panel (data-z-index-open), in the same order: ThemeState.zIndexOpen, token --ga-z-index-open. */
  zIndexOpen?: number | undefined;
  /** Distance (px) of the button and the panel from the side and the bottom of the window (data-offset-x/-y). */
  offsetX?: number | undefined;
  offsetY?: number | undefined;
  /** Floating button shape, "circle" or "square" (data-launcher-shape); absent = the saved setting, then the preset. */
  launcherShape?: string | undefined;
  /** Element probed for the host brand colour, "tag.class.class" (data-accent-probe; default ".btn.btn-primary"). */
  accentProbe?: string | undefined;
  /** Where the conversation and session are kept (data-storage); absent = the widget setting, else local. */
  storage?: "local" | "session" | undefined;
  /** Nonce for <style> elements on pages whose CSP needs one (data-nonce, else the loader script's nonce). */
  nonce?: string | undefined;
  /**
   * CSS selector of an element to render the chat inside (inline mode: no
   * floating button, always open, sized by the element).
   */
  target?: string | undefined;
  /** Set by the loader when the chat is rendered inline in `target`. */
  inline?: boolean;
  /**
   * Your own wording for any of the widget's texts (`MAiAConfig.strings`), e.g. for a
   * language the widget does not ship: `{ placeholder: "اكتب سؤالك", send: "إرسال" }` with `locale: "ar"`.
   */
  strings?: Record<string, string> | undefined;
}

/** One search hit: `title` is "Document › Section", `snippet` a short excerpt, `index` the rank (from 1). */
export interface SearchResult {
  index: number;
  documentId: string;
  title: string;
  url: string | null;
  snippet: string;
}

/** Public JavaScript API: `window.MAiA`. Calls made before the app loads are queued. */
export interface MAiAApi {
  readonly version: string;
  open(): void;
  close(): void;
  toggle(): void;
  /** Open the chat and ask a question. */
  ask(question: string): void;
  /**
   * Search the assistant's knowledge without an AI answer (for your own search box).
   * Resolves to the best passages first; only knowledge this visitor may read.
   */
  search(query: string, options?: { limit?: number }): Promise<SearchResult[]>;
  /**
   * Open the help center (widgets with `features.helpCenter`): its start, a search, or one
   * article by id. Without the help center it just opens the chat.
   */
  showHelp(options?: { articleId?: string; query?: string }): void;
  /** Extra context sent with every question (merged with page url/title). */
  setContext(ctx: PageContextInput): void;
  /** Recognise the signed-in user: a function returning a JWT signed by your backend (or null to sign out). */
  identify(provider: UserTokenProvider | null): void;
  on(event: EventName, fn: Listener): () => void;
  /** Let the assistant call a function on this page. Returns an unregister function. */
  registerTool(tool: ToolRegistration): () => void;
  unregisterTool(name: string): void;
  /** Remove the widget from the page. */
  destroy(): void;
  /**
   * Run commands written as arrays, e.g. `push(["open"], ["on", "ready", fn])`. A page can queue them in
   * `window.MAiA = window.MAiA || []` whether or not the loader has run yet.
   */
  push(...commands: unknown[][]): void;
}

export interface MountContext {
  options: WidgetOptions;
  root: ShadowRoot;
  host: HTMLElement;
  launcher: HTMLButtonElement | null;
  emit(event: EventName, detail?: unknown): void;
  /** State set through the API before the app loaded. */
  initial: { context: PageContextInput; identify: UserTokenProvider | null };
  /** Page tools, shared with the loader (registrations made before the app loaded included). */
  tools: Map<string, ToolRegistration>;
  /** The texts of the language the loader chose, fetched beside the chat UI: [code, the file's content or a falsy value]. */
  strings?: [string, unknown];
}

/**
 * The button styles and moving hints of 1.0.47 (launcher-look.ts), a file of its own that the loader fetches only for a
 * widget that uses them, once the public config is read: the button, the embed options, the config, the page API, and
 * the loader's own hint (the teaser once per browser tab, as without these styles).
 */
export type LauncherLook = (launcher: HTMLButtonElement, options: WidgetOptions, cfg: PublicWidgetConfig, api: MAiAApi, teaser: () => void) => void;

export interface AppHandle {
  open(): void;
  close(): void;
  toggle(): void;
  ask(question: string): void;
  setContext(ctx: PageContextInput): void;
  identify(provider: UserTokenProvider | null): void;
  search(query: string, limit?: number): Promise<SearchResult[]>;
  showHelp(options?: { articleId?: string; query?: string }): void;
  destroy(): void;
  isOpen(): boolean;
}

export const DEFAULT_ACCENT = "#2563eb";

/**
 * The languages asked for, in this order everywhere (button, chat, dictation, session, questions) while the widget
 * offers one language: the embed option (data-locale), the widget's default language (the console's texts are written
 * in it), the page's <html lang>, the browser's. With versions in other languages: chooseLanguage.
 */
export const languages = (locale: string | null | undefined, widgetDefault?: string | null): (string | null | undefined)[] => [
  locale,
  widgetDefault,
  document.documentElement.lang,
  navigator.language,
];

/** A locale's language alone, lowercase ("pt-BR" reads "pt"); "" for none. */
export const baseLanguage = (locale: string | null | undefined): string => (locale ?? "").trim().toLowerCase().split(/[-_]/)[0]!;

/** What the choice of language reads from the public config (the last two are absent on older servers). */
export interface LanguageConfig {
  defaultLocale?: string | null | undefined;
  mainLocale?: string | undefined;
  texts?: Record<string, unknown> | undefined;
}

/** The languages a visitor can choose: the main texts' language and each language with a version, those the widget ships. */
export const offeredLanguages = (cfg: LanguageConfig, ships: (code: string) => boolean): string[] =>
  [...new Set([cfg.mainLocale, ...Object.keys(cfg.texts || {})].map(baseLanguage))].filter(ships);

/**
 * The visitor's language, for the button, the chat and its texts, by base language. With one language offered (no
 * versions), the first the widget ships of the order above (`languages`), then the main texts' language, then English.
 * With two or more, the first offered of: the visitor's choice (`choice`), data-locale, the page's <html lang>, the
 * browser's languages, the main texts' language. `page` and `browser` default to the page's and the browser's.
 */
export function chooseLanguage(
  locale: string | null | undefined,
  cfg: LanguageConfig = {},
  choice: string | null | undefined,
  ships: (code: string) => boolean,
  page = document.documentElement.lang,
  browser: readonly string[] = [navigator.language, ...navigator.languages],
): string {
  const offer = offeredLanguages(cfg, ships);
  const many = offer[1];
  return (
    [...(many ? [choice, locale, page, ...browser] : [locale, cfg.defaultLocale, page, browser[0]]), cfg.mainLocale, "en"]
      .map(baseLanguage)
      .find((l) => (many ? offer.includes(l) : ships(l))) ?? offer[0]!
  );
}

/** Readable text colour on a background, and the accent darkened for white text (Institutional style): see color.ts. */
export { accessibleAccent, contrastText } from "./color.js";

/** Built-in icons for the launcher and the chat header. */
export type IconName = "chat" | "help" | "support" | "sparkle";
export const ICON_NAMES: IconName[] = ["chat", "help", "support", "sparkle"];

const solid = (d: string, size: number) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" fill="currentColor" fill-rule="evenodd"><path d="${d}"/></svg>`;
const dots = "M6.75 11a1.25 1.25 0 1 0 2.5 0a1.25 1.25 0 1 0-2.5 0zM10.75 11a1.25 1.25 0 1 0 2.5 0a1.25 1.25 0 1 0-2.5 0zM14.75 11a1.25 1.25 0 1 0 2.5 0a1.25 1.25 0 1 0-2.5 0z";
const ICON_PATHS: Record<IconName, string> = {
  // A speech bubble with three dots: "write to us", understood everywhere.
  chat: `M12 3.5c-4.97 0-9 3.36-9 7.5 0 2.13 1.07 4.05 2.78 5.42-.2 1.4-.85 2.72-1.88 3.68 1.98.07 3.83-.6 5.2-1.73.94.24 1.91.38 2.9.38 4.97 0 9-3.36 9-7.5S16.97 3.5 12 3.5z${dots}`,
  // A question mark in a circle: help centers and FAQs.
  help: "M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19zM12 6.6c-1.9 0-3.4 1.3-3.5 3.1h2c.1-.8.7-1.3 1.5-1.3.9 0 1.5.6 1.5 1.3 0 .6-.3.9-1.1 1.4-1 .6-1.5 1.3-1.4 2.6v.4h1.9v-.3c0-.8.3-1.1 1.2-1.6.9-.6 1.5-1.4 1.5-2.6 0-1.8-1.5-3-3.6-3zM12 15.4a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5z",
  // A headset: customer support.
  support: "M12 3a8 8 0 0 0-8 8v5.5A2.5 2.5 0 0 0 6.5 19H8v-6.5H6V11a6 6 0 0 1 12 0v1.5h-2V19h1.8a2.2 2.2 0 0 1-2.1 1.5H13a1 1 0 1 0 0 2h2.7a4.2 4.2 0 0 0 4.2-3.9A2.5 2.5 0 0 0 20 16.5V11a8 8 0 0 0-8-8z",
  // A four-point star, the usual "AI" mark.
  sparkle: "M12 2.5c.5 4.6 2.9 7 7.5 7.5v.1c-4.6.5-7 2.9-7.5 7.5h-.1c-.5-4.6-2.9-7-7.5-7.5V10c4.6-.5 7-2.9 7.5-7.5zM18.5 15c.3 1.8 1 2.6 2.8 2.9v.1c-1.8.3-2.5 1.1-2.8 2.9h-.1c-.3-1.8-1-2.6-2.8-2.9v-.1c1.8-.3 2.5-1.1 2.8-2.9z",
};

/** SVG markup of a built-in icon (static strings only, safe for innerHTML). */
export function iconSvg(name: string | null | undefined, size = 26): string {
  return solid(ICON_PATHS[(ICON_NAMES as string[]).includes(name ?? "") ? (name as IconName) : "chat"], size);
}

export const CLOSE_ICON =
  '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

/** How the launcher and the header avatar look: a built-in icon or an image, and an optional text label. */
export interface Look {
  icon?: string | null | undefined;
  iconUrl?: string | null | undefined;
  launcherLabel?: string | null | undefined;
  /** The widget's server (apiBase): its own images, such as the organization logo, are trusted like its code. */
  apiBase?: string | undefined;
}

/**
 * An image address the widget may show: https:, or http: on localhost or from the widget's own server
 * (a development server). Anything else falls back to the built-in icon.
 */
export function safeImageUrl(url: string | null | undefined, apiBase?: string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url, location.href);
    return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "localhost" || (!!apiBase && u.href.startsWith(`${apiBase}/`)))) ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * The icon element for a look: the image when set, else a built-in icon. An image that cannot be loaded (blocked by
 * the page's Content-Security-Policy, removed on the server) calls `onFail`: by default, the built-in icon takes its place.
 */
export function lookIcon(look: Look, size: number, onFail = (img: HTMLElement) => img.replaceWith(lookIcon({ icon: look.icon }, size))): HTMLElement {
  const url = safeImageUrl(look.iconUrl, look.apiBase);
  if (url) {
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    img.width = size;
    img.height = size;
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.className = "ga-look-img";
    img.onerror = () => onFail(img);
    return img;
  }
  const span = document.createElement("span");
  span.className = "ga-look-icon";
  span.innerHTML = iconSvg(look.icon, size);
  return span;
}

/** The look from the script tag (wins) and the widget's saved theme. */
export function resolveLook(o: Pick<WidgetOptions, "icon" | "iconUrl" | "launcherLabel" | "apiBase">, theme: Look | undefined): Look {
  return {
    icon: o.icon ?? theme?.icon ?? null,
    iconUrl: o.iconUrl ?? theme?.iconUrl ?? null,
    launcherLabel: o.launcherLabel ?? theme?.launcherLabel ?? null,
    apiBase: o.apiBase,
  };
}

/** Text cut to `max` characters at a word boundary, with "…" when cut. */
export function shortLabel(value: string | null | undefined, max = 40): string {
  const text = (value ?? "").trim().replace(/\s+/g, " ");
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Fill the floating button, a toggle for the panel: icon (+ label when set) while closed, `cross` while open (the chat
 * UI passes CLOSE_ICON; the loader draws the button closed only, so it does not ship the icon).
 * Its name never changes (the open state is aria-expanded): the visible label, else data-ga-name (set by the loader).
 */
export function renderLauncher(el: HTMLButtonElement, look: Look, opened: boolean, cross = ""): void {
  const full = shortLabel(look.launcherLabel);
  const label = opened ? "" : full;
  el.classList.toggle("ga-pill", Boolean(label));
  el.setAttribute("aria-expanded", String(opened));
  // A visible label must be part of the name (WCAG "label in name").
  const name = full || el.getAttribute("data-ga-name");
  if (name) el.setAttribute("aria-label", name);
  if (opened) {
    el.innerHTML = cross;
    return;
  }
  el.replaceChildren(lookIcon(look, label ? 22 : 30));
  if (label) {
    const text = document.createElement("span");
    text.className = "ga-launcher-label";
    text.textContent = label;
    el.appendChild(text);
  }
}

// Same limits as the server (protocol package), copied so the bundle does not pull in zod; a test keeps them equal.
export const ATTACHMENT_IMAGE_TYPES: string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const ATTACHMENT_FILE_TYPES: string[] = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "text/csv",
];
/** File extensions for the file picker (browsers often report no type for .md or .csv). */
export const ATTACHMENT_FILE_EXTENSIONS = [".pdf", ".docx", ".txt", ".md", ".markdown", ".csv"];
// Plain numbers (3.75 MiB, 10 MiB), so the loader bundle can drop them.
export const ATTACHMENT_MAX_BYTES = 3_932_160;
export const ATTACHMENT_FILE_MAX_BYTES = 10_485_760;
export const ATTACHMENTS_PER_MESSAGE = 4;
/** Longest question (characters), as on the server. */
export const QUESTION_MAX_CHARS = 4000;
