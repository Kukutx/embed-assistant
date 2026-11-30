/**
 * The chat UI, loaded lazily by loader.ts. Plain DOM + Shadow DOM: no framework,
 * so it works on any page and never conflicts with the host's own libraries.
 */
import type { Citation, ClientToolDef, ConversationEvent, HelpArticleSummary, HelpCollection, Message, PageContext, PublicWidgetConfig, RunEvent } from "@embed-assistant/protocol";
import { ApiError, Client } from "./client.js";
import { stringsFor, type Strings } from "./i18n.js";
import { citationNumbers, plainText, renderMarkdown, safeUrl } from "./markdown.js";
import { ATTACHMENT_FILE_EXTENSIONS, ATTACHMENT_FILE_MAX_BYTES, ATTACHMENT_FILE_TYPES, ATTACHMENT_IMAGE_TYPES, ATTACHMENT_MAX_BYTES, ATTACHMENTS_PER_MESSAGE, contrastText, DEFAULT_ACCENT, lookIcon, renderLauncher, resolveLook, safeImageUrl, type AppHandle, type MountContext, type PageContextInput, type UserTokenProvider } from "./shared.js";

/** Languages written right to left: the panel mirrors for them. */
const RTL = new Set(["ar", "he", "fa", "ur", "yi", "ps", "ckb", "dv", "sd", "ug"]);
import { STYLES } from "./styles.js";

// ------------------------------------------------------------------ speech
/** The parts of the Web Speech API's SpeechRecognition used here (not in TypeScript's DOM types everywhere). */
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
const speechRecognition = (): (new () => Recognition) | null => {
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

// ------------------------------------------------------------------ images
/** Longest edge sent to the model: larger screenshots cost more tokens without reading better. */
const MAX_IMAGE_EDGE = 2048;

/**
 * Downscale big images in the browser (fewer bytes, fewer tokens). Small
 * images of an accepted type are sent untouched. Returns null if the file is
 * not an image the browser can read.
 */
async function prepareImage(file: Blob): Promise<Blob | null> {
  const accepted = ATTACHMENT_IMAGE_TYPES.includes(file.type);
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return accepted && file.size <= ATTACHMENT_MAX_BYTES ? file : null;
  }
  const edge = Math.max(bmp.width, bmp.height);
  if (accepted && file.size <= ATTACHMENT_MAX_BYTES && edge <= MAX_IMAGE_EDGE) {
    bmp.close();
    return file;
  }
  const scale = Math.min(1, MAX_IMAGE_EDGE / edge);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bmp.width * scale));
  canvas.height = Math.max(1, Math.round(bmp.height * scale));
  const g = canvas.getContext("2d");
  if (!g) return null;
  g.fillStyle = "#fff"; // transparent areas become white rather than black in JPEG
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const encode = (type: string, q: number) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, q));
  let out = await encode("image/webp", 0.9);
  if (!out || out.type !== "image/webp") out = await encode("image/jpeg", 0.88); // Safari cannot encode WebP
  if (out && out.size > ATTACHMENT_MAX_BYTES) out = await encode("image/jpeg", 0.7);
  return out && out.size <= ATTACHMENT_MAX_BYTES ? out : null;
}

/** An image or file chosen for the next question. */
interface PendingFile {
  key: string;
  blob: Blob;
  name: string;
  /** Preview URL (images only). */
  url: string | null;
  image: boolean;
}

/** A file the server can read as text (by type, or by extension: browsers often send no type for .md or .csv). */
const isReadableFile = (f: Blob) =>
  ATTACHMENT_FILE_TYPES.includes(f.type) || ATTACHMENT_FILE_EXTENSIONS.some((x) => ((f as File).name ?? "").toLowerCase().endsWith(x));

/** "2.4 MB", "830 KB". */
const fileSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
/** "PDF", "DOCX", "CSV"... from the name. */
const fileKind = (name: string | null) => /\.([a-z0-9]{1,5})$/i.exec(name ?? "")?.[1]?.toUpperCase() ?? "";

/** An http(s) URL safe to put in a link, or null (blocks javascript: and other schemes). */
function webUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ icons
const svg = (body: string, size = 18) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const I = {
  send: svg('<path d="M12 19V5M5 12l7-7 7 7"/>'),
  stop: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/></svg>',
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  compose: svg('<path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/><path d="M18.4 3.6a2 2 0 0 1 2.9 2.9L12 15.8 8 17l1.2-4z"/>'),
  home: svg('<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9v11.5h13V9"/>', 20),
  chat: svg('<path d="M21 12a8.5 8.5 0 0 1-12.4 7.6L3.5 21l1.4-4.8A8.5 8.5 0 1 1 21 12z"/>', 20),
  help: svg('<circle cx="12" cy="12" r="9"/><path d="M9.6 9.2a2.5 2.5 0 1 1 3.3 2.4c-.6.2-.9.8-.9 1.4v.5M12 16.8h.01"/>', 20),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>', 16),
  file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'),
  chevron: svg('<path d="M9 6l6 6-6 6"/>', 16),
  history: svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>'),
  back: svg('<path d="M15 18l-6-6 6-6"/>'),
  close: svg('<path d="M18 6L6 18M6 6l12 12"/>'),
  expand: svg('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>'),
  collapse: svg('<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>'),
  copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>', 16),
  check: svg('<path d="M20 6L9 17l-5-5"/>', 16),
  up: svg('<path d="M7 10v12M15 5.9 14 10h5.8a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 18.4 22H7V10l4-8a3 3 0 0 1 4 3.9z"/>', 16),
  down: svg('<path d="M17 14V2M9 18.1 10 14H4.2a2 2 0 0 1-2-2.3l1.4-8A2 2 0 0 1 5.6 2H17v12l-4 8a3 3 0 0 1-4-3.9z"/>', 16),
  trash: svg('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>', 16),
  arrow: svg('<path d="M5 12h14M13 6l6 6-6 6"/>', 16),
  external: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>', 16),
  info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>', 18),
  person: svg('<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1v-6h3zM3 19a2 2 0 0 0 2 2h1v-6H3z"/>'),
  tool: svg('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>', 13),
  ok: svg('<path d="M20 6L9 17l-5-5"/>', 13),
  x: svg('<path d="M18 6L6 18M6 6l12 12"/>', 13),
  mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
};

function h<K extends keyof HTMLElementTagNameMap>(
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

interface ToolChip {
  callId: string;
  title: string;
  state: "running" | "waiting" | "done" | "error" | "declined";
}

interface ViewMessage {
  key: string;
  id: string | null;
  /** "notice": a local status line, e.g. after asking for a person. */
  role: "user" | "assistant" | "notice";
  content: string;
  citations: Citation[];
  status: Message["status"];
  feedback: "up" | "down" | null;
  phase: "searching" | "thinking" | null;
  error: string | null;
  /** user text to resend when retrying a failed answer */
  retryText?: string;
  suggestions: string[];
  tools: ToolChip[];
  confirm: { runId: string; callId: string; title: string; input: Record<string, unknown>; busy: boolean } | null;
  handoff: { message: string; url: string | null } | null;
  /** Name of the person on the team who wrote this message (null = the AI assistant). */
  author?: string | null;
  /** Images and files on a user message: local (just sent) or stored attachments loaded on demand. */
  images?: { url?: string | undefined; blob?: Blob | undefined; attachmentId?: string; name: string | null; file?: boolean; size?: number }[];
}

const blank = (): Pick<ViewMessage, "suggestions" | "tools" | "confirm" | "handoff"> => ({ suggestions: [], tools: [], confirm: null, handoff: null });

let keySeq = 0;
const newKey = () => `m${++keySeq}`;

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

class App {
  private readonly client: Client;
  private cfg: PublicWidgetConfig | null = null;
  private avatar!: HTMLDivElement;
  private t: Strings;
  private lang: string;
  private context: PageContextInput;
  private conversationId: string | null;
  private messages: ViewMessage[] = [];
  /** Counts conversation loads, so a slower, older one cannot overwrite a newer one. */
  private loadSeq = 0;
  /** The conversation load under way, which a question waits for so it lands after that history. */
  private pendingLoad: Promise<void> | null = null;
  /** A question is waiting for that load: a second one is not taken meanwhile. */
  private sendWaiting = false;
  /** Counts resets (a new chat, another identity), so a waiting question knows it was left behind. */
  private resets = 0;
  private running: { runId: string | null; abort: AbortController; vm: ViewMessage; cancelTimer?: number } | null = null;
  /** `human` while a person on the team handles the conversation. */
  private mode: "assistant" | "human" = "assistant";
  private agentName: string | null = null;
  private follow: { id: string; abort: AbortController } | null = null;
  /** "home", "help" and "article" exist only with the help center tabs. */
  private currentView: "chat" | "history" | "home" | "help" | "article" = "chat";
  /** Counts view changes, so work that finishes later can tell whether the visitor moved meanwhile. */
  private moves = 0;
  private get view() {
    return this.currentView;
  }
  private set view(v: "chat" | "history" | "home" | "help" | "article") {
    this.currentView = v;
    this.moves++;
  }
  /** The bottom tab the visitor is in (help center tabs only). */
  private tab: "home" | "messages" | "help" = "home";
  private help: { collections: HelpCollection[] | null; collection: HelpCollection | null; q: string; seq: number } = { collections: null, collection: null, q: "", seq: 0 };
  /** Where Back leaves an article: the Help tab, or the answer that cited it. */
  private articleFrom: "help" | "chat" = "help";
  private opened = false;
  private expanded = false;
  private built = false;
  private configPromise: Promise<void> | null = null;
  private renderQueued = new Set<ViewMessage>();
  private rafId = 0;
  private mediaDark = window.matchMedia?.("(prefers-color-scheme: dark)");
  private mediaMobile = window.matchMedia?.("(max-width: 640px)");

  // DOM
  private panel!: HTMLDivElement;
  private body!: HTMLDivElement;
  private titleText!: HTMLSpanElement;
  private input!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private micBtn!: HTMLButtonElement;
  private attachBtn!: HTMLButtonElement;
  private fileInput!: HTMLInputElement;
  private tray!: HTMLDivElement;
  private pending: PendingFile[] = [];
  private tabBar!: HTMLElement;
  private tabBtns!: Record<"home" | "messages" | "help", HTMLButtonElement>;
  /** Object URLs of stored attachments shown in the current conversation, by attachment id. */
  private imageUrls = new Map<string, Promise<string | null>>();
  private recognition: Recognition | null = null;
  private footer!: HTMLDivElement;
  private backBtn!: HTMLButtonElement;
  private historyBtn!: HTMLButtonElement;
  private handoffBtn!: HTMLButtonElement;
  private newBtn!: HTMLButtonElement;
  private expandBtn!: HTMLButtonElement;
  private live!: HTMLDivElement;
  private disclaimer!: HTMLParagraphElement;
  private readonly msgEls = new Map<ViewMessage, HTMLElement>();

  constructor(private readonly ctx: MountContext) {
    const o = ctx.options;
    this.client = new Client(o.apiBase, o.widgetId, o.locale ?? navigator.language);
    ({ t: this.t, lang: this.lang } = this.strings(o.locale, navigator.language));
    this.context = { ...ctx.initial.context };
    if (ctx.initial.identify) this.client.setTokenProvider(ctx.initial.identify);
    this.conversationId = this.client.get("conversation");
  }

  /**
   * The texts for the first language the widget ships, with the host's own wording on top.
   * With your own wording for a language it does not ship, that language is the one used.
   */
  private strings(...candidates: (string | null | undefined)[]): { t: Strings; lang: string } {
    const base = stringsFor(...candidates);
    const own = this.ctx.options.strings;
    if (!own) return base;
    const t = { ...base.t };
    for (const [k, v] of Object.entries(own)) if (k in t && typeof v === "string" && v.trim()) (t as unknown as Record<string, string>)[k] = v.slice(0, 500);
    const asked = this.ctx.options.locale?.toLowerCase().split(/[-_]/)[0];
    return { t, lang: asked && /^[a-z]{2,3}$/.test(asked) ? asked : base.lang };
  }

  // ---------------------------------------------------------------- public handle
  readonly handle: AppHandle = {
    open: () => this.open(),
    close: () => this.close(),
    toggle: () => (this.opened ? this.close() : this.open()),
    ask: (q) => {
      this.open();
      void this.ready().then(() => this.send(q));
    },
    setContext: (ctx) => {
      this.context = { ...this.context, ...ctx };
    },
    identify: (p) => this.identify(p),
    search: async (q, limit) => (await this.client.search(q, limit)).results,
    showHelp: (o) => {
      this.open();
      void this.ready().then(() => {
        // Without the help center there is nothing to show beyond the chat itself.
        if (!this.tabsOn()) return;
        if (o?.articleId) return void this.showArticle(o.articleId, "help");
        this.help = { ...this.help, collection: null, q: (o?.query ?? "").trim().slice(0, 500) };
        void this.showHelp();
      });
    },
    destroy: () => {
      this.running?.abort.abort();
      this.recognition?.abort();
      this.panel?.remove();
    },
    isOpen: () => this.opened,
  };

  private identify(p: UserTokenProvider | null) {
    const wasUser = this.client.subjectKind === "user";
    this.client.setTokenProvider(p);
    // Switching identity means a different owner: start from a clean slate.
    if (wasUser || p) {
      this.conversationId = null;
      this.client.set("conversation", null);
      // Signed-in visitors may read more of the knowledge.
      this.help = { collections: null, collection: null, q: "", seq: this.help.seq + 1 };
      if (this.built) this.resetChat();
      // An article or list the previous visitor could read must not stay on screen.
      if (this.built && (this.view === "article" || this.view === "help")) this.showHome();
    }
  }

  private ready(): Promise<void> {
    this.configPromise ??= this.client
      .config()
      .then((cfg) => {
        this.cfg = cfg;
        ({ t: this.t, lang: this.lang } = this.strings(this.ctx.options.locale, cfg.defaultLocale, navigator.language));
        if (this.built) this.applyConfig();
      })
      .catch((err) => {
        this.configPromise = null;
        throw err;
      });
    return this.configPromise;
  }

  // ---------------------------------------------------------------- open / close
  private open() {
    if (!this.built) this.build();
    if (this.opened) return;
    this.opened = true;
    this.panel.classList.add("ea-open");
    this.panel.setAttribute("aria-hidden", "false");
    this.syncLauncher();
    this.ctx.emit("open");
    this.ready()
      .then(async () => {
        if (this.tabsOn() && this.view === "chat" && !this.messages.length && !this.running) {
          // Help center tabs: open on Home, with the last conversation ready to continue. If the
          // visitor goes somewhere else meanwhile, they stay there (and see it, if they went to the chat).
          const moves = this.moves;
          if (this.conversationId) await this.loadConversation(this.conversationId, () => this.moves !== moves && this.view === "chat");
          if (this.moves === moves && this.view === "chat" && !this.running) this.showHome();
        } else if (this.conversationId && this.messages.length === 0) {
          // With the tabs, the visitor may be in Help or Messages: restore the conversation without leaving them.
          await this.loadConversation(this.conversationId, () => !this.tabsOn() || this.view === "chat");
        }
        else if (!this.messages.length && this.view === "chat") this.renderChat();
      })
      .catch((err) => this.showBanner(this.errorText(err)));
    // On phones, focusing would pop the keyboard over the greeting; let the user tap the input.
    if (this.ctx.options.inline) {
      /* never steal focus from the page on load */
    } else if (!this.mediaMobile?.matches) requestAnimationFrame(() => this.input.focus({ preventScroll: true }));
    else requestAnimationFrame(() => this.panel.querySelector<HTMLButtonElement>("[data-role=close]")?.focus({ preventScroll: true }));
  }

  private close() {
    if (!this.opened || this.ctx.options.inline) return;
    this.opened = false;
    this.recognition?.abort();
    this.panel.classList.remove("ea-open");
    this.panel.setAttribute("aria-hidden", "true");
    this.syncLauncher();
    this.ctx.emit("close");
    if (this.panel.contains(this.ctx.root.activeElement)) this.ctx.launcher?.focus({ preventScroll: true });
  }

  private syncLauncher() {
    const l = this.ctx.launcher;
    if (!l) return;
    l.setAttribute("aria-expanded", String(this.opened));
    l.setAttribute("aria-label", this.opened ? this.t.closeChat : this.t.openChat);
    renderLauncher(l, resolveLook(this.ctx.options, this.cfg?.theme), this.opened);
    // On phones the panel is full-screen with its own close button.
    l.style.display = this.opened && this.mediaMobile?.matches ? "none" : "";
  }

  // ---------------------------------------------------------------- DOM construction
  private build() {
    this.built = true;
    const style = h("style");
    style.textContent = STYLES;
    this.ctx.root.appendChild(style);

    this.titleText = h("span", { text: "" });
    this.avatar = h("div", { class: "ea-avatar" });
    this.backBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.back, hidden: true, "data-role": "back" });
    this.historyBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.history });
    this.handoffBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.person, hidden: true });
    this.newBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.compose });
    this.expandBtn = h("button", { class: "ea-icon-btn ea-expand", type: "button", html: I.expand });
    const closeBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.close });
    closeBtn.dataset.role = "close";

    this.body = h("div", { class: "ea-body", role: "log", "aria-live": "off", tabindex: "-1" });
    this.input = h("textarea", { class: "ea-input", rows: "1", maxlength: "4000", dir: "auto" });
    this.sendBtn = h("button", { class: "ea-send", type: "button", html: I.send, disabled: true });
    this.disclaimer = h("p", { class: "ea-disclaimer" });
    this.micBtn = h("button", { class: "ea-icon-btn ea-mic", type: "button", html: I.mic, hidden: true, "aria-pressed": "false" });
    this.attachBtn = h("button", { class: "ea-icon-btn ea-attach", type: "button", html: I.plus, hidden: true });
    this.fileInput = h("input", { type: "file", accept: ATTACHMENT_IMAGE_TYPES.join(","), multiple: true, hidden: true, tabindex: "-1" });
    this.tray = h("div", { class: "ea-tray", hidden: true });
    this.footer = h(
      "div",
      { class: "ea-footer" },
      this.tray,
      h("div", { class: "ea-composer" }, this.attachBtn, this.fileInput, this.input, this.micBtn, this.sendBtn),
      this.disclaimer,
    );
    this.live = h("div", { class: "ea-sr", "aria-live": "polite", "aria-atomic": "true" });
    const tabBtn = (icon: string) => h("button", { class: "ea-tab", type: "button", html: icon }, h("span"));
    this.tabBtns = { home: tabBtn(I.home), messages: tabBtn(I.chat), help: tabBtn(I.help) };
    this.tabBar = h("nav", { class: "ea-tabs", hidden: true }, this.tabBtns.home, this.tabBtns.messages, this.tabBtns.help);

    this.panel = h(
      "div",
      { class: "ea-panel", role: "dialog", "aria-hidden": "true" },
      h(
        "div",
        { class: "ea-header" },
        this.backBtn,
        h("div", { class: "ea-title" }, this.avatar, this.titleText),
        this.handoffBtn,
        this.historyBtn,
        this.newBtn,
        this.expandBtn,
        closeBtn,
      ),
      this.body,
      this.footer,
      this.tabBar,
      this.live,
    );
    this.ctx.root.appendChild(this.panel);
    if (this.ctx.options.inline) {
      // Part of the page: no dialog semantics, no close or expand.
      this.panel.classList.add("ea-inline");
      this.panel.setAttribute("role", "region");
      closeBtn.hidden = true;
      this.expandBtn.hidden = true;
    }

    // events
    closeBtn.addEventListener("click", () => this.close());
    this.newBtn.addEventListener("click", () => this.newChat());
    this.historyBtn.addEventListener("click", () => void this.showHistory());
    this.handoffBtn.addEventListener("click", () => void this.requestHandoff());
    this.backBtn.addEventListener("click", () => this.back());
    for (const [tab, b] of Object.entries(this.tabBtns)) b.addEventListener("click", () => this.showTab(tab as "home" | "messages" | "help"));
    this.expandBtn.addEventListener("click", () => {
      this.expanded = !this.expanded;
      this.panel.classList.toggle("ea-expanded", this.expanded);
      this.applyLabels();
    });
    this.sendBtn.addEventListener("click", () => (this.running ? void this.stop() : this.submit()));
    this.micBtn.addEventListener("click", () => this.toggleVoice());
    this.attachBtn.addEventListener("click", () => this.fileInput.click());
    this.fileInput.addEventListener("change", () => {
      void this.addFiles([...(this.fileInput.files ?? [])]);
      this.fileInput.value = "";
    });
    this.input.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length && this.canAttach()) {
        e.preventDefault();
        void this.addFiles(files);
      }
    });
    this.panel.addEventListener("dragover", (e) => {
      if (this.canAttach() && e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        this.panel.classList.add("ea-drop");
      }
    });
    this.panel.addEventListener("dragleave", (e) => {
      if (e.target === this.panel || !this.panel.contains(e.relatedTarget as Node | null)) this.panel.classList.remove("ea-drop");
    });
    this.panel.addEventListener("drop", (e) => {
      this.panel.classList.remove("ea-drop");
      if (!this.canAttach() || !e.dataTransfer?.files.length) return;
      e.preventDefault();
      void this.addFiles([...e.dataTransfer.files]);
    });
    this.input.addEventListener("input", () => this.onInput());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (!this.running) this.submit();
      }
    });
    this.panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.ctx.options.inline) {
        e.stopPropagation();
        this.close();
      } else if (e.key === "Tab" && this.mediaMobile?.matches && !this.ctx.options.inline) this.trapFocus(e);
    });
    this.mediaDark?.addEventListener?.("change", () => this.applyTheme());
    this.mediaMobile?.addEventListener?.("change", () => this.syncLauncher());

    this.applyConfig();
    this.renderChat();
  }

  private trapFocus(e: KeyboardEvent) {
    const focusables = [...this.panel.querySelectorAll<HTMLElement>("button:not([disabled]):not([hidden]),textarea,input:not([type=file]),a[href]")].filter(
      (el) => el.offsetParent !== null,
    );
    if (!focusables.length) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = this.ctx.root.activeElement;
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  private applyConfig() {
    const cfg = this.cfg;
    const o = this.ctx.options;
    const position = o.position ?? cfg?.theme.position ?? "bottom-right";
    this.panel.classList.toggle("ea-left", position === "bottom-left");
    this.panel.style.zIndex = String(o.zIndex);
    this.panel.style.setProperty("--ea-radius", `${cfg?.theme.radius ?? 16}px`);
    this.titleText.textContent = cfg?.assistant.name ?? "";
    const look = resolveLook(o, cfg?.theme);
    const ownImage = safeImageUrl(look.iconUrl) !== null;
    this.avatar.classList.toggle("ea-avatar-img", ownImage);
    this.avatar.replaceChildren(lookIcon(look, ownImage ? 28 : 18));
    this.syncLauncher();
    this.disclaimer.textContent = cfg?.assistant.disclaimer ?? "";
    this.disclaimer.hidden = !cfg?.assistant.disclaimer;
    this.historyBtn.hidden = cfg ? !cfg.features.history || this.tabsOn() : true;
    this.handoffBtn.hidden = !cfg?.handoff?.enabled;
    this.micBtn.hidden = !(cfg?.features.voice && speechRecognition());
    this.syncAttach();
    this.panel.lang = this.lang;
    this.panel.dir = RTL.has(this.lang) ? "rtl" : "ltr";
    this.applyTheme();
    this.applyLabels();
    this.chrome();
  }

  private applyTheme() {
    const o = this.ctx.options;
    const mode = o.mode ?? this.cfg?.theme.mode ?? "auto";
    const dark = mode === "dark" || (mode === "auto" && !!this.mediaDark?.matches);
    this.panel.classList.toggle("ea-dark", dark);
    const accent = o.accentColor ?? this.cfg?.theme.accentColor ?? DEFAULT_ACCENT;
    const bg = dark ? "#17181b" : "#ffffff";
    this.panel.style.setProperty("--ea-accent", accent);
    this.panel.style.setProperty("--ea-accent-text", contrastText(accent));
    // Links use the accent only when it stays readable as text on the background (WCAG AA, 4.5:1).
    this.panel.style.setProperty("--ea-accent-link", contrast(accent, bg) >= 4.5 ? accent : dark ? "#9ec5ff" : "#1d4ed8");
  }

  private applyLabels() {
    const t = this.t;
    this.panel.setAttribute("aria-label", this.cfg?.assistant.name ?? t.poweredBy);
    const label = (b: HTMLButtonElement, text: string) => {
      b.setAttribute("aria-label", text);
      b.title = text;
    };
    label(this.backBtn, t.back);
    label(this.historyBtn, t.history);
    label(this.handoffBtn, this.cfg?.handoff?.label || t.talkToHuman);
    label(this.newBtn, t.newChat);
    label(this.expandBtn, this.expanded ? t.collapse : t.expand);
    this.expandBtn.innerHTML = this.expanded ? I.collapse : I.expand;
    label(this.panel.querySelector<HTMLButtonElement>("[data-role=close]")!, t.closeChat);
    label(this.micBtn, this.recognition ? t.voiceStop : t.voiceStart);
    label(this.attachBtn, this.cfg?.features.files ? t.attachFile : t.attachImage);
    this.tabBtns.home.lastElementChild!.textContent = t.tabHome;
    this.tabBtns.messages.lastElementChild!.textContent = t.tabMessages;
    this.tabBtns.help.lastElementChild!.textContent = t.tabHelp;
    this.input.placeholder = this.recognition ? t.listening : this.cfg?.assistant.placeholder || t.placeholder;
    this.input.setAttribute("aria-label", this.input.placeholder);
    this.syncSendButton();
    this.syncLauncher();
  }

  // ---------------------------------------------------------------- views
  private tabsOn(): boolean {
    return this.cfg?.features.helpCenter === true;
  }

  /** Header buttons, title, composer and tab bar for the current view. */
  private chrome() {
    if (!this.built) return;
    const tabs = this.tabsOn();
    const v = this.view;
    const st = this.help;
    const inCollection = !st.q && !!st.collection && (st.collections?.length ?? 0) > 1;
    this.footer.hidden = v !== "chat";
    this.tabBar.hidden = !tabs || v === "chat" || v === "article";
    this.tabBtns.messages.hidden = !this.cfg?.features.history;
    for (const [tab, b] of Object.entries(this.tabBtns)) {
      if (tab === this.tab && !this.tabBar.hidden) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    this.backBtn.hidden = tabs ? !(v === "chat" || v === "article" || (v === "help" && (!!st.q || inCollection))) : v === "chat";
    // With tabs, Messages has its own "new conversation" button.
    this.newBtn.hidden = tabs && v !== "chat";
    this.titleText.textContent =
      tabs && v === "history" ? this.t.tabMessages : tabs && v === "help" ? (inCollection ? st.collection!.name : this.t.tabHelp) : (this.cfg?.assistant.name ?? "");
    this.syncAttach();
  }

  private back() {
    if (!this.tabsOn()) return this.showChat();
    if (this.view === "help") {
      if (this.help.q) this.help.q = "";
      else this.help.collection = null;
      return void this.showHelp();
    }
    if (this.view === "article") return void (this.articleFrom === "chat" ? this.showChat() : this.showHelp());
    this.showTab(this.tab);
  }

  private showTab(tab: "home" | "messages" | "help") {
    if (tab === "help" && this.view === "help") this.help = { ...this.help, collection: null, q: "" };
    this.tab = tab;
    if (tab === "home") this.showHome();
    else if (tab === "messages") void this.showHistory();
    else void this.showHelp();
  }

  private loading(): HTMLElement {
    return h("div", { class: "ea-status ea-loading" }, h("span", { class: "ea-dots", html: "<i></i><i></i><i></i>" }));
  }

  private showHome() {
    this.view = "home";
    this.tab = "home";
    this.body.replaceChildren(this.welcome(true));
    this.body.scrollTop = 0;
    this.chrome();
  }

  /** A search box for the help articles. */
  private searchForm(value: string, onSearch: (q: string) => void): HTMLFormElement {
    const t = this.t;
    const input = h("input", { class: "ea-search-input", type: "search", value, placeholder: t.searchHelp, "aria-label": t.searchHelp, maxlength: "500", enterkeyhint: "search" });
    const form = h("form", { class: "ea-search", role: "search" }, input);
    form.insertAdjacentHTML("afterbegin", I.search);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      onSearch(input.value.trim());
    });
    // Clearing the box goes back to browsing.
    input.addEventListener("input", () => {
      if (!input.value && value) onSearch("");
    });
    return form;
  }

  /** The Help tab: collections, the articles of one, or search results. */
  private async showHelp() {
    this.view = "help";
    this.tab = "help";
    const st = this.help;
    const seq = ++st.seq;
    const list = h("div", { class: "ea-help-list" }, this.loading());
    const form = this.searchForm(st.q, (q) => {
      st.q = q;
      void this.showHelp();
    });
    this.body.replaceChildren(h("div", { class: "ea-help" }, form, list));
    this.body.scrollTop = 0;
    this.chrome();
    const empty = () => h("div", { class: "ea-empty", text: this.t.noArticles });
    try {
      if (st.q) {
        const r = await this.client.helpArticles({ q: st.q });
        if (seq !== st.seq) return;
        list.replaceChildren(...(r.items.length ? r.items.map((a) => this.articleRow(a)) : [empty()]));
        return;
      }
      st.collections ??= (await this.client.helpCollections()).items;
      if (seq !== st.seq) return;
      this.chrome();
      if (!st.collection && st.collections.length > 1) {
        const t = this.t;
        list.replaceChildren(
          ...st.collections.map((c) => {
            const count = c.articleCount === 1 ? t.oneArticle : t.articleCount.replace("{n}", String(c.articleCount));
            const b = h("button", { class: "ea-help-row", type: "button" }, h("span", { class: "ea-help-row-text" }, h("b", { text: c.name }), h("span", { text: count })));
            b.insertAdjacentHTML("beforeend", I.chevron);
            b.addEventListener("click", () => {
              st.collection = c;
              void this.showHelp();
            });
            return b;
          }),
        );
        return;
      }
      const col = st.collection ?? st.collections[0] ?? null;
      if (!col) list.replaceChildren(empty());
      else await this.loadArticles(list, col.id, null, seq, empty);
    } catch (err) {
      if (seq !== st.seq) return;
      list.replaceChildren();
      this.showBanner(this.errorText(err));
    }
  }

  private async loadArticles(list: HTMLElement, collection: string, cursor: string | null, seq: number, empty: () => HTMLElement) {
    const page = await this.client.helpArticles({ collection, cursor });
    if (seq !== this.help.seq) return;
    if (!cursor) list.replaceChildren();
    list.querySelector(".ea-more")?.remove();
    if (!page.items.length && !cursor) list.appendChild(empty());
    for (const a of page.items) list.appendChild(this.articleRow(a));
    if (page.nextCursor) {
      const next = page.nextCursor;
      const more = h("button", { class: "ea-link-btn ea-more", type: "button", text: this.t.showMore });
      more.addEventListener("click", () => {
        more.disabled = true;
        void this.loadArticles(list, collection, next, seq, empty).catch((err) => {
          more.disabled = false;
          this.showBanner(this.errorText(err));
        });
      });
      list.appendChild(more);
    }
  }

  private articleRow(a: HelpArticleSummary): HTMLElement {
    const b = h("button", { class: "ea-help-row", type: "button" }, h("span", { class: "ea-help-row-text" }, h("b", { text: a.title }), a.snippet ? h("span", { class: "ea-help-snippet", text: a.snippet }) : null));
    b.insertAdjacentHTML("beforeend", I.chevron);
    b.addEventListener("click", () => void this.showArticle(a.id, "help"));
    return b;
  }

  private async showArticle(id: string, from: "help" | "chat") {
    this.view = "article";
    this.articleFrom = from;
    const seq = ++this.help.seq;
    this.body.replaceChildren(this.loading());
    this.body.scrollTop = 0;
    this.chrome();
    const t = this.t;
    try {
      const a = await this.client.helpArticle(id);
      if (seq !== this.help.seq || this.view !== "article") return;
      const date = a.date ? this.formatDate(a.date) : null;
      const art = h(
        "article",
        { class: "ea-article" },
        h("h2", { text: a.title }),
        date ? h("div", { class: "ea-article-date", text: date }) : null,
        h("div", { class: "ea-content" }, renderMarkdown(a.content)),
      );
      const url = webUrl(a.url);
      if (url) {
        const link = h("a", { class: "ea-link-card", href: url, target: "_blank", rel: "noopener noreferrer" }, h("span", { class: "ea-link-text" }, h("b", { text: t.openOriginal })));
        link.insertAdjacentHTML("beforeend", I.external);
        art.appendChild(link);
      }
      const ask = h("button", { class: "ea-btn ea-btn-primary", type: "button", text: t.askQuestion });
      ask.addEventListener("click", () => this.newChat());
      art.appendChild(h("div", { class: "ea-article-ask" }, h("span", { text: t.stillNeedHelp }), ask));
      this.body.replaceChildren(art);
      art.querySelector("h2")?.setAttribute("tabindex", "-1");
      art.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
    } catch (err) {
      if (seq !== this.help.seq) return;
      this.body.replaceChildren();
      this.showBanner(this.errorText(err));
    }
  }

  private renderChat() {
    this.view = "chat";
    this.chrome();
    this.body.replaceChildren();
    this.msgEls.clear();
    if (this.messages.length === 0) {
      // The start screen reads from the top (notice, greeting, links), not from the end like a conversation.
      this.body.appendChild(this.welcome());
      this.body.scrollTop = 0;
    } else {
      for (const vm of this.messages) this.body.appendChild(this.messageEl(vm));
      this.scrollToEnd(true);
    }
  }

  /**
   * The start screen. With the help center tabs, Home (`home`) holds the notice, a way into
   * the conversation, the help search and the links; an empty chat then shows only the greeting.
   */
  private welcome(home = false): HTMLElement {
    const cfg = this.cfg;
    const theme = cfg?.theme;
    const box = h("div", { class: "ea-welcome" });
    const full = home || !this.tabsOn();
    // An announcement (service status, holiday hours…) comes first, so nobody asks about it in vain.
    if (full && theme?.notice) {
      const url = webUrl(theme.noticeUrl);
      const body = h("span", { class: "ea-notice-text", text: theme.notice });
      const notice = url
        ? h("a", { class: "ea-notice", href: url, target: "_blank", rel: "noopener noreferrer" }, body)
        : h("div", { class: "ea-notice", role: "note" }, body);
      notice.insertAdjacentHTML("afterbegin", I.info);
      if (url) notice.insertAdjacentHTML("beforeend", I.external);
      // A link keeps its link role (screen readers list it with the other links); the note role goes on a wrapper.
      box.appendChild(url ? h("div", { role: "note" }, notice) : notice);
    }
    box.appendChild(h("h2", { text: cfg?.assistant.greeting ?? "" }));
    if (home) {
      const t = this.t;
      const last = [...this.messages].reverse().find((m) => m.role !== "notice" && m.content);
      const ask = h(
        "button",
        { class: "ea-ask", type: "button" },
        h("span", { class: "ea-ask-text" }, h("b", { text: last ? t.continueChat : t.askQuestion }), last ? h("span", { text: plainText(last.content).slice(0, 120) }) : null),
        h("span", { class: "ea-ask-go", html: I.send }),
      );
      ask.addEventListener("click", () => this.showChat());
      box.appendChild(ask);
      box.appendChild(
        this.searchForm("", (q) => {
          if (!q) return;
          this.help = { ...this.help, q, collection: null };
          void this.showHelp();
        }),
      );
    }
    const sugg = cfg?.assistant.suggestions ?? [];
    if (sugg.length) {
      const list = h("div", { class: "ea-suggestions" });
      for (const s of sugg) {
        const b = h("button", { class: "ea-suggestion", type: "button" }, h("span", { text: s }));
        b.insertAdjacentHTML("beforeend", I.arrow);
        b.addEventListener("click", () => this.send(s));
        list.appendChild(b);
      }
      box.appendChild(list);
    }
    const links = full ? (theme?.links ?? []).filter((l) => webUrl(l.url)) : [];
    if (links.length) {
      const list = h("div", { class: "ea-links" });
      for (const l of links) {
        const a = h(
          "a",
          { class: "ea-link-card", href: webUrl(l.url)!, target: "_blank", rel: "noopener noreferrer" },
          h("span", { class: "ea-link-text" }, h("b", { text: l.label }), l.description ? h("span", { text: l.description }) : null),
        );
        a.insertAdjacentHTML("beforeend", I.external);
        list.appendChild(a);
      }
      box.appendChild(list);
    }
    return box;
  }

  private showBanner(text: string) {
    if (!this.built) return;
    this.body.querySelector(".ea-banner")?.remove();
    this.body.prepend(h("div", { class: "ea-banner", role: "status", text }));
  }

  private showChat() {
    this.renderChat();
    this.input.focus();
  }

  private async showHistory() {
    this.view = "history";
    if (this.tabsOn()) this.tab = "messages";
    this.chrome();
    const list = h("div", { class: "ea-history" });
    if (this.tabsOn()) {
      const start = h("button", { class: "ea-btn ea-btn-primary ea-history-new", type: "button", text: this.t.askQuestion });
      start.addEventListener("click", () => this.newChat());
      list.appendChild(start);
    }
    this.body.replaceChildren(h("div", { class: "ea-status" }, h("span", { class: "ea-dots", html: "<i></i><i></i><i></i>" })));
    try {
      const page = await this.client.listConversations();
      if (this.view !== "history") return;
      if (!page.items.length) list.appendChild(h("div", { class: "ea-empty", text: this.t.noConversations }));
      for (const conv of page.items) {
        const open = h(
          "button",
          { class: "ea-history-open", type: "button" },
          h("span", { text: conv.title || this.t.untitled }),
          h("small", { text: new Date(conv.updatedAt).toLocaleString(this.lang, { dateStyle: "medium", timeStyle: "short" }) }),
        );
        open.addEventListener("click", () => void this.loadConversation(conv.id));
        const del = h("button", { class: "ea-icon-btn", type: "button", html: I.trash, "aria-label": this.t.deleteConversation, title: this.t.deleteConversation });
        const row = h("div", { class: "ea-history-item" }, open, del);
        del.addEventListener("click", async () => {
          try {
            await this.client.deleteConversation(conv.id);
            row.remove();
            if (this.conversationId === conv.id) this.resetChat(false);
          } catch (err) {
            this.showBanner(this.errorText(err));
          }
        });
        list.appendChild(row);
      }
      this.body.replaceChildren(list);
      if (this.client.subjectKind === "user") void this.memorySection(list);
      list.querySelector<HTMLButtonElement>("button")?.focus();
    } catch (err) {
      this.body.replaceChildren();
      this.showBanner(this.errorText(err));
    }
  }

  /** "What I remember": the signed-in user's memories, each erasable. */
  private async memorySection(after: HTMLElement) {
    const t = this.t;
    try {
      const page = await this.client.listMemories();
      if (this.view !== "history") return;
      // Shown while memory is on, and whenever something is stored (so it can always be erased).
      if (!this.cfg?.memory && !page.items.length) return;
      const list = h("ul", { class: "ea-memory-list" });
      const empty = h("div", { class: "ea-empty", text: t.memoryEmpty });
      const all = h("button", { class: "ea-link-btn", type: "button", text: t.forgetAll });
      const sync = () => {
        empty.hidden = list.childElementCount > 0;
        all.hidden = list.childElementCount === 0;
      };
      for (const m of page.items) {
        const del = h("button", { class: "ea-icon-btn", type: "button", html: I.trash, "aria-label": `${t.forget}: ${m.content}`, title: t.forget });
        const row = h("li", { class: "ea-memory-item" }, h("span", { text: m.content }), del);
        del.addEventListener("click", async () => {
          try {
            await this.client.deleteMemory(m.id);
            row.remove();
            sync();
          } catch (err) {
            this.showBanner(this.errorText(err));
          }
        });
        list.appendChild(row);
      }
      all.addEventListener("click", async () => {
        try {
          await this.client.deleteAllMemories();
          list.replaceChildren();
          sync();
        } catch (err) {
          this.showBanner(this.errorText(err));
        }
      });
      sync();
      after.after(h("section", { class: "ea-memory", "aria-label": t.memoryTitle }, h("h3", { text: t.memoryTitle }), h("p", { class: "ea-memory-hint", text: t.memoryHint }), list, empty, all));
    } catch {
      // Memory is optional; the conversation list stays usable.
    }
  }

  /**
   * Load a conversation; `show` false keeps the current view (Home shows it as "continue"),
   * a function decides once the conversation has loaded (the visitor may have moved meanwhile).
   */
  private loadConversation(id: string, show: boolean | (() => boolean) = true): Promise<void> {
    if (this.running) return Promise.resolve();
    const p = this.fetchConversation(id, show);
    this.pendingLoad = p;
    void p.finally(() => {
      if (this.pendingLoad === p) this.pendingLoad = null;
    });
    return p;
  }

  private async fetchConversation(id: string, show: boolean | (() => boolean)) {
    const seq = ++this.loadSeq;
    try {
      const [page, conv] = await Promise.all([this.client.listMessages(id), this.client.getConversation(id)]);
      if (seq !== this.loadSeq || this.running) return; // superseded by a newer load or a new question
      this.setConversation(id);
      this.messages = page.items.map((m) => this.fromMessage(m));
      this.setMode(conv.mode ?? "assistant", conv.agentName ?? null, false);
      if (conv.handoffRequestedAt || conv.mode === "human") this.startFollowing(id);
      // An answer still streaming elsewhere (e.g. after a reload) shows as interrupted; refresh to see the final text.
      if (typeof show === "function" ? show() : show) this.renderChat();
    } catch (err) {
      if (seq !== this.loadSeq) return;
      if (err instanceof ApiError && err.status === 404) {
        this.resetChat(false);
        if (this.view === "history") void this.showHistory();
      } else this.showBanner(this.errorText(err));
    }
  }

  private fromMessage(m: Message): ViewMessage {
    return {
      key: newKey(),
      id: m.id,
      role: m.role,
      ...(m.attachments?.length
        ? { images: m.attachments.map((a) => ({ attachmentId: a.id, name: a.name, file: !a.mediaType.startsWith("image/"), size: a.size })) }
        : {}),
      content: m.content,
      citations: m.citations,
      status: m.status,
      feedback: m.feedback,
      phase: null,
      error: null,
      ...blank(),
      suggestions: m.suggestions ?? [],
      author: m.author?.name ?? null,
    };
  }

  // ---------------------------------------------------------------- a person on the team
  /** Listen for a person joining and their replies (after a handoff). */
  private startFollowing(id: string) {
    if (this.follow?.id === id) return;
    this.follow?.abort.abort();
    const abort = new AbortController();
    this.follow = { id, abort };
    void this.client.followConversation(id, (e) => this.onConversationEvent(id, e), abort.signal);
  }

  private stopFollowing() {
    this.follow?.abort.abort();
    this.follow = null;
  }

  private onConversationEvent(id: string, e: ConversationEvent) {
    if (id !== this.conversationId) return;
    if (e.type === "conversation.updated") {
      this.setMode(e.data.conversation.mode ?? "assistant", e.data.conversation.agentName ?? null, true);
      return;
    }
    const m = e.data.message;
    if (this.messages.some((x) => x.id === m.id)) return;
    // Our own message, echoed before the send request returned its id.
    const pending = m.role === "user" ? this.messages.find((x) => x.role === "user" && x.id === null && x.content === m.content) : undefined;
    if (pending) {
      pending.id = m.id;
      return;
    }
    this.append(this.fromMessage(m));
    if (m.role === "assistant") {
      this.announce(m.author ? `${m.author.name}: ${m.content}` : m.content);
      this.ctx.emit("message", { conversationId: id, messageId: m.id, content: m.content, citations: m.citations, ...(m.author ? { author: m.author } : {}) });
    }
  }

  private setMode(mode: "assistant" | "human", agentName: string | null, notify: boolean) {
    const changed = mode !== this.mode || (mode === "human" && agentName !== this.agentName);
    this.mode = mode;
    this.agentName = agentName;
    if (this.built) {
      this.input.placeholder = mode === "human" && agentName ? this.t.messagePerson.replace("{name}", agentName) : this.cfg?.assistant.placeholder || this.t.placeholder;
      this.input.setAttribute("aria-label", this.input.placeholder);
      this.syncAttach();
    }
    if (changed && notify) {
      const text = mode === "human" ? this.t.agentJoined.replace("{name}", agentName ?? "") : this.t.backToAssistant;
      this.append({ key: newKey(), id: null, role: "notice", content: text, citations: [], status: "complete", feedback: null, phase: null, error: null, ...blank() });
      this.announce(text);
    }
  }

  /** In human mode messages go to the person; no AI answer is generated. */
  private async sendToPerson(content: string): Promise<void> {
    const user: ViewMessage = { key: newKey(), id: null, role: "user", content, citations: [], status: "complete", feedback: null, phase: null, error: null, ...blank() };
    this.append(user);
    try {
      const m = await this.client.sendMessage(this.conversationId!, content);
      // The echo on the event stream may have arrived first and appended a copy.
      const echo = this.messages.find((x) => x !== user && x.id === m.id);
      if (echo) {
        this.messages = this.messages.filter((x) => x !== echo);
        this.msgEls.get(echo)?.remove();
      }
      user.id = m.id;
      if (m.content !== content) {
        user.content = m.content;
        this.update(user);
      }
    } catch (err) {
      this.messages = this.messages.filter((x) => x !== user);
      this.msgEls.get(user)?.remove();
      if (err instanceof ApiError && err.status === 409) {
        // The person handed the conversation back in the meantime.
        this.setMode("assistant", null, true);
        return this.send(content);
      }
      this.showBanner(this.errorText(err));
      this.input.value = content;
    }
  }

  private setConversation(id: string | null) {
    if (id !== this.conversationId) {
      for (const u of this.imageUrls.values()) void u.then((x) => x && URL.revokeObjectURL(x));
      this.imageUrls.clear();
    }
    this.conversationId = id;
    this.client.set("conversation", id);
  }

  private resetChat(focus = true) {
    this.loadSeq++; // a load still under way belongs to the conversation being left
    this.resets++;
    this.running?.abort.abort();
    this.running = null;
    this.stopFollowing();
    this.setMode("assistant", null, false);
    this.setConversation(null);
    this.messages = [];
    this.clearPending();
    if (this.view === "chat") this.renderChat();
    this.syncSendButton();
    if (focus && this.view === "chat") this.input.focus();
  }

  private newChat() {
    if (this.running) void this.stop();
    this.view = "chat";
    this.resetChat();
  }

  // ---------------------------------------------------------------- messages
  private messageEl(vm: ViewMessage): HTMLElement {
    const wrap = h("div", { class: `ea-msg ea-msg-${vm.role}` });
    this.fillMessage(wrap, vm);
    this.msgEls.set(vm, wrap);
    return wrap;
  }

  private fillMessage(wrap: HTMLElement, vm: ViewMessage) {
    wrap.replaceChildren();
    if (vm.role === "user") {
      if (vm.images?.length) wrap.appendChild(this.imageRow(vm.images));
      wrap.appendChild(h("div", { class: "ea-bubble", dir: "auto", text: vm.content }));
      return;
    }
    if (vm.role === "notice") {
      if (vm.handoff) wrap.appendChild(this.handoffBox(vm.handoff));
      else if (vm.content) wrap.appendChild(h("div", { class: "ea-system", text: vm.content }));
      return;
    }
    if (vm.author) wrap.appendChild(h("div", { class: "ea-author" }, h("span", { class: "ea-author-dot" }), h("span", { text: vm.author })));
    const t = this.t;
    const streaming = vm.status === "streaming";
    if (vm.tools.length) {
      const list = h("div", { class: "ea-tools" });
      for (const tc of vm.tools) {
        const icon =
          tc.state === "running" ? h("span", { class: "ea-spin" }) : h("span", { html: tc.state === "error" || tc.state === "declined" ? I.x : tc.state === "waiting" ? I.tool : I.ok });
        const label = tc.state === "declined" ? `${tc.title} · ${t.declined}` : tc.title;
        list.appendChild(h("span", { class: `ea-tool${tc.state === "error" ? " ea-tool-error" : ""}` }, icon, h("span", { text: label })));
      }
      wrap.appendChild(list);
    }
    if (vm.confirm) wrap.appendChild(this.confirmCard(vm));
    const busyTool = vm.tools.some((x) => x.state === "running" || x.state === "waiting");
    const content = h("div", { class: `ea-content${streaming && vm.content && !vm.phase && !busyTool ? " ea-caret" : ""}`, dir: "auto" });
    const byIndex = new Map(vm.citations.map((c) => [c.index, c]));
    const shown = citationNumbers(vm.content, streaming ? undefined : new Set(byIndex.keys()));
    if (vm.content) {
      content.appendChild(
        renderMarkdown(vm.content, {
          citation: (n) => this.citationChip(shown.get(n) ?? n, byIndex.get(n), wrap),
        }),
      );
    }
    if (streaming && vm.phase && !busyTool) {
      content.appendChild(
        h("div", { class: "ea-status" }, h("span", { class: "ea-dots", html: "<i></i><i></i><i></i>" }), h("span", { text: vm.phase === "searching" ? t.searching : t.thinking })),
      );
    }
    wrap.appendChild(content);

    if (vm.status === "cancelled") wrap.appendChild(h("div", { class: "ea-note", text: t.stopped }));
    if (vm.error) {
      const err = h("div", { class: "ea-error", role: "alert" }, h("span", { text: vm.error }));
      if (vm.retryText) {
        const retry = h("button", { class: "ea-link-btn", type: "button", text: t.retry });
        retry.addEventListener("click", () => {
          const text = vm.retryText!;
          this.messages = this.messages.filter((m) => m !== vm);
          this.msgEls.get(vm)?.remove();
          void this.send(text, true);
        });
        err.appendChild(retry);
      }
      wrap.appendChild(err);
    }

    if (!streaming && vm.citations.length && this.cfg?.features.sources !== false) {
      const list = h("div", { class: "ea-sources" }, h("div", { class: "ea-sources-label", text: t.sources }));
      const ordered = [...vm.citations].sort((a, b) => (shown.get(a.index) ?? 99 + a.index) - (shown.get(b.index) ?? 99 + b.index));
      for (const c of ordered) {
        const num = shown.get(c.index) ?? c.index;
        const when = c.date ? this.formatDate(c.date) : null;
        const inner = [
          h("b", { text: String(num) }),
          c.verified
            ? h("div", { class: "ea-source-text" }, h("span", { text: c.title }), h("small", { class: "ea-source-verified", text: `✓ ${t.verified}` }))
            : h("span", { text: c.title }),
          ...(when ? [h("time", { class: "ea-source-date", datetime: c.date!, text: when })] : []),
        ];
        const href = c.url ? safeUrl(c.url) : null;
        let item: HTMLElement;
        if (href) item = h("a", { class: "ea-source", href, target: "_blank", rel: "noopener noreferrer", title: c.snippet }, ...inner);
        else if (this.tabsOn()) {
          // A source with no web page (an uploaded file, a written article) opens in the help reader.
          item = h("button", { class: "ea-source", type: "button", title: c.snippet }, ...inner);
          item.addEventListener("click", () => void this.showArticle(c.documentId, "chat"));
        } else item = h("div", { class: "ea-source", title: c.snippet }, ...inner);
        item.dataset.index = String(num);
        list.appendChild(item);
      }
      wrap.appendChild(list);
    }

    if (vm.handoff) wrap.appendChild(this.handoffBox(vm.handoff));
    if (vm.status === "complete" && vm.content && !vm.author) wrap.appendChild(this.actions(vm));
    if (vm.status === "complete" && vm.suggestions.length && !this.running && this.messages.at(-1) === vm) {
      const box = h("div", { class: "ea-followups" }, h("div", { class: "ea-followups-label", text: t.related }));
      for (const q of vm.suggestions) {
        const b = h("button", { class: "ea-followup", type: "button", text: q });
        b.addEventListener("click", () => void this.send(q));
        box.appendChild(b);
      }
      wrap.appendChild(box);
    }
  }

  private handoffBox(ho: { message: string; url: string | null }): HTMLElement {
    const box = h("div", { class: "ea-handoff", role: "status" }, h("span", { text: ho.message }));
    const href = ho.url ? safeUrl(ho.url) : null;
    if (href) box.appendChild(h("a", { href, target: "_blank", rel: "noopener noreferrer", text: href.replace(/^https?:\/\//, "").replace(/\/$/, "") }));
    return box;
  }

  private confirmCard(vm: ViewMessage): HTMLElement {
    const c = vm.confirm!;
    const t = this.t;
    const dl = h("dl");
    for (const [k, v] of Object.entries(c.input).slice(0, 10)) {
      const text = typeof v === "string" ? v : JSON.stringify(v);
      dl.append(h("dt", { text: k }), h("dd", { text: text.length > 200 ? `${text.slice(0, 200)}…` : text }));
    }
    const allow = h("button", { class: "ea-btn ea-btn-primary", type: "button", text: t.allow, disabled: c.busy });
    const deny = h("button", { class: "ea-btn", type: "button", text: t.deny, disabled: c.busy });
    const decide = async (approved: boolean) => {
      c.busy = true;
      this.update(vm);
      try {
        await this.client.toolResult(c.runId, { callId: c.callId, approved });
        const chip = vm.tools.find((x) => x.callId === c.callId);
        if (chip) chip.state = approved ? "running" : "declined";
        vm.confirm = null;
        this.announce(approved ? t.approved : t.declined);
      } catch (err) {
        c.busy = false;
        this.showBanner(this.errorText(err));
      }
      this.update(vm);
    };
    allow.addEventListener("click", () => void decide(true));
    deny.addEventListener("click", () => void decide(false));
    return h(
      "div",
      { class: "ea-confirm", role: "group", "aria-label": t.approvalNeeded },
      h("p", { text: t.approvalNeeded }),
      h("b", { text: c.title }),
      dl.childElementCount ? dl : null,
      h("div", { class: "ea-confirm-row" }, allow, deny),
    );
  }

  private citationChip(n: number, c: Citation | undefined, wrap: HTMLElement): Node | null {
    if (this.cfg?.features.sources === false) return document.createTextNode("");
    const label = c ? `${n}: ${c.title}` : String(n);
    const href = c?.url ? safeUrl(c.url) : null;
    if (href) {
      return h("a", { class: "ea-cite", href, target: "_blank", rel: "noopener noreferrer", title: label, "aria-label": label, text: String(n) });
    }
    const b = h("button", { class: "ea-cite", type: "button", title: label, "aria-label": label, text: String(n) });
    b.addEventListener("click", () => {
      const target = wrap.querySelector<HTMLElement>(`.ea-source[data-index="${n}"]`);
      if (!target) return;
      target.scrollIntoView({ block: "nearest" });
      target.classList.add("ea-flash");
      setTimeout(() => target.classList.remove("ea-flash"), 1200);
    });
    return b;
  }

  private actions(vm: ViewMessage): HTMLElement {
    const t = this.t;
    const row = h("div", { class: "ea-actions" });
    const copy = h("button", { class: "ea-icon-btn", type: "button", html: I.copy, "aria-label": t.copy, title: t.copy });
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(plainText(vm.content));
        copy.innerHTML = I.check;
        copy.title = t.copied;
        this.announce(t.copied);
        setTimeout(() => {
          copy.innerHTML = I.copy;
          copy.title = t.copy;
        }, 1500);
      } catch {
        /* clipboard blocked by the host page's permissions policy */
      }
    });
    row.appendChild(copy);
    if (this.cfg?.features.feedback !== false && vm.id) {
      for (const rating of ["up", "down"] as const) {
        const text = rating === "up" ? t.helpful : t.notHelpful;
        const b = h("button", {
          class: "ea-icon-btn",
          type: "button",
          html: rating === "up" ? I.up : I.down,
          "aria-label": text,
          title: text,
          "aria-pressed": String(vm.feedback === rating),
        });
        b.addEventListener("click", async () => {
          if (vm.feedback === rating) return;
          const prev = vm.feedback;
          vm.feedback = rating;
          this.update(vm);
          try {
            await this.client.feedback(vm.id!, rating);
            this.announce(t.thanks);
          } catch {
            vm.feedback = prev;
            this.update(vm);
          }
        });
        row.appendChild(b);
      }
    }
    return row;
  }

  /** Re-render one message, batched per animation frame (streaming deltas arrive fast). */
  private update(vm: ViewMessage) {
    this.renderQueued.add(vm);
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      const stick = this.nearBottom();
      for (const m of this.renderQueued) {
        const el = this.msgEls.get(m);
        if (el) this.fillMessage(el, m);
      }
      this.renderQueued.clear();
      if (stick) this.scrollToEnd();
    });
  }

  private append(vm: ViewMessage) {
    const prev = this.messages.at(-1);
    this.messages.push(vm);
    if (prev?.suggestions.length) this.update(prev);
    if (this.view !== "chat") return;
    this.body.querySelector(".ea-welcome")?.remove();
    this.body.appendChild(this.messageEl(vm));
    this.scrollToEnd(true);
  }

  private nearBottom(): boolean {
    return this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight < 80;
  }

  private scrollToEnd(force = false) {
    if (force || this.nearBottom()) this.body.scrollTop = this.body.scrollHeight;
  }

  private announce(text: string) {
    this.live.textContent = "";
    setTimeout(() => (this.live.textContent = text), 50);
  }

  // ---------------------------------------------------------------- composer
  private onInput() {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, 150)}px`;
    this.syncSendButton();
  }

  private syncSendButton() {
    const busy = !!this.running;
    this.sendBtn.innerHTML = busy ? I.stop : I.send;
    this.sendBtn.disabled = !busy && !this.input.value.trim() && !this.pending.length;
    const label = busy ? this.t.stop : this.t.send;
    this.sendBtn.setAttribute("aria-label", label);
    this.sendBtn.title = label;
  }

  /**
   * Dictation with the browser's speech recognition: the words appear in the
   * input as they are recognized and are sent only when the user sends them.
   */
  private toggleVoice() {
    if (this.recognition) {
      this.recognition.stop();
      return;
    }
    const Ctor = speechRecognition();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = this.ctx.options.locale ?? navigator.language;
    rec.interimResults = true;
    rec.continuous = false;
    const before = this.input.value.trim();
    rec.onresult = (e) => {
      let heard = "";
      for (let i = 0; i < e.results.length; i++) heard += e.results[i]![0]!.transcript;
      this.input.value = before ? `${before} ${heard.trim()}` : heard.trim();
      this.onInput();
    };
    const done = () => {
      if (this.recognition !== rec) return;
      this.recognition = null;
      this.micBtn.classList.remove("ea-mic-on");
      this.micBtn.setAttribute("aria-pressed", "false");
      this.applyLabels();
      if (this.opened || this.ctx.options.inline) this.input.focus();
    };
    rec.onend = done;
    rec.onerror = (e) => {
      // Microphone permission refused or no speech service: hide the button for this page.
      if (e.error === "not-allowed" || e.error === "service-not-allowed") this.micBtn.hidden = true;
      done();
    };
    this.recognition = rec;
    this.micBtn.classList.add("ea-mic-on");
    this.micBtn.setAttribute("aria-pressed", "true");
    this.applyLabels();
    try {
      rec.start();
    } catch {
      done();
    }
  }

  private submit() {
    this.recognition?.stop();
    const images = this.mode === "assistant" ? this.pending : [];
    const text = this.input.value.trim() || (images.some((p) => !p.image) ? this.t.fileQuestion : images.length ? this.t.imageQuestion : "");
    if (!text || this.running || this.sendWaiting) return;
    this.input.value = "";
    this.pending = [];
    this.renderTray();
    this.onInput();
    void this.send(text, false, images);
  }

  // ---------------------------------------------------------------- images and files
  private canAttach(): boolean {
    const f = this.cfg?.features;
    return !!(f?.attachments || f?.files) && this.mode === "assistant" && this.view === "chat";
  }

  private syncAttach() {
    if (!this.built) return;
    this.attachBtn.hidden = !this.canAttach();
    const f = this.cfg?.features;
    this.fileInput.accept = [...(f?.attachments ? ATTACHMENT_IMAGE_TYPES : []), ...(f?.files ? [...ATTACHMENT_FILE_TYPES, ...ATTACHMENT_FILE_EXTENSIONS] : [])].join(",");
    if (this.attachBtn.hidden && this.pending.length && this.mode !== "assistant") this.clearPending();
  }

  private async addFiles(files: Blob[]) {
    const t = this.t;
    const f = this.cfg?.features;
    for (const file of files) {
      if (this.pending.length >= ATTACHMENTS_PER_MESSAGE) {
        this.showBanner((f?.files ? t.tooManyFiles : t.tooManyImages).replace("{n}", String(ATTACHMENTS_PER_MESSAGE)));
        break;
      }
      const name = (file as File).name || "";
      if (f?.attachments && file.type.startsWith("image/")) {
        const blob = await prepareImage(file).catch(() => null);
        if (blob) {
          this.pending.push({ key: newKey(), blob, name: name || "image", url: URL.createObjectURL(blob), image: true });
          continue;
        }
      } else if (f?.files && isReadableFile(file)) {
        if (file.size > ATTACHMENT_FILE_MAX_BYTES) this.showBanner(t.fileTooLarge);
        else this.pending.push({ key: newKey(), blob: file, name: name || "file", url: null, image: false });
        continue;
      }
      this.showBanner(f?.files ? t.fileUnsupported : t.imageUnsupported);
    }
    this.renderTray();
    this.syncSendButton();
    this.input.focus();
  }

  private clearPending() {
    for (const p of this.pending) if (p.url) URL.revokeObjectURL(p.url);
    this.pending = [];
    if (this.built) {
      this.renderTray();
      this.syncSendButton();
    }
  }

  private renderTray() {
    this.tray.replaceChildren(
      ...this.pending.map((p) => {
        const what = p.image ? this.t.removeImage : this.t.removeFile;
        const remove = h("button", { class: "ea-tray-x", type: "button", html: I.x, "aria-label": `${what}: ${p.name}`, title: what });
        remove.addEventListener("click", () => {
          if (p.url) URL.revokeObjectURL(p.url);
          this.pending = this.pending.filter((x) => x !== p);
          this.renderTray();
          this.syncSendButton();
          this.input.focus();
        });
        if (p.image) return h("div", { class: "ea-tray-item" }, h("img", { src: p.url!, alt: p.name }), remove);
        return h("div", { class: "ea-tray-item ea-tray-file" }, this.fileLabel(p.name, p.blob.size), remove);
      }),
    );
    this.tray.hidden = !this.pending.length;
  }

  /** Icon, name and "PDF · 240 KB" of a file. */
  private fileLabel(name: string | null, size: number | undefined): HTMLElement {
    const meta = [fileKind(name), size ? fileSize(size) : ""].filter(Boolean).join(" · ");
    return h("span", { class: "ea-file-label" }, h("span", { class: "ea-file-icon", html: I.file }), h("span", { class: "ea-file-text" }, h("b", { text: name || "file" }), meta ? h("small", { text: meta }) : null));
  }

  /** Thumbnails and file cards on a user message; stored ones are fetched with the session token. */
  private imageRow(images: NonNullable<ViewMessage["images"]>): HTMLElement {
    const row = h("div", { class: "ea-images" });
    const stored = (id: string): Promise<string | null> | null => {
      if (!this.conversationId) return null;
      let p = this.imageUrls.get(id);
      if (!p) {
        p = this.client
          .attachmentBlob(this.conversationId, id)
          .then((b) => URL.createObjectURL(b))
          .catch(() => null);
        this.imageUrls.set(id, p);
      }
      return p;
    };
    for (const im of images) {
      if (im.file) {
        // A file: downloaded on click (a plain link could not send the session token).
        const card = h("button", { class: "ea-file", type: "button", title: im.name ?? "" }, this.fileLabel(im.name, im.size ?? im.blob?.size));
        card.addEventListener("click", async () => {
          const url = im.blob ? URL.createObjectURL(im.blob) : im.attachmentId ? await stored(im.attachmentId) : null;
          if (!url) return;
          const a = h("a", { href: url, download: im.name || "file" });
          a.click();
          if (im.blob) setTimeout(() => URL.revokeObjectURL(url), 10_000);
        });
        row.appendChild(card);
        continue;
      }
      const img = h("img", { alt: im.name || this.t.attachedImage, loading: "lazy" });
      const link = h("a", { class: "ea-image", target: "_blank", rel: "noopener" }, img);
      const show = (url: string | null) => {
        if (!url) return link.replaceWith(h("span", { class: "ea-image ea-image-missing", text: this.t.attachedImage }));
        img.src = url;
        link.setAttribute("href", url);
      };
      if (im.url) show(im.url);
      else if (im.attachmentId) void stored(im.attachmentId)?.then(show);
      row.appendChild(link);
    }
    return row;
  }

  /** A source's date in the visitor's language ("20 nov 2026"); date-only values stay on their calendar day. */
  private formatDate(iso: string): string | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})(T.*)?$/.exec(iso);
    if (!m) return null;
    const d = m[4] ? new Date(iso) : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (Number.isNaN(d.getTime())) return null;
    try {
      return new Intl.DateTimeFormat(this.lang, { day: "numeric", month: "short", year: "numeric" }).format(d);
    } catch {
      return iso.slice(0, 10);
    }
  }

  /** Built-in steps in the widget's language; the server's titles are in English. */
  private stepTitle(name: string, title: string): string {
    const t = this.t;
    const builtin: Record<string, string> = { search_knowledge: t.stepSearch, handoff_to_human: t.stepHandoff, open_playbook: t.stepPlaybook, remember: t.memoryUpdated, forget: t.memoryUpdated };
    return builtin[name] ?? title;
  }

  private pageContext(): PageContext | undefined {
    const auto: PageContextInput = this.ctx.options.pageContext ? { url: location.href.split("#")[0], title: document.title } : {};
    const merged: PageContextInput = { ...auto, ...this.context, locale: this.context.locale ?? navigator.language };
    const clip = (s: string | undefined, n: number) => (s ? s.slice(0, n) : undefined);
    const ctx: PageContext = {};
    if (merged.url) ctx.url = clip(merged.url, 2048);
    if (merged.title) ctx.title = clip(merged.title, 300);
    if (merged.locale) ctx.locale = clip(merged.locale, 35);
    // Always sent (not page data): lets the assistant say what "today" is for this visitor.
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) ctx.timeZone = tz.slice(0, 64);
    } catch {
      /* very old browser: the server falls back to UTC */
    }
    if (merged.attributes) {
      ctx.attributes = Object.fromEntries(
        Object.entries(merged.attributes)
          .slice(0, 20)
          .map(([k, v]) => [k.slice(0, 64), String(v).slice(0, 500)]),
      );
    }
    return Object.keys(ctx).length ? ctx : undefined;
  }

  private async send(text: string, isRetry = false, images: PendingFile[] = []): Promise<void> {
    if (this.running || this.sendWaiting) return;
    // A question asked while the conversation is still loading waits for it, so it shows after
    // the history it continues; anything loading after that is then out of date.
    if (this.pendingLoad) {
      const conversation = this.conversationId;
      const resets = this.resets;
      this.sendWaiting = true;
      try {
        await this.pendingLoad;
      } finally {
        this.sendWaiting = false;
      }
      if (this.running) return;
      if (this.resets !== resets || this.conversationId !== conversation) {
        // The visitor left that conversation meanwhile (a new chat, another one, another identity):
        // the question goes nowhere else; it is put back in the box to send again.
        if (!isRetry && !this.input.value) {
          this.input.value = text;
          this.onInput();
        }
        return;
      }
      this.renderChat();
    }
    this.loadSeq++;
    if (this.view !== "chat") this.renderChat();
    const content = text.slice(0, 4000);
    if (this.mode === "human" && this.conversationId) return this.sendToPerson(content);
    const user: ViewMessage = {
      key: newKey(),
      id: null,
      role: "user",
      content,
      citations: [],
      status: "complete",
      feedback: null,
      phase: null,
      error: null,
      ...blank(),
      ...(images.length ? { images: images.map((p) => (p.image ? { url: p.url ?? undefined, name: p.name } : { blob: p.blob, name: p.name, file: true, size: p.blob.size })) } : {}),
    };
    if (!isRetry || this.messages.at(-1)?.content !== content) this.append(user);
    const vm: ViewMessage = { key: newKey(), id: null, role: "assistant", content: "", citations: [], status: "streaming", feedback: null, phase: "searching", error: null, ...blank() };
    this.append(vm);
    const abort = new AbortController();
    this.running = { runId: null, abort, vm };
    this.syncSendButton();

    try {
      await this.ready();
      let conversationId = this.conversationId;
      if (!conversationId) {
        conversationId = (await this.client.createConversation()).id;
        this.setConversation(conversationId);
      }
      const key = this.client.newIdempotencyKey();
      let attachmentIds: string[] = [];
      const upload = async (conv: string) => {
        attachmentIds = [];
        for (const p of images) attachmentIds.push((await this.client.uploadAttachment(conv, p.blob, p.name)).id);
      };
      let created;
      try {
        await upload(conversationId);
        created = await this.client.createRun(conversationId, content, this.pageContext(), key, this.toolDefs(), attachmentIds);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && (err.details as { mode?: string } | null)?.mode === "human") {
          // A person took over in the meantime: deliver the message to them instead.
          const conv = await this.client.getConversation(conversationId);
          this.running = null;
          for (const x of [user, vm]) {
            this.messages = this.messages.filter((m) => m !== x);
            this.msgEls.get(x)?.remove();
          }
          this.syncSendButton();
          this.setMode("human", conv.agentName ?? null, true);
          this.startFollowing(conversationId);
          return this.sendToPerson(content);
        }
        if (!(err instanceof ApiError && err.status === 404)) throw err;
        // Conversation was deleted elsewhere: start a new one transparently.
        conversationId = (await this.client.createConversation()).id;
        this.setConversation(conversationId);
        await upload(conversationId);
        created = await this.client.createRun(conversationId, content, this.pageContext(), key, this.toolDefs(), attachmentIds);
      }
      if (created.userMessage.content !== user.content) {
        // The server masked personal data: show what was actually stored.
        user.content = created.userMessage.content;
        this.update(user);
      }
      user.id = created.userMessage.id;
      this.running.runId = created.run.id;
      await this.client.streamRun(created.run.id, (e) => this.onEvent(vm, e), abort.signal);
      if (abort.signal.aborted && vm.status === "streaming") vm.status = "cancelled";
    } catch (err) {
      vm.status = "failed";
      vm.phase = null;
      vm.error = this.errorText(err);
      vm.retryText = content;
      this.ctx.emit("error", {
        code: err instanceof ApiError ? err.code : "unknown",
        message: vm.error,
        ...(err instanceof ApiError && err.requestId ? { requestId: err.requestId } : {}),
      });
    } finally {
      if (this.running?.cancelTimer) clearTimeout(this.running.cancelTimer);
      if (this.running?.vm === vm) this.running = null;
      if (vm.status === "streaming") vm.status = "failed";
      this.update(vm);
      this.syncSendButton();
    }
  }

  private onEvent(vm: ViewMessage, e: RunEvent) {
    switch (e.type) {
      case "retrieval.completed":
        vm.phase = "thinking";
        break;
      case "message.started":
        vm.id = e.data.messageId;
        break;
      case "message.delta":
        vm.phase = null;
        vm.content += e.data.text;
        break;
      case "message.completed": {
        const m = e.data.message;
        Object.assign(vm, { id: m.id, content: m.content, citations: m.citations, status: m.status, phase: null });
        break;
      }
      case "run.completed":
        if (vm.status === "streaming") vm.status = "complete";
        this.announce(`${this.t.answerReady}. ${plainText(vm.content)}`);
        this.ctx.emit("message", { conversationId: this.conversationId, messageId: vm.id, content: vm.content, citations: vm.citations });
        break;
      case "run.failed":
        vm.status = "failed";
        vm.phase = null;
        vm.error = e.data.message;
        vm.retryText = this.precedingUserText(vm);
        break;
      case "run.cancelled":
        vm.status = "cancelled";
        vm.phase = null;
        vm.confirm = null;
        break;
      case "tool.started":
        vm.tools.push({ callId: e.data.callId, title: this.stepTitle(e.data.name, e.data.title), state: "running" });
        this.ctx.emit("tool", { name: e.data.name, title: e.data.title, state: "started" });
        break;
      case "tool.completed": {
        const chip = vm.tools.find((x) => x.callId === e.data.callId);
        if (chip && chip.state !== "declined") chip.state = e.data.isError ? "error" : "done";
        vm.phase = "thinking";
        this.ctx.emit("tool", { name: e.data.name, state: e.data.isError ? "failed" : "completed" });
        break;
      }
      case "tool.input_required":
        if (vm.tools.some((x) => x.callId === e.data.callId)) break; // replayed after a reconnect
        if (e.data.kind === "client") {
          vm.tools.push({ callId: e.data.callId, title: this.ctx.tools.get(e.data.name)?.description.split(/[.\n]/)[0]?.slice(0, 60) || e.data.title, state: "running" });
          void this.runPageTool(e.runId, e.data.callId, e.data.name, e.data.input);
        } else {
          vm.tools.push({ callId: e.data.callId, title: e.data.title, state: "waiting" });
          vm.confirm = { runId: e.runId, callId: e.data.callId, title: e.data.title, input: e.data.input, busy: false };
          this.announce(`${this.t.approvalNeeded} ${e.data.title}`);
        }
        break;
      case "message.suggestions":
        vm.suggestions = e.data.suggestions.slice(0, 4);
        break;
      case "handoff.requested":
        vm.handoff = { message: e.data.message, url: e.data.url };
        this.ctx.emit("handoff", { conversationId: this.conversationId, trigger: "assistant", ...vm.handoff });
        if (this.conversationId) this.startFollowing(this.conversationId);
        break;
    }
    this.update(vm);
  }

  /** Definitions of the page's registered tools, sent with each question. */
  private toolDefs(): ClientToolDef[] | undefined {
    const defs = [...this.ctx.tools.values()].slice(0, 20).map((tool) => ({
      name: tool.name,
      description: String(tool.description).slice(0, 1024),
      parameters: tool.parameters ?? { type: "object", properties: {} },
    }));
    return defs.length ? defs : undefined;
  }

  private async runPageTool(runId: string, callId: string, name: string, input: Record<string, unknown>) {
    const tool = this.ctx.tools.get(name);
    let body: { callId: string; output: unknown; isError?: boolean };
    if (!tool) body = { callId, output: `The tool "${name}" is not available on this page.`, isError: true };
    else {
      try {
        let timer = 0;
        const output = await Promise.race([
          Promise.resolve().then(() => tool.handler(input)),
          new Promise((_, reject) => (timer = window.setTimeout(() => reject(new Error("timed out")), 60_000))),
        ]).finally(() => clearTimeout(timer));
        body = { callId, output: output === undefined ? null : JSON.parse(JSON.stringify(output)) };
      } catch (err) {
        body = { callId, output: err instanceof Error ? err.message : String(err), isError: true };
      }
    }
    try {
      await this.client.toolResult(runId, body);
    } catch (err) {
      console.warn("[embed-assistant] could not send tool result", err);
    }
  }

  private async requestHandoff() {
    if (this.handoffBtn.disabled) return;
    this.handoffBtn.disabled = true;
    try {
      await this.ready();
      if (this.view !== "chat") this.renderChat();
      let conversationId = this.conversationId;
      if (!conversationId) {
        conversationId = (await this.client.createConversation()).id;
        this.setConversation(conversationId);
      }
      const r = await this.client.handoff(conversationId);
      const notice: ViewMessage = {
        key: newKey(), id: null, role: "notice", content: "", citations: [], status: "complete", feedback: null, phase: null, error: null,
        ...blank(), handoff: { message: r.message, url: r.url },
      };
      this.append(notice);
      this.announce(r.message);
      this.ctx.emit("handoff", { conversationId, trigger: "visitor", message: r.message, url: r.url });
      this.startFollowing(conversationId);
    } catch (err) {
      this.showBanner(err instanceof ApiError && err.code === "rate_limited" ? this.errorText(err) : this.t.handoffFailed);
    } finally {
      this.handoffBtn.disabled = false;
    }
  }

  private precedingUserText(vm: ViewMessage): string | undefined {
    const i = this.messages.indexOf(vm);
    for (let j = i - 1; j >= 0; j--) if (this.messages[j]!.role === "user") return this.messages[j]!.content;
    return undefined;
  }

  private async stop() {
    const r = this.running;
    if (!r) return;
    if (r.runId) {
      // Ask the server to stop; the stream then ends with run.cancelled. Fall back to a local abort.
      r.cancelTimer = window.setTimeout(() => r.abort.abort(), 4000);
      try {
        await this.client.cancelRun(r.runId);
      } catch {
        r.abort.abort();
      }
    } else r.abort.abort();
  }

  private errorText(err: unknown): string {
    const t = this.t;
    if (err instanceof ApiError) {
      if (err.status === 0) return t.errorNetwork;
      if (err.code === "rate_limited") return t.errorRateLimited;
      if (err.code === "budget_exceeded" || err.code === "model_unavailable") return t.errorBudget;
      if (err.code === "origin_not_allowed") return t.errorUnavailable;
      if (err.code === "conflict") return err.message;
    }
    return t.errorGeneric;
  }
}

window.__embedAssistantMount = (ctx) => new App(ctx).handle;
