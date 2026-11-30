/** Contract between the tiny loader and the lazily loaded app bundle. */

declare global {
  const __VERSION__: string;
  const __APP_FILE__: string;
  interface Window {
    EmbedAssistant?: EmbedAssistantApi;
    __embedAssistantMount?: (ctx: MountContext) => AppHandle;
  }
}

export interface PageContextInput {
  url?: string;
  title?: string;
  locale?: string;
  attributes?: Record<string, string>;
}

export type UserTokenProvider = () => string | null | undefined | Promise<string | null | undefined>;

export type EventName = "ready" | "open" | "close" | "message" | "error" | "handoff" | "tool";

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

/** Options read from the script tag (data-*) or passed to EmbedAssistant.init(). */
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
  /** false hides the floating button; open the chat from your own UI. */
  launcher: boolean;
  /** Open on load. */
  open: boolean;
  /** Send the current page URL and title with each question. */
  pageContext: boolean;
  /** z-index of the floating UI. */
  zIndex: number;
  /**
   * CSS selector of an element to render the chat inside (inline mode: no
   * floating button, always open, sized by the element).
   */
  target?: string | undefined;
  /** Set by the loader when the chat is rendered inline in `target`. */
  inline?: boolean;
  /**
   * Your own wording for any of the widget's texts (`EmbedAssistantConfig.strings`), e.g. for a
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

/** Public JavaScript API: `window.EmbedAssistant`. Calls made before the app loads are queued. */
export interface EmbedAssistantApi {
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
}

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

export const CSS_PREFIX = "ea";
export const DEFAULT_ACCENT = "#2563eb";

/** Readable text color (black/white) on top of a hex background. */
export function contrastText(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "#ffffff";
  const n = parseInt(m[1]!, 16);
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return L > 0.4 ? "#111111" : "#ffffff";
}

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

/** How the launcher and the header avatar look: a built-in icon or the site's own image, and an optional text label. */
export interface Look {
  icon?: string | null | undefined;
  iconUrl?: string | null | undefined;
  launcherLabel?: string | null | undefined;
}

/** Only https: (or same-origin relative) images; anything else falls back to the built-in icon. */
export function safeImageUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url, location.href);
    return u.protocol === "https:" || (u.protocol === "http:" && u.hostname === "localhost") ? u.href : null;
  } catch {
    return null;
  }
}

/** The icon element for a look: the site's image when set, else a built-in icon. */
export function lookIcon(look: Look, size: number): HTMLElement {
  const url = safeImageUrl(look.iconUrl);
  if (url) {
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    img.width = size;
    img.height = size;
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.className = "ea-look-img";
    return img;
  }
  const span = document.createElement("span");
  span.className = "ea-look-icon";
  span.innerHTML = iconSvg(look.icon, size);
  return span;
}

/** The look from the script tag (wins) and the widget's saved theme. */
export function resolveLook(o: Pick<WidgetOptions, "icon" | "iconUrl" | "launcherLabel">, theme: Look | undefined): Look {
  return {
    icon: o.icon ?? theme?.icon ?? null,
    iconUrl: o.iconUrl ?? theme?.iconUrl ?? null,
    launcherLabel: o.launcherLabel ?? theme?.launcherLabel ?? null,
  };
}

/** Fill the floating button: icon (+ label when set) while closed, a close cross while open. */
export function renderLauncher(el: HTMLButtonElement, look: Look, opened: boolean): void {
  const label = opened ? "" : (look.launcherLabel ?? "").trim().slice(0, 40);
  el.classList.toggle("ea-pill", Boolean(label));
  if (opened) {
    el.innerHTML = CLOSE_ICON;
    return;
  }
  el.replaceChildren(lookIcon(look, label ? 22 : 30));
  if (label) {
    // The visible text must be the button's accessible name (WCAG "label in name"), so it replaces the generic one.
    el.setAttribute("aria-label", label);
    const text = document.createElement("span");
    text.className = "ea-launcher-label";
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
export const ATTACHMENT_MAX_BYTES = 3 * 1024 * 1024 + 768 * 1024;
export const ATTACHMENT_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENTS_PER_MESSAGE = 4;
