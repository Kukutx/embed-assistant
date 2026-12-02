/**
 * The chat UI, loaded lazily by loader.ts. Plain DOM + Shadow DOM: no framework,
 * so it works on any page and never conflicts with the host's own libraries.
 *
 * This file is the shell: the panel and its header ("more" menu, handoff button), opening and closing,
 * focus, the view on screen and the help center tabs. The rest:
 *   chat/controller.ts, chat/human.ts   the conversation, its answers, a person on the team (no DOM)
 *   chat/message-view.ts                the messages on screen
 *   composer.ts                         input, attachments, dictation, footer notice
 *   views/home.ts, help.ts, history.ts  start screen, help center, conversation list
 */
import { ApiError, Client } from "./client.js";
import { ChatController, type ChatView } from "./chat/controller.js";
import { MessageView } from "./chat/message-view.js";
import { Composer } from "./composer.js";
import { I, h, label } from "./dom.js";
import { errorText } from "./format.js";
import { stringsFor, type Strings } from "./i18n.js";
import { DEFAULT_ACCENT, lookIcon, renderLauncher, resolveLook, safeImageUrl, type AppHandle, type MountContext, type UserTokenProvider, type WidgetOptions } from "./shared.js";
import { Nav, tabsOn, type Env, type Screen, type Tab } from "./state.js";
import { STYLES } from "./styles.js";
import { applyTheme, resolveTheme, setStyle } from "./theme.js";
import { HelpView } from "./views/help.js";
import { showHistory } from "./views/history.js";
import { linkList, welcome, type HomeDeps } from "./views/home.js";

/** Languages written right to left: the panel mirrors for them. */
const RTL = new Set(["ar", "he", "fa", "ur", "yi", "ps", "ckb", "dv", "sd", "ug"]);
/** When the panel fills the screen (phones, short or zoomed windows). Same media query as in styles.ts. */
const FULLSCREEN = "(max-width: 640px), (max-height: 500px)";
/** Key of the history entry added while the full-screen chat is open (Back closes the chat). */
const HISTORY_KEY = "embedAssistantChat";

/**
 * The texts for the first language the widget ships, with the host's own wording on top.
 * With your own wording for a language it does not ship, that language is the one used.
 */
function texts(o: WidgetOptions, ...candidates: (string | null | undefined)[]): { t: Strings; lang: string } {
  const base = stringsFor(...candidates);
  const own = o.strings;
  if (!own) return base;
  const t = { ...base.t };
  for (const [k, v] of Object.entries(own)) if (k in t && typeof v === "string" && v.trim()) (t as unknown as Record<string, string>)[k] = v.slice(0, 500);
  const asked = o.locale?.toLowerCase().split(/[-_]/)[0];
  return { t, lang: asked && /^[a-z]{2,3}$/.test(asked) ? asked : base.lang };
}

class App {
  private readonly client: Client;
  private readonly env: Env;
  private readonly nav = new Nav();
  private readonly chat: ChatController;
  private opened = false;
  private expanded = false;
  private built = false;
  private configPromise: Promise<void> | null = null;
  private mediaDark = window.matchMedia?.("(prefers-color-scheme: dark)");
  private mediaFull = window.matchMedia?.(FULLSCREEN);
  private mediaCoarse = window.matchMedia?.("(pointer: coarse)");
  /** The last input was a pointer (mouse, touch), not the keyboard. */
  private pointerInput = false;
  /** The next open() is the automatic one at page load: it must not move focus. */
  private autoOpen: boolean;
  /** Marker of the history entry pushed while the full-screen chat is open. */
  private historyMark: string | null = null;
  /** View changes when the banner was shown: it goes away on the next one. */
  private bannerMoves = -1;

  // Built on first open
  private composer!: Composer;
  // The messages on screen
  private list!: MessageView;
  private help!: HelpView;
  private screen!: Screen;
  private home!: HomeDeps;
  private panel!: HTMLDivElement;
  private body!: HTMLDivElement;
  private titleText!: HTMLHeadingElement;
  private titleBox!: HTMLDivElement;
  private subtitle!: HTMLParagraphElement;
  private avatar!: HTMLDivElement;
  private backBtn!: HTMLButtonElement;
  private handoffBtn!: HTMLButtonElement;
  private menuBtn!: HTMLButtonElement;
  private menu!: HTMLDivElement;
  private newBtn!: HTMLButtonElement;
  private historyBtn!: HTMLButtonElement;
  private expandBtn!: HTMLButtonElement;
  private closeBtn!: HTMLButtonElement;
  private bannerSlot!: HTMLDivElement;
  private tabBar!: HTMLElement;
  private tabBtns!: Record<Tab, HTMLButtonElement>;
  private live!: HTMLDivElement;

  constructor(private readonly ctx: MountContext) {
    const o = ctx.options;
    const client = (this.client = new Client(o.apiBase, o.widgetId, o.locale ?? navigator.language, o.storage));
    this.env = { ...texts(o, o.locale, navigator.language), cfg: null, vars: null };
    if (ctx.initial.identify) client.setTokenProvider(ctx.initial.identify);
    this.chat = new ChatController({ client, ctx, env: this.env, ready: () => this.ready(), view: this.chatView() }, ctx.initial.context);
    this.autoOpen = o.open;
  }

  // ---------------------------------------------------------------- public handle
  readonly handle: AppHandle = {
    open: () => this.open(),
    close: () => this.close(),
    toggle: () => (this.opened ? this.close() : this.open()),
    ask: (q) => {
      this.open();
      void this.ready().then(() => this.chat.send(q));
    },
    setContext: (ctx) => {
      this.chat.context = { ...this.chat.context, ...ctx };
    },
    identify: (p) => this.identify(p),
    search: async (q, limit) => (await this.client.search(q, limit)).results,
    showHelp: (o) => {
      this.open();
      void this.ready().then(() => {
        // Without the help center there is nothing to show beyond the chat itself.
        if (!tabsOn(this.env)) return;
        if (o?.articleId) return void this.help.article(o.articleId, "help");
        this.help.open((o?.query ?? "").trim().slice(0, 500));
      });
    },
    destroy: () => {
      this.chat.disconnect();
      this.composer?.recognition?.abort();
      this.chat.human.unfollow();
      window.removeEventListener("popstate", this.onPopState);
      this.panel?.remove();
    },
    isOpen: () => this.opened,
  };

  /** How the conversation reaches the panel. */
  private chatView(): ChatView {
    return {
      added: (vm) => this.list.add(vm),
      removed: (vm) => this.list.remove(vm),
      changed: (vm) => this.list.update(vm),
      showChat: () => this.renderChat(),
      inChat: () => this.nav.view === "chat",
      refreshHistory: () => {
        if (this.nav.view === "history") void showHistory(this.screen, this.chat);
      },
      busy: () => this.composer.syncSendButton(),
      follow: () => (this.list.following = true),
      restore: (text) => this.composer.restore(text),
      putBack: (text) => this.composer.putBack(text),
      announce: (text) => this.announce(text),
      banner: (text) => this.showBanner(text),
      syncHandoff: () => this.syncHandoff(),
      modeChanged: () => {
        if (!this.built) return;
        this.composer.syncPlaceholder();
        this.syncHandoff();
        this.composer.syncAttach();
      },
      cleared: (focus) => {
        this.syncHandoff();
        this.composer.clearPending();
        if (this.nav.view === "chat") this.renderChat();
        this.composer.syncSendButton();
        if (focus && this.nav.view === "chat") this.composer.input.focus();
      },
    };
  }

  private identify(p: UserTokenProvider | null) {
    const wasUser = this.client.subjectKind === "user";
    this.client.setTokenProvider(p);
    // Switching identity means a different owner: start from a clean slate.
    if (wasUser || p) {
      this.chat.forget();
      if (this.built) {
        // Signed-in visitors may read more of the knowledge.
        this.help.reset();
        this.chat.reset(false); // a call from the page: focus stays where it is
        // An article or list the previous visitor could read must not stay on screen.
        if (this.nav.view === "article" || this.nav.view === "help") this.showHome();
      }
    }
  }

  private ready(): Promise<void> {
    this.configPromise ??= this.client
      .config()
      .then((cfg) => {
        this.env.cfg = cfg;
        // The widget's storage setting (session or local) applies from here: the conversation is read again.
        this.chat.reread();
        Object.assign(this.env, texts(this.ctx.options, this.ctx.options.locale, cfg.defaultLocale, navigator.language));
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
    const { chat, nav } = this;
    const auto = this.autoOpen;
    this.autoOpen = false;
    // Desktop opens from the visitor take focus into the view (see focusView).
    const desktop = !this.ctx.options.inline && !auto && !this.mediaFull?.matches && !this.mediaCoarse?.matches;
    this.opened = true;
    // The host page may have changed its colours since the last time.
    this.applyTheme();
    this.panel.classList.add("ea-open");
    this.panel.setAttribute("aria-hidden", "false");
    this.syncLauncher();
    this.pushHistory();
    this.ctx.emit("open");
    this.ready()
      .then(async () => {
        if (tabsOn(this.env) && nav.view === "chat" && !chat.messages.length && !chat.running) {
          // Help center tabs: open on Home, with the last conversation ready to continue. If the
          // visitor goes somewhere else meanwhile, they stay there (and see it, if they went to the chat).
          const moves = nav.moves;
          if (chat.conversationId) await chat.load(chat.conversationId, () => nav.moves !== moves && nav.view === "chat");
          if (nav.moves === moves && nav.view === "chat" && !chat.running) {
            this.showHome();
            // Home hides the input: focus moves on, unless the visitor already went elsewhere.
            const active = this.ctx.root.activeElement;
            if (desktop && this.opened && (!active || active === this.composer.input || active === this.ctx.launcher)) this.focusView();
          }
        } else if (chat.conversationId && chat.messages.length === 0) {
          // With the tabs, the visitor may be in Help or Messages: restore the conversation without leaving them.
          await chat.load(chat.conversationId, () => !tabsOn(this.env) || nav.view === "chat");
        }
        else if (!chat.messages.length && nav.view === "chat") this.renderChat();
      })
      .catch((err) => this.showBanner(errorText(this.env.t, err)));
    // Inline and automatic opens never take focus from the page. On touch screens, focusing the
    // input would pop the keyboard over the greeting: the close button takes focus instead.
    if (this.ctx.options.inline || auto) return;
    if (desktop) requestAnimationFrame(() => this.focusView());
    else requestAnimationFrame(() => this.closeBtn.focus({ preventScroll: true }));
  }

  /** Focus on a desktop open: the input if shown, else the view's search box or first control, else the close button. */
  private focusView() {
    const el = this.composer.footer.hidden
      ? (this.body.querySelector<HTMLElement>(".ea-search-input") ?? this.body.querySelector<HTMLElement>("button:not([hidden]),a[href],input,textarea") ?? this.closeBtn)
      : this.composer.input;
    el.focus({ preventScroll: true });
  }

  private close() {
    if (!this.opened || this.ctx.options.inline) return;
    this.opened = false;
    this.composer.recognition?.abort();
    this.closeMenu(false);
    this.panel.classList.remove("ea-open");
    this.panel.setAttribute("aria-hidden", "true");
    this.syncLauncher();
    this.popHistory();
    this.ctx.emit("close");
    const active = this.ctx.root.activeElement as HTMLElement | null;
    if (active && (this.panel.contains(active) || active === this.ctx.launcher)) {
      // Keyboard: back to the launcher. Pointer: no focus ring left on the launcher.
      if (this.pointerInput) active.blur();
      else this.ctx.launcher?.focus({ preventScroll: true });
    }
  }

  /** Full screen: a history entry, so the phone's Back button closes the chat instead of leaving the page. */
  private pushHistory() {
    if (this.ctx.options.inline || !this.mediaFull?.matches || this.historyMark) return;
    const state: unknown = history.state;
    if (state !== null && typeof state !== "object") return; // a router's own value: leave it alone
    const mark = `${Date.now()}`;
    try {
      history.pushState({ ...(state as Record<string, unknown> | null), [HISTORY_KEY]: mark }, "");
      this.historyMark = mark;
    } catch {
      /* history not available (sandboxed frame) */
    }
  }

  /** After a close from the UI: drop the entry, if it is still the current one. */
  private popHistory() {
    const mark = this.historyMark;
    this.historyMark = null;
    if (mark && (history.state as Record<string, unknown> | null)?.[HISTORY_KEY] === mark) history.back();
  }

  private readonly onPopState = () => {
    if (!this.historyMark || (history.state as Record<string, unknown> | null)?.[HISTORY_KEY] === this.historyMark) return;
    this.historyMark = null; // the entry is already gone
    this.close();
  };

  private syncLauncher() {
    const full = !this.ctx.options.inline && !!this.mediaFull?.matches;
    if (this.built) {
      // A modal dialog only while it covers the page.
      if (full) this.panel.setAttribute("aria-modal", "true");
      else this.panel.removeAttribute("aria-modal");
    }
    const l = this.ctx.launcher;
    if (!l) return;
    // Also sets aria-expanded and the button's name (which never changes).
    renderLauncher(l, resolveLook(this.ctx.options, this.env.cfg?.theme), this.opened);
    // Full screen: the panel has its own close button.
    l.style.display = this.opened && full ? "none" : "";
  }

  // ---------------------------------------------------------------- DOM construction
  private build() {
    this.built = true;
    const { ctx, env, nav, chat, client } = this;
    // First, so the theme's sheets override its defaults. Constructed stylesheets also work under a strict CSP.
    setStyle(ctx.root, "base", STYLES, true);

    this.titleText = h("h2", { text: "" });
    this.subtitle = h("p", { class: "ea-subtitle", hidden: true });
    this.titleBox = h("div", { class: "ea-title-text" }, this.titleText, this.subtitle);
    this.avatar = h("div", { class: "ea-avatar" });
    this.backBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.back, hidden: true, "data-role": "back" });
    this.handoffBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.person, hidden: true });
    // "More" menu: new conversation and history, so the title keeps its room.
    this.newBtn = h("button", { class: "ea-menu-item", type: "button", role: "menuitem", tabindex: "-1", html: I.compose }, h("span"));
    this.historyBtn = h("button", { class: "ea-menu-item", type: "button", role: "menuitem", tabindex: "-1", html: I.history }, h("span"));
    this.menu = h("div", { class: "ea-menu", role: "menu", id: "ea-menu", hidden: true }, this.newBtn, this.historyBtn);
    this.menuBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.more, "aria-haspopup": "menu", "aria-expanded": "false", "aria-controls": "ea-menu" });
    this.expandBtn = h("button", { class: "ea-icon-btn ea-expand", type: "button", html: I.expand });
    const closeBtn = (this.closeBtn = h("button", { class: "ea-icon-btn", type: "button", html: I.close }));
    closeBtn.dataset.role = "close";

    const body = (this.body = h("div", { class: "ea-body", role: "log", "aria-live": "off", tabindex: "-1" }));
    this.bannerSlot = h("div");
    const composer = (this.composer = new Composer({
      env,
      nav,
      chat,
      locale: ctx.options.locale,
      banner: (text) => this.showBanner(text),
      clearBanner: () => this.clearBanner(),
      labels: () => this.applyLabels(),
      isOpen: () => this.opened || !!ctx.options.inline,
    }));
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
        h("div", { class: "ea-title" }, this.avatar, this.titleBox),
        this.handoffBtn,
        h("div", { class: "ea-menu-wrap" }, this.menuBtn, this.menu),
        this.expandBtn,
        closeBtn,
      ),
      body,
      this.bannerSlot,
      composer.footer,
      this.tabBar,
      this.live,
    );
    ctx.root.appendChild(this.panel);
    if (ctx.options.inline) {
      // Part of the page: no dialog semantics, no close or expand.
      this.panel.classList.add("ea-inline");
      this.panel.setAttribute("role", "region");
      closeBtn.hidden = true;
      this.expandBtn.hidden = true;
    }

    // The views
    const screen = (this.screen = { env, nav, client, body, chrome: () => this.chrome(), banner: (text) => this.showBanner(text), newChat: () => this.newChat() });
    const help = (this.help = new HelpView(screen));
    const home = (this.home = { env, chat, showChat: () => this.showChat(), search: (q) => help.open(q) });
    this.list = new MessageView(body, {
      env,
      nav,
      chat,
      client,
      ctx,
      announce: (text) => this.announce(text),
      openArticle: (id) => void help.article(id, "chat"),
      start: () => welcome(home),
      links: () => linkList(env),
    });

    // events
    // Pointer or keyboard: decides where focus goes when the panel closes.
    ctx.root.addEventListener("pointerdown", () => (this.pointerInput = true), true);
    ctx.root.addEventListener("keydown", () => (this.pointerInput = false), true);
    window.addEventListener("popstate", this.onPopState);
    closeBtn.addEventListener("click", () => this.close());
    this.newBtn.addEventListener("click", () => {
      this.closeMenu(false);
      this.newChat();
    });
    this.historyBtn.addEventListener("click", () => {
      this.closeMenu(false);
      void showHistory(screen, chat);
    });
    this.menuBtn.addEventListener("click", () => (this.menu.hidden ? this.openMenu() : this.closeMenu(true)));
    this.menuBtn.addEventListener("keydown", (e) => {
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && this.menu.hidden) {
        e.preventDefault();
        this.openMenu(e.key === "ArrowUp");
      }
    });
    this.menu.addEventListener("keydown", (e) => this.menuKey(e));
    this.menu.addEventListener("focusout", (e) => {
      if (!this.menu.contains(e.relatedTarget as Node | null) && e.relatedTarget !== this.menuBtn) this.closeMenu(false);
    });
    ctx.root.addEventListener("pointerdown", (e) => {
      if (!this.menu.hidden && !e.composedPath().some((n) => n === this.menu || n === this.menuBtn)) this.closeMenu(false);
    });
    this.handoffBtn.addEventListener("click", () => void this.requestHandoff());
    this.backBtn.addEventListener("click", () => this.back());
    for (const [tab, b] of Object.entries(this.tabBtns)) b.addEventListener("click", () => this.showTab(tab as Tab));
    this.expandBtn.addEventListener("click", () => {
      this.expanded = !this.expanded;
      this.panel.classList.toggle("ea-expanded", this.expanded);
      this.applyLabels();
    });
    composer.dropZone(this.panel);
    this.panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !ctx.options.inline) {
        e.stopPropagation();
        this.close();
      } else if (e.key === "Tab" && this.mediaFull?.matches && !ctx.options.inline) this.trapFocus(e);
    });
    this.mediaDark?.addEventListener?.("change", () => this.applyTheme());
    this.mediaFull?.addEventListener?.("change", () => this.syncLauncher());

    this.applyConfig();
    this.renderChat();
  }

  // ---------------------------------------------------------------- "more" menu (menu button pattern)
  private menuItems(): HTMLButtonElement[] {
    return [...this.menu.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].filter((b) => !b.hidden);
  }

  private openMenu(last = false) {
    const items = this.menuItems();
    if (!items.length) return;
    this.menu.hidden = false;
    this.menuBtn.setAttribute("aria-expanded", "true");
    items[last ? items.length - 1 : 0]!.focus();
  }

  private closeMenu(focusButton: boolean) {
    if (!this.built || this.menu.hidden) return;
    this.menu.hidden = true;
    this.menuBtn.setAttribute("aria-expanded", "false");
    if (focusButton) this.menuBtn.focus();
  }

  /** Arrow keys, Home and End move between items; Escape closes; Tab leaves the menu. */
  private menuKey(e: KeyboardEvent) {
    const items = this.menuItems();
    const at = items.indexOf(this.ctx.root.activeElement as HTMLButtonElement);
    const go = (i: number) => {
      e.preventDefault();
      items[(i + items.length) % items.length]?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items.length - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation(); // closes the menu, not the panel
      this.closeMenu(true);
    } else if (e.key === "Tab") this.closeMenu(false);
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

  // ---------------------------------------------------------------- settings, theme, labels
  private applyConfig() {
    const { env } = this;
    const cfg = env.cfg;
    const o = this.ctx.options;
    const position = o.position ?? cfg?.theme.position ?? "bottom-right";
    this.panel.classList.toggle("ea-left", position === "bottom-left");
    this.titleText.textContent = cfg?.assistant.name ?? "";
    const look = resolveLook(o, cfg?.theme);
    const ownImage = safeImageUrl(look.iconUrl) !== null;
    this.avatar.classList.toggle("ea-avatar-img", ownImage);
    this.avatar.replaceChildren(lookIcon(look, ownImage ? 28 : 18));
    this.syncLauncher();
    this.historyBtn.hidden = cfg ? !cfg.features.history || tabsOn(env) : true;
    this.handoffBtn.hidden = !cfg?.handoff?.enabled;
    this.composer.configure();
    this.panel.lang = env.lang;
    // The language asked for decides the direction, even when its texts fall back to another language.
    const asked = (o.locale ?? cfg?.defaultLocale ?? env.lang).toLowerCase().split(/[-_]/)[0] ?? "";
    this.panel.dir = RTL.has(asked) ? "rtl" : "ltr";
    this.applyTheme();
    this.applyLabels();
    this.chrome();
  }

  private applyTheme() {
    const state = resolveTheme(this.ctx.options, this.env.cfg?.theme, Boolean(this.mediaDark?.matches), DEFAULT_ACCENT);
    this.panel.classList.toggle("ea-dark", state.dark);
    const before = this.env.vars;
    const v = (this.env.vars = applyTheme(this.ctx.root, state));
    // Variants that change what is drawn (not only how): draw the view again.
    if (before && (before.feedback !== v.feedback || before.meta !== v.meta || before.sections !== v.sections)) this.redraw();
  }

  /** Draws the chat or Home again, e.g. after the theme's variants changed. */
  private redraw() {
    if (this.nav.view === "chat") this.renderChat();
    else if (this.nav.view === "home") this.showHome();
  }

  private applyLabels() {
    const { env } = this;
    const t = env.t;
    this.panel.setAttribute("aria-label", env.cfg?.assistant.name ?? t.poweredBy);
    label(this.backBtn, t.back);
    this.historyBtn.lastElementChild!.textContent = t.history;
    this.newBtn.lastElementChild!.textContent = t.newChat;
    label(this.menuBtn, t.moreActions);
    this.syncHandoff();
    label(this.expandBtn, this.expanded ? t.collapse : t.expand);
    this.expandBtn.innerHTML = this.expanded ? I.collapse : I.expand;
    label(this.closeBtn, t.closeChat);
    this.composer.labels();
    this.tabBar.setAttribute("aria-label", t.tabsLabel);
    this.tabBtns.home.lastElementChild!.textContent = t.tabHome;
    this.tabBtns.messages.lastElementChild!.textContent = t.tabMessages;
    this.tabBtns.help.lastElementChild!.textContent = t.tabHelp;
    this.syncLauncher();
  }

  /** Handoff button and header subtitle: waiting for a person, a person answering, or the configured subtitle. */
  private syncHandoff() {
    if (!this.built) return;
    const t = this.env.t;
    const { human } = this.chat;
    const requested = human.pending || human.mode === "human";
    label(this.handoffBtn, requested ? t.handoffRequested : this.env.cfg?.handoff?.label || t.talkToHuman);
    if (requested) this.handoffBtn.setAttribute("aria-disabled", "true");
    else this.handoffBtn.removeAttribute("aria-disabled");
    this.syncSubtitle();
  }

  private syncSubtitle() {
    const { env } = this;
    const { human } = this.chat;
    const t = env.t;
    const v = this.nav.view;
    const main = v === "chat" || v === "home";
    const status = human.mode === "human" && human.agentName ? t.handoffWith.replace("{name}", human.agentName) : human.pending || human.mode === "human" ? t.handoffWaiting : null;
    const text = main ? (status ?? env.cfg?.theme?.subtitle?.trim() ?? "") : "";
    this.subtitle.textContent = text;
    this.subtitle.hidden = !text;
    this.titleBox.classList.toggle("ea-has-sub", !!text);
  }

  // ---------------------------------------------------------------- views
  /** Header buttons, title, composer and tab bar for the current view. */
  private chrome() {
    if (!this.built) return;
    const { env, nav, help } = this;
    const tabs = tabsOn(env);
    const v = nav.view;
    const st = help.st;
    const inCollection = help.inCollection();
    this.composer.footer.hidden = v !== "chat";
    this.tabBar.hidden = !tabs || v === "chat" || v === "article";
    this.tabBtns.messages.hidden = !env.cfg?.features.history;
    for (const [tab, b] of Object.entries(this.tabBtns)) {
      if (tab === nav.tab && !this.tabBar.hidden) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    this.backBtn.hidden = tabs ? !(v === "chat" || v === "article" || (v === "help" && (!!st.q || inCollection))) : v === "chat";
    // With tabs, Messages has its own "new conversation" button.
    this.newBtn.hidden = tabs && v !== "chat";
    this.menuBtn.hidden = !this.menuItems().length;
    if (this.menuBtn.hidden) this.closeMenu(false);
    const t = env.t;
    // History, help and articles have their own titles; the chat and Home show the assistant's name.
    this.titleText.textContent =
      v === "history"
        ? tabs
          ? t.tabMessages
          : t.history
        : v === "help"
          ? inCollection
            ? st.collection!.name
            : t.tabHelp
          : v === "article"
            ? (st.collection?.name ?? t.tabHelp)
            : (env.cfg?.assistant.name ?? "");
    this.syncSubtitle();
    this.composer.syncAttach();
    // A banner belongs to the view it was shown in.
    if (nav.moves !== this.bannerMoves) this.bannerSlot.replaceChildren();
  }

  private back() {
    const { help, nav } = this;
    if (!tabsOn(this.env)) return this.showChat();
    if (nav.view === "help") return help.back();
    if (nav.view === "article") return void (help.from === "chat" ? this.showChat() : help.show());
    this.showTab(nav.tab);
  }

  private showTab(tab: Tab) {
    const { help } = this;
    if (tab === "help" && this.nav.view === "help") help.st = { ...help.st, collection: null, q: "" };
    this.nav.tab = tab;
    if (tab === "home") this.showHome();
    else if (tab === "messages") void showHistory(this.screen, this.chat);
    else void help.show();
  }

  private showHome() {
    this.nav.view = "home";
    this.nav.tab = "home";
    this.body.replaceChildren(welcome(this.home, true));
    this.body.scrollTop = 0;
    this.chrome();
  }

  /** The conversation, or the start screen when it is empty. */
  private renderChat() {
    this.nav.view = "chat";
    this.chrome();
    this.list.render();
  }

  private showChat() {
    this.renderChat();
    this.composer.input.focus();
  }

  private newChat() {
    if (this.chat.running) void this.chat.stop();
    this.nav.view = "chat";
    this.chat.reset();
  }

  private async requestHandoff() {
    // Already asked (or a person is answering): the button stays focusable and says so.
    if (this.handoffBtn.getAttribute("aria-disabled") === "true") return;
    this.handoffBtn.setAttribute("aria-disabled", "true");
    try {
      await this.chat.human.request();
    } catch (err) {
      this.showBanner(err instanceof ApiError && err.code === "rate_limited" ? errorText(this.env.t, err) : this.env.t.handoffFailed);
    } finally {
      this.syncHandoff();
    }
  }

  /** An error or notice above the composer (in every view), announced at once. */
  private showBanner(text: string) {
    if (!this.built) return;
    const t = this.env.t;
    const close = h("button", { class: "ea-icon-btn", type: "button", html: I.x, "aria-label": t.dismiss, title: t.dismiss });
    const banner = h("div", { class: "ea-banner", role: "alert" }, h("span", { class: "ea-banner-text", text }), close);
    close.addEventListener("click", () => {
      banner.remove();
      if (this.nav.view === "chat") this.composer.input.focus();
    });
    this.bannerMoves = this.nav.moves;
    this.bannerSlot.replaceChildren(banner);
  }

  private clearBanner() {
    if (this.built) this.bannerSlot.replaceChildren();
  }

  private announce(text: string) {
    this.live.textContent = "";
    setTimeout(() => (this.live.textContent = text), 50);
  }
}

window.__embedAssistantMount = (ctx) => new App(ctx).handle;
