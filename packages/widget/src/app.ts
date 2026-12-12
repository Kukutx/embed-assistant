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
 *   views/signin.ts                     sign-in screen (widgets for signed-in users only)
 *   views/paused.ts                     paused screen (the widget is paused)
 */
import type { PublicWidgetConfig } from "@m-ai-a/protocol";
import { ApiError, Client, notTheirs } from "./client.js";
import { ChatController, type ChatView } from "./chat/controller.js";
import { MessageView } from "./chat/message-view.js";
import { handoffTexts } from "./chat/human.js";
import type { Part, ViewMessage } from "./chat/model.js";
import { Composer } from "./composer.js";
import { keptAck, PrivacyAck } from "./privacy-ack.js";
import { I, h, label } from "./dom.js";
import { errorText } from "./format.js";
import en from "./i18n/en.js";
import { LAUNCHER_TEXTS, ships } from "./i18n/launcher.js";
import { StringsStore } from "./i18n/load.js";
import type { Locale } from "./i18n/index.js";
import type { Strings } from "./i18n/types.js";
import { localized } from "./i18n/versions.js";
import {
  CLOSE_ICON,
  DEFAULT_ACCENT,
  baseLanguage,
  chooseLanguage,
  languages,
  lookIcon,
  offeredLanguages,
  renderLauncher,
  resolveLook,
  safeImageUrl,
  type AppHandle,
  type MountContext,
  type UserTokenProvider,
  type WidgetOptions,
} from "./shared.js";
import { Nav, tabsOn, type Env, type Screen, type Tab } from "./state.js";
import { STYLES, UNREAD_STYLES } from "./styles.js";
import { applyTheme, resolveTheme, setStyle } from "./theme.js";
import { HelpView } from "./views/help.js";
import { showHistory } from "./views/history.js";
import { linkList, welcome, type HomeDeps } from "./views/home.js";
import { pausedScreen } from "./views/paused.js";
import { signInScreen, signInText } from "./views/signin.js";

/** Languages written right to left: the panel mirrors for them. */
const RTL = new Set(["ar", "he", "fa", "ur", "yi", "ps", "ckb", "dv", "sd", "ug"]);
/** When the panel fills the screen (phones, short or zoomed windows). Same media query as in styles.ts. */
const FULLSCREEN = "(max-width: 640px), (max-height: 500px)";
/** Key of the history entry added while the full-screen chat is open (Back closes the chat). */
const HISTORY_KEY = "mAiAChat";
/** How long a notice waits for the settings read again (a hand-back's, see readPaused) before it uses the last ones. */
const SETTINGS_WAIT_MS = 3000;
/**
 * The folder this file was loaded from, as the loader loads it (the language files are in its `i18n/`); null when no
 * script element loaded it. Only a real script element: a page element named "currentScript" must not choose it.
 */
const SELF = document.currentScript;
const HOME = SELF instanceof HTMLScriptElement && SELF.src ? SELF.src.replace(/[^/]*$/, "") : null;

/**
 * The texts of a language the widget ships (`lang`), with the host's own wording on top.
 * With your own wording for a language it does not ship, that language is the one used,
 * except for the AI notice (aiLang: the language of its texts), and except when the visitor chose another
 * language in the menu (`chosen`): the panel then names that one.
 */
function texts(o: WidgetOptions, base: Strings, lang: string, chosen = false): { t: Strings; lang: string; aiLang: string } {
  const own = o.strings;
  if (!own) return { t: base, lang, aiLang: lang };
  const t = { ...base };
  // The AI notice stays the widget's own (it must not be renamed or blanked).
  for (const [k, v] of Object.entries(own)) if (k in t && k !== "aiTag" && k !== "aiAssistant" && typeof v === "string" && v.trim()) (t as unknown as Record<string, string>)[k] = v.slice(0, 500);
  const asked = o.locale?.toLowerCase().split(/[-_]/)[0];
  return { t, lang: !chosen && asked && /^[a-z]{2,3}$/.test(asked) ? asked : lang, aiLang: lang };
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
  /** The last input was a pointer (mouse, touch), not the keyboard; `touchInput`: a finger or a pen, not a mouse. */
  private pointerInput = false;
  private touchInput = false;
  /** The next open() is the automatic one at page load: it must not move focus. */
  private autoOpen: boolean;
  /** Marker of the history entry pushed while the full-screen chat is open. */
  private historyMark: string | null = null;
  /** View changes when the banner was shown: it goes away on the next one. */
  private bannerMoves = -1;
  /** The banner of a request for a person that failed: it goes once the visitor waits (asked in another tab). */
  private declare failed?: HTMLElement;
  /** Counts access checks, so only the latest one decides the view. */
  private accessSeq = 0;
  /** The settings as the server sent them; env.cfg holds them in the language in use (i18n/versions.ts). */
  private raw: PublicWidgetConfig | null = null;
  /** The element in the panel that had the focus last, while the visitor did not move it out of the panel. */
  private lastFocus: HTMLElement | null = null;
  /** The pause this widget assumed when the server refused something (its cached settings did not say so yet). */
  private assumedPause: PublicWidgetConfig["paused"] = null;
  /** When the settings were read, or a question refused because the widget is paused (ms). */
  private settingsAt = 0;
  /** Interface texts by language (English here, the others fetched when first used). */
  private readonly langs: StringsStore;
  /** The language in use (shared.ts chooseLanguage), a code the widget ships. */
  private lang = "en";
  /** The visitor's choice from the menu on this page (also kept in the browser: "lang"). */
  private choice: string | null = null;

  // Built on first open
  private composer!: Composer;
  /** The acknowledgement of the privacy notice above the input box. */
  private ack!: PrivacyAck;
  /** The same, in the Help tab, where the widget asks for it before a search too (shown when the server says so). */
  private searchAck!: PrivacyAck;
  // The messages on screen
  private list!: MessageView;
  private help!: HelpView;
  private screen!: Screen;
  private home!: HomeDeps;
  private panel!: HTMLDivElement;
  private body!: HTMLDivElement;
  private titleText!: HTMLHeadingElement;
  private titleSub!: HTMLDivElement;
  private aiDesc!: HTMLSpanElement;
  private subtitle!: HTMLParagraphElement;
  private avatar!: HTMLDivElement;
  private backBtn!: HTMLButtonElement;
  private handoffBtn!: HTMLButtonElement;
  private menuBtn!: HTMLButtonElement;
  private menu!: HTMLDivElement;
  private newBtn!: HTMLButtonElement;
  private historyBtn!: HTMLButtonElement;
  /** The language choices in the menu (two or more languages offered). */
  private langGroup!: HTMLDivElement;
  private expandBtn!: HTMLButtonElement;
  private closeBtn!: HTMLButtonElement;
  private bannerSlot!: HTMLDivElement;
  /** While a request for a person waits (1.0.47): the minutes waited and the cancel button, above the input. */
  private waitBar!: HTMLDivElement;
  private waitText!: HTMLSpanElement;
  private waitMore!: HTMLSpanElement;
  private cancelBtn!: HTMLButtonElement;
  private waitTick = 0;
  private tabBar!: HTMLElement;
  private tabBtns!: Record<Tab, HTMLButtonElement>;
  private live!: HTMLDivElement;

  constructor(private readonly ctx: MountContext) {
    const o = ctx.options;
    const client = (this.client = new Client(o.apiBase, o.widgetId, this.asked(), o.storage));
    this.langs = new StringsStore(`${HOME ?? `${o.apiBase}/widget/`}i18n/`);
    // The language the loader chose with the settings, its texts fetched meanwhile; else the page's, until the settings arrive.
    const [first, data] = ctx.strings ?? [chooseLanguage(o.locale, undefined, null, ships)];
    this.langs.put(first, data);
    const t = this.langs.now(first);
    if (t) this.lang = first;
    this.env = { ...texts(o, t ?? en, t ? first : "en"), cfg: null, vars: null };
    if (ctx.initial.identify) client.setTokenProvider(ctx.initial.identify);
    // Any request or stream refused because the visitor must sign in shows the sign-in screen,
    // after the view that made it has handled its own error.
    client.onSignInRequired = () => setTimeout(() => this.nav.view !== "signin" && this.showSignIn());
    this.chat = new ChatController(
      { client, ctx, env: this.env, ready: () => this.ready(), view: this.chatView(), locale: () => this.asked(), chosen: () => this.chosen() },
      ctx.initial.context,
    );
    // The browser's state was someone else's (see Client.own): nothing of it is shown, or still loading. A
    // question asked before this page knew its visitor (nothing else runs then) goes on; one asked by the
    // previous visitor does not.
    client.onIdentity = (first) => this.newVisitor(first && (!!this.chat.running || this.chat.sendWaiting));
    this.autoOpen = o.open;
    // Loaded on a page after a request for a person (see loader.ts): their replies are followed.
    setTimeout(() => this.watchHandoff());
  }

  /**
   * The language asked for. With texts in more than one language, the one in use; otherwise the first of `languages`
   * that is set (the widget's default once its settings are in), also one the widget does not ship.
   */
  private asked(): string | undefined {
    if (this.offered().length > 1) return this.lang;
    return languages(this.ctx.options.locale, this.raw?.defaultLocale).find((l): l is string => !!l?.trim())?.trim();
  }

  /** The languages the visitor can choose (one or none: no choice). */
  private offered(): string[] {
    return offeredLanguages(this.raw ?? {}, ships);
  }

  /** The language for the visitor now: the settings, the visitor's choice, the page and the browser (shared.ts). */
  private language(): string {
    return chooseLanguage(this.ctx.options.locale, this.raw ?? undefined, this.choice ?? this.client.get("lang"), ships);
  }

  /** The visitor's own choice from the menu, while it is one of the languages offered. */
  private chosen(): string | undefined {
    const offer = this.offered();
    const c = baseLanguage(this.choice ?? this.client.get("lang"));
    return offer.length > 1 && offer.includes(c) ? c : undefined;
  }

  /**
   * Uses the language for the visitor now: its texts (its file, fetched once; English when it cannot be read), the
   * settings' texts in it, the session's language. `draw`: the panel and the start screen show it at once.
   */
  private async relang(draw: boolean): Promise<void> {
    const lang = this.language();
    const t = await this.langs.get(lang);
    // Chosen again meanwhile: the later call applies its own.
    if (lang !== this.language()) return;
    this.lang = lang;
    // The button's name and the host's language follow (the loader set them in the language it chose).
    this.ctx.host.lang = lang;
    this.ctx.launcher?.setAttribute("data-ga-name", LAUNCHER_TEXTS[lang as Locale][0]);
    this.env.cfg = this.raw && localized(this.raw, lang);
    Object.assign(this.env, texts(this.ctx.options, t ?? en, t ? lang : "en", this.chosen() !== undefined));
    this.client.setLocale(this.asked());
    if (!draw || !this.built) return;
    this.applyConfig();
    // The view on screen in the new language, the focus left where it is. A conversation on screen stays as it is.
    const v = this.nav.view;
    if (v === "home") this.showHome();
    else if (v === "chat") {
      if (!this.chat.messages.length && !this.chat.running) this.renderChat();
    } else if (v === "signin") this.showSignIn(true);
    else if (v === "paused") this.showPaused(true);
    else if (v === "history") void showHistory(this.screen, this.chat, false);
    else if (v === "help") void this.help.show();
    else if (v === "article") void this.help.article(this.help.shown, this.help.from, false);
  }

  /** The visitor chose a language in the menu: kept (with the visitor's other data) and used. */
  private pick(lang: string) {
    this.closeMenu(true);
    this.choice = lang;
    this.client.set("lang", lang);
    void this.relang(true);
  }

  // ---------------------------------------------------------------- public handle
  readonly handle: AppHandle = {
    open: () => this.open(),
    close: () => this.close(),
    toggle: () => (this.opened ? this.close() : this.open()),
    ask: (q) => {
      this.open();
      void this.ready().then(async () => {
        // Paused: the paused screen (open) says so; nothing is asked.
        if (this.pausedNow()) return;
        if (!this.client.signInOnly || (await this.allowed())) await this.chat.send(q);
      });
    },
    setContext: (ctx) => {
      this.chat.context = { ...this.chat.context, ...ctx };
    },
    identify: (p) => this.identify(p),
    search: async (q, limit) => {
      // The settings say whether an anonymous visitor may search at all.
      await this.ready();
      // With the acknowledgement of the privacy notice given here, for a widget that asks for it before a search too.
      return (await this.client.search(q, limit, this.ackVersion())).results;
    },
    showHelp: (o) => {
      this.open();
      void this.ready().then(async () => {
        // Without the help center there is nothing to show beyond the chat itself.
        if (!tabsOn(this.env) || this.pausedNow() || (this.client.signInOnly && !(await this.allowed()))) return;
        if (o?.articleId) return void this.help.article(o.articleId, "help");
        this.help.open((o?.query ?? "").trim().slice(0, 500));
      });
    },
    destroy: () => {
      this.stopWatching();
      clearInterval(this.waitTick);
      this.chat.destroy();
      this.composer?.recognition?.abort();
      this.chat.human.look(false);
      this.chat.human.unfollow();
      window.removeEventListener("popstate", this.onPopState);
      window.removeEventListener("storage", this.onStorage);
      document.removeEventListener("visibilitychange", this.onVisibility);
      this.panel?.remove();
    },
    isOpen: () => this.opened,
  };

  /** How the conversation reaches the panel. */
  private chatView(): ChatView {
    return {
      added: (vm) => {
        this.list.add(vm);
        this.syncPausedText();
      },
      removed: (vm) => this.keepFocus(() => this.list.remove(vm)),
      changed: (vm) => this.keepFocus(() => this.list.update(vm)),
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
        // A person joined while the paused screen was shown: their conversation goes on; nobody handles it any more: the
        // paused view, at once (as the settings last said; read again for the notice).
        this.syncPaused();
      },
      signIn: () => this.showSignIn(),
      paused: (keep) => this.pausedByServer(keep),
      // Unreadable now: as the settings last said. The view follows what they say.
      readPaused: () =>
        Promise.race([this.ready(true).catch(() => {}), new Promise((r) => setTimeout(r, SETTINGS_WAIT_MS))]).then(() => {
          this.syncPaused();
          // The paused text with the focus (moved there from the input it replaced) is read as such: not again.
          return this.raw?.paused ? (this.nav.view === "paused" && this.ctx.root.activeElement?.id !== "ga-paused-text" ? this.pausedText() : "") : null;
        }),
      pausedOnScreen: () => this.nav.view === "paused",
      taken: () => {
        if (this.raw?.paused && this.raw.paused === this.assumedPause) this.raw = { ...this.raw, paused: null };
      },
      ackNeeded: () => this.built && this.ack.needed(),
      ackGiven: (version, days) => this.built && this.ack.given(version, days),
      ackVersion: () => this.ackVersion(),
      askAck: (details) => {
        if (!this.built) return;
        this.ack.require(details);
        this.announce(this.env.t.privacyAckRequired);
      },
      unread: (text) => this.addUnread(text),
      filesBack: (files, text, off) => this.composer.filesBack(files, text, off),
      free: (m, files) => this.composer.free(m, files),
      cleared: (focus) => {
        this.syncHandoff();
        this.composer.filesOff = false;
        this.composer.clearPending();
        if (this.nav.view === "chat") this.renderChat();
        this.composer.syncSendButton();
        if (focus && this.nav.view === "chat") this.composer.focus();
      },
    };
  }

  private identify(p: UserTokenProvider | null) {
    // Signing out, or in after a session in use (also after a refused token): start from a clean slate. Otherwise
    // the session decides (see Client.setTokenProvider): the same user keeps what they had.
    if (this.client.setTokenProvider(p)) this.newVisitor(false);
    // Signed-in users only: signing in opens the chat, signing out shows the sign-in screen.
    if (this.built && this.client.signInOnly) void this.checkAccess();
    // A request for a person kept for this identity can be followed now.
    if (p) this.watchHandoff();
  }

  /** Someone else uses the widget now: nothing of the previous visitor is shown or followed. `asking`: a question asked meanwhile goes on, into a new conversation. */
  private newVisitor(asking: boolean) {
    this.stopWatching();
    this.setUnread(0);
    this.chat.human.clearNote();
    this.chat.forget();
    // The previous visitor's choice of language went with their other data (Client.own): the language follows.
    this.choice = null;
    if (this.raw && this.lang !== this.language()) void this.relang(true);
    if (this.built && !asking) {
      // An acknowledgement given on this page and not kept by the browser was the previous visitor's;
      // the next one reads the notice at once (a kept one went with the previous identity, see Client).
      this.ack.mem = this.searchAck.mem = "";
      this.ack.render();
      this.searchAck.render();
      // Signed-in visitors may read more of the knowledge.
      this.help.reset();
      this.chat.reset(false); // a call from the page: focus stays where it is
      // An article or list the previous visitor could read must not stay on screen.
      if (this.nav.view === "article" || this.nav.view === "help") this.showHome();
    }
  }

  /** False when the assistant is for signed-in users only and the page identifies nobody (then nothing is requested). */
  private async allowed(): Promise<boolean> {
    if (!this.client.signInOnly) return true;
    try {
      return await this.client.canStart();
    } catch {
      return true; // another failure (network…) shows where the request is made
    }
  }

  /** The sign-in screen while the page identifies nobody, else the view it was hiding. False: not (yet) allowed. */
  private async checkAccess(atOpen = false): Promise<boolean> {
    const seq = ++this.accessSeq;
    const ok = await this.allowed();
    if (seq !== this.accessSeq) return false;
    if (!ok) this.showSignIn(atOpen);
    else if (this.nav.view === "signin") {
      // Focus on the screen's button moves into the view.
      const focused = this.body.contains(this.ctx.root.activeElement);
      if (tabsOn(this.env)) this.showHome();
      else this.renderChat();
      if (focused) this.focusView();
    }
    return ok;
  }

  /** The settings, read once (and again when needed); `fresh`: read again now, from the server. */
  private ready(fresh = false): Promise<void> {
    // Read again now, beside the settings in use: those stay until it succeeds, so nothing waits on a slow read.
    if (fresh) return this.settings(true);
    this.configPromise ??= this.settings(false).catch((err) => {
      this.configPromise = null;
      throw err;
    });
    return this.configPromise;
  }

  /** Reads the settings and applies them. */
  private settings(fresh: boolean): Promise<void> {
    return this.client
      .config(fresh)
      .then(async (cfg) => {
        this.raw = cfg;
        this.settingsAt = Date.now();
        this.env.cfg = localized(cfg, this.lang);
        // The config says how answers are written now, until the next answer says otherwise.
        delete this.env.answers;
        // The widget's storage setting (session or local) applies from here: the conversation is read again.
        this.chat.reread();
        // Its texts and the session in the language for the visitor (the settings may now decide it).
        await this.relang(false);
        if (this.built) this.applyConfig();
      });
  }

  // ---------------------------------------------------------------- open / close
  private open() {
    if (!this.built) this.build();
    if (this.opened) return;
    const { chat, nav } = this;
    const auto = this.autoOpen;
    this.autoOpen = false;
    // The chat follows the replies from here (and shows them): no badge.
    this.stopWatching();
    this.setUnread(0);
    // Desktop opens from the visitor take focus into the view (see focusView).
    const desktop = !this.ctx.options.inline && !auto && !this.mediaFull?.matches && !this.mediaCoarse?.matches;
    this.opened = true;
    chat.human.look(!document.hidden);
    // The host page may have changed its colours since the last time.
    this.applyTheme();
    this.panel.classList.add("ga-open");
    this.panel.setAttribute("aria-hidden", "false");
    this.syncLauncher();
    this.pushHistory();
    this.ctx.emit("open");
    // Paused: the settings are read again at an open a minute later (they are cached for a minute), so a resume shows the chat.
    if (this.raw?.paused && Date.now() - this.settingsAt > 60e3) this.configPromise = null;
    this.ready()
      .then(async () => {
        // Paused: the stored conversation is read first. A person may handle it (it goes on, shown now), and it is
        // followed meanwhile, so a person taking it over replaces the paused screen with it.
        if (this.pausedNow() && chat.conversationId && !chat.messages.length) await chat.load(chat.conversationId, () => !this.pausedNow() && nav.view === "chat");
        // Paused: nothing can be asked (the screen says so and links where to get help); focus moves on.
        if (this.pausedNow()) {
          this.showPaused(true);
          return this.focusIfIdle(desktop);
        }
        // Resumed since: back to the chat, the focus in it (the paused text it had is gone).
        if (nav.view === "paused") {
          this.renderChat();
          this.focusIfIdle(desktop);
        }
        // Signed-in users only: the sign-in screen hides the input, so focus moves on.
        if (this.client.signInOnly && !(await this.checkAccess(true))) return this.focusIfIdle(desktop);
        if (tabsOn(this.env) && nav.view === "chat" && !chat.messages.length && !chat.running) {
          // Help center tabs: open on Home, with the last conversation ready to continue. If the
          // visitor goes somewhere else meanwhile, they stay there (and see it, if they went to the chat).
          const moves = nav.moves;
          if (chat.conversationId) await chat.load(chat.conversationId, () => nav.moves !== moves && nav.view === "chat");
          if (nav.moves === moves && nav.view === "chat") {
            // An answer still being written (e.g. after a reload) is shown where it is written.
            if (chat.running) this.renderChat();
            else {
              this.showHome();
              // Home hides the input: focus moves on, unless the visitor already went elsewhere.
              this.focusIfIdle(desktop);
            }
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

  /** After a view without the input replaced the chat at open: focus moves on, unless the visitor went elsewhere. */
  private focusIfIdle(desktop: boolean) {
    const active = this.ctx.root.activeElement;
    if (desktop && this.opened && (!active || active === this.composer.input || active === this.ctx.launcher)) this.focusView();
  }

  /**
   * Focus on a desktop open: the input if shown, else the paused screen's text (read first, before its links), the view's
   * search box or first control, else the close button. `view`: the view itself, so no on-screen keyboard opens.
   */
  private focusView(view?: boolean) {
    const el = view
      ? this.body
      : this.composer.footer.hidden
        ? (this.body.querySelector<HTMLElement>("#ga-paused-text") ??
          this.body.querySelector<HTMLElement>(".ga-search-input") ??
          this.body.querySelector<HTMLElement>("button:not([hidden]),a[href],input,textarea") ??
          this.closeBtn)
        : this.composer.input;
    el.focus({ preventScroll: true });
  }

  private close() {
    if (!this.opened || this.ctx.options.inline) return;
    this.opened = false;
    this.chat.human.look(false);
    this.composer.recognition?.abort();
    this.closeMenu(false);
    this.panel.classList.remove("ga-open");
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

  /** A hidden page does not look at the chat (see Human.look). */
  private readonly onVisibility = () => this.opened && this.chat.human.look(!document.hidden);
  /** The privacy notice acknowledged (or the record dropped) in another tab: the block follows; so do offers answered there. */
  private readonly onStorage = (e: StorageEvent) => {
    if (e.key === this.client.key("offers")) this.chat.human.answersKept();
    if (e.key !== this.client.key("privacyAck")) return;
    this.ack.render();
    this.searchAck.render();
  };

  /**
   * The version of the privacy notice the visitor acknowledged here, while the widget asks for one, else null: the one
   * given in the Help tab first (it may be newer than the settings read at load), also before the chat was built.
   */
  private ackVersion(): string | null {
    if (this.built) return this.searchAck.acknowledged() ?? this.ack.acknowledged();
    const a = this.env.cfg?.privacyAck;
    return a && keptAck(this.client.get("privacyAck"), a.version, a.reaskDays) ? a.version : null;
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
    renderLauncher(l, resolveLook(this.ctx.options, this.env.cfg?.theme), this.opened, CLOSE_ICON);
    // Replies from a person not seen yet: a badge on the launcher.
    if (this.unread && !this.opened) l.appendChild(h("span", { class: "ga-badge", "aria-hidden": "true", text: this.unread > 9 ? "9+" : String(this.unread) }));
    if (this.unread && !this.opened) l.setAttribute("aria-describedby", "ga-unread");
    else l.removeAttribute("aria-describedby");
    // Full screen: the panel has its own close button.
    l.style.display = this.opened && full ? "none" : "";
  }

  // ---------------------------------------------------------------- replies from a person, panel closed
  /** Replies from a person the visitor has not seen (the panel was closed). */
  private unread = 0;
  /** Following the conversation before the panel is built (a request for a person open on an earlier page). */
  private watching: AbortController | null = null;

  /** The badge, kept for the next pages too. */
  private setUnread(n: number) {
    if (n === this.unread) return;
    this.unread = n;
    this.chat.human.keep({ u: n || undefined });
    if (n) {
      setStyle(this.ctx.root, "unread", UNREAD_STYLES);
      if (!this.ctx.root.getElementById("ga-unread")) this.ctx.root.appendChild(h("div", { class: "ga-unread-sr", id: "ga-unread", "aria-live": "polite" }));
    }
    this.syncLauncher();
  }

  /** A person wrote, or nobody joined in time (`text`): a badge while the panel is closed, read out by screen readers. */
  private addUnread(text = this.env.t.personUnread) {
    if (this.opened || this.ctx.options.inline) return;
    this.setUnread(this.unread + 1);
    const live = this.ctx.root.getElementById("ga-unread");
    if (!live) return;
    live.textContent = "";
    setTimeout(() => (live.textContent = text), 50);
  }

  /** A request for a person kept from an earlier page: their replies are followed until the panel opens. */
  private watchHandoff() {
    const { chat } = this;
    const note = chat.human.note();
    if (!note || this.built || this.watching) return;
    // Another conversation (or none) is the current one now: the request is not this visitor's to follow.
    if (note.c !== chat.conversationId) return chat.human.clearNote();
    const abort = (this.watching = new AbortController());
    const seen = new Set<string>();
    let shown = false;
    void this.ready()
      .then(() => {
        // Paused with the chat hidden (loader.ts): the button stays for the visitor's request, so the replies can be read.
        if (this.ctx.launcher) this.ctx.launcher.hidden = false;
        // Not before the page says who the visitor is, where the request needs it (identify() may come later).
        if (this.client.awaitsIdentity) return void (this.watching === abort && (this.watching = null));
        return this.client.followConversation(
          note.c,
          (e) => {
            // A message or a change: the request is active (kept for another day).
            chat.human.keep({}, true);
            if (e.type === "message.created" && e.data.message.author && !seen.has(e.data.message.id)) {
              seen.add(e.data.message.id);
              this.addUnread();
            }
            // Closed by the team, at its limit or by the visitor (1.0.47): nothing more to wait for. At its limit, the busy
            // text waits in the chat: a badge, like a reply.
            else if (e.type === "conversation.updated" && ["resolved", "expired", "cancelled"].includes(e.data.conversation.handoffEnded ?? "")) {
              if (e.data.conversation.handoffEnded === "expired") this.addUnread(handoffTexts(this.env)?.busy);
              chat.human.clearNote();
              abort.abort();
            }
          },
          abort.signal,
          note.e ?? null,
          (e) => {
            chat.human.keep({ e });
            // The badge once the stream is open: its session says the request is this visitor's (another
            // visitor's is dropped first, see onIdentity). The stream retries its session after errors.
            if (!shown) this.setUnread(this.unread + (note.u ?? 0));
            shown = true;
          },
        );
      })
      .catch((err: unknown) => {
        // Nothing shown. The server says the conversation is gone or not this visitor's: it is not followed on the next pages.
        if (notTheirs(err) && chat.human.note()?.c === note.c) chat.human.clearNote();
      });
  }

  private stopWatching() {
    this.watching?.abort();
    this.watching = null;
  }

  // ---------------------------------------------------------------- DOM construction
  private build() {
    this.built = true;
    const { ctx, env, nav, chat, client } = this;
    // First, so the theme's sheets override its defaults. Constructed stylesheets also work under a strict CSP.
    setStyle(ctx.root, "base", STYLES, true);

    const title = (this.titleText = h("h2", { text: "" }));
    this.subtitle = h("p", { class: "ga-subtitle", hidden: true });
    // Read out when the chat opens: an AI assistant. Not shown in the header, where a person may be answering;
    // every AI answer carries the visible tag (EU AI Act, art. 50).
    this.aiDesc = h("span", { class: "ga-sr", id: "ga-ai" });
    this.titleSub = h("div", { class: "ga-title-sub" }, this.subtitle);
    this.avatar = h("div", { class: "ga-avatar" });
    this.backBtn = h("button", { class: "ga-icon-btn", type: "button", html: I.back, hidden: true, "data-role": "back" });
    this.handoffBtn = h("button", { class: "ga-icon-btn", type: "button", html: I.person, hidden: true });
    // "More" menu: new conversation, history and the language, so the title keeps its room.
    this.newBtn = h("button", { class: "ga-menu-item", type: "button", role: "menuitem", tabindex: "-1", html: I.compose }, h("span"));
    this.historyBtn = h("button", { class: "ga-menu-item", type: "button", role: "menuitem", tabindex: "-1", html: I.history }, h("span"));
    this.langGroup = h("div", { class: "ga-menu-group", role: "group", hidden: true });
    this.menu = h("div", { class: "ga-menu", role: "menu", id: "ga-menu", hidden: true }, this.newBtn, this.historyBtn, this.langGroup);
    this.menuBtn = h("button", { class: "ga-icon-btn", type: "button", html: I.more, "aria-haspopup": "menu", "aria-expanded": "false", "aria-controls": "ga-menu" });
    this.expandBtn = h("button", { class: "ga-icon-btn ga-expand", type: "button", html: I.expand });
    const closeBtn = (this.closeBtn = h("button", { class: "ga-icon-btn", type: "button", html: I.close }));
    closeBtn.dataset.role = "close";

    const body = (this.body = h("div", { class: "ga-body", role: "log", "aria-live": "off", tabindex: "-1" }));
    this.bannerSlot = h("div");
    // Not read out as it changes: the minutes go on; the request and its end are read out when they happen. Under them,
    // what the visitor can do meanwhile (not while paused).
    this.waitText = h("span", { class: "ga-wait-text" });
    this.waitMore = h("span", { class: "ga-wait-more" });
    this.cancelBtn = h("button", { class: "ga-link-btn", type: "button" });
    this.waitBar = h(
      "div",
      { class: "ga-wait", hidden: true },
      h("span", { class: "ga-wait-dot", "aria-hidden": "true" }),
      h("span", { class: "ga-wait-body" }, this.waitText, this.waitMore),
      this.cancelBtn,
    );
    this.ack = new PrivacyAck(env, client, () => this.asked(), () => {
      if (this.nav.view === "chat") this.composer.input.focus();
    });
    // Given in the Help tab: the search it held back goes on. Its button goes with the notice: the focus moves to the
    // search box, or after a tap or a click to the view, so no on-screen keyboard opens over the results.
    this.searchAck = new PrivacyAck(env, client, () => this.asked(), () => {
      if (this.nav.view !== "help") return;
      void this.help.show();
      this.focusView(this.pointerInput);
    });
    const composer = (this.composer = new Composer({
      env,
      nav,
      chat,
      ack: this.ack,
      locale: () => this.asked(),
      banner: (text) => this.showBanner(text),
      clearBanner: () => this.clearBanner(),
      labels: () => this.applyLabels(),
      isOpen: () => this.opened || !!ctx.options.inline,
    }));
    this.live = h("div", { class: "ga-sr", "aria-live": "polite", "aria-atomic": "true" });
    const tabBtn = (icon: string) => h("button", { class: "ga-tab", type: "button", html: icon }, h("span"));
    this.tabBtns = { home: tabBtn(I.home), messages: tabBtn(I.chat), help: tabBtn(I.help) };
    this.tabBar = h("nav", { class: "ga-tabs", hidden: true }, this.tabBtns.home, this.tabBtns.messages, this.tabBtns.help);

    this.panel = h(
      "div",
      { class: "ga-panel", role: "dialog", "aria-hidden": "true", "aria-describedby": "ga-ai" },
      h(
        "div",
        { class: "ga-header" },
        this.backBtn,
        h("div", { class: "ga-title" }, this.avatar, h("div", { class: "ga-title-text" }, title, this.titleSub, this.aiDesc)),
        this.handoffBtn,
        h("div", { class: "ga-menu-wrap" }, this.menuBtn, this.menu),
        this.expandBtn,
        closeBtn,
      ),
      body,
      this.waitBar,
      this.bannerSlot,
      composer.footer,
      this.tabBar,
      this.live,
    );
    // A name cut by CSS (title, subtitle, the name under a message) is shown whole on hover; nothing more is read out.
    this.panel.addEventListener("pointerover", (ev) => {
      const e = ev.target as HTMLElement;
      if (e.matches("h2,.ga-subtitle,.ga-meta b")) e.title = e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight ? e.textContent! : "";
    });
    // What has the focus in the panel; none once the visitor moves it out (what had it is still there, see showPaused).
    // Checked once the change is over: Chromium tells the removal of what had it as a focusout too.
    this.panel.addEventListener("focusin", (e) => (this.lastFocus = e.target as HTMLElement));
    this.panel.addEventListener("focusout", (e) => {
      const t = e.target as HTMLElement;
      if (!this.panel.contains(e.relatedTarget as Node | null)) queueMicrotask(() => t.isConnected && this.lastFocus === t && (this.lastFocus = null));
    });
    ctx.root.appendChild(this.panel);
    if (ctx.options.inline) {
      // Part of the page: no dialog semantics, no close or expand.
      this.panel.classList.add("ga-inline");
      this.panel.setAttribute("role", "region");
      closeBtn.hidden = true;
      this.expandBtn.hidden = true;
    }

    // The views
    const screen = (this.screen = {
      env,
      nav,
      client,
      body,
      chrome: () => this.chrome(),
      banner: (text) => this.showBanner(text),
      newChat: () => this.newChat(),
      announce: (text) => this.announce(text),
      ackVersion: () => this.ackVersion(),
      searchAck: this.searchAck,
    });
    const help = (this.help = new HelpView(screen));
    const home = (this.home = { env, chat, showChat: () => this.showChat(), search: (q) => help.open(q) });
    this.list = new MessageView(body, {
      env,
      nav,
      chat,
      client,
      ctx,
      announce: (text) => this.announce(text),
      banner: (text) => this.showBanner(text),
      openArticle: (id) => void help.article(id, "chat"),
      start: () => welcome(home),
      links: () => linkList(env),
      focusInput: () => composer.focus(),
      answer: (vm, yes) => void this.answerOffer(vm, yes),
    });

    // events
    // Pointer or keyboard: decides where focus goes when the panel closes.
    ctx.root.addEventListener(
      "pointerdown",
      (e) => {
        this.pointerInput = true;
        this.touchInput = (e as PointerEvent).pointerType !== "mouse";
      },
      true,
    );
    ctx.root.addEventListener("keydown", () => (this.pointerInput = this.touchInput = false), true);
    window.addEventListener("popstate", this.onPopState);
    window.addEventListener("storage", this.onStorage);
    document.addEventListener("visibilitychange", this.onVisibility);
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
    this.cancelBtn.addEventListener("click", () => void this.cancelHandoff());
    this.backBtn.addEventListener("click", () => this.back());
    for (const [tab, b] of Object.entries(this.tabBtns)) b.addEventListener("click", () => this.showTab(tab as Tab));
    this.expandBtn.addEventListener("click", () => {
      this.expanded = !this.expanded;
      this.panel.classList.toggle("ga-expanded", this.expanded);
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
    return [...this.menu.querySelectorAll<HTMLButtonElement>("[role=menuitem],[role=menuitemradio]")].filter((b) => !b.hidden);
  }

  /**
   * The languages in the menu, by their own names, with two or more offered (shared.ts offeredLanguages); none
   * otherwise, so switching never mixes languages. Drawn again only when the list changes (the focus stays on an item).
   */
  private syncLanguages() {
    const offer = this.offered();
    const many = offer.length > 1;
    const group = this.langGroup;
    const items = () => [...group.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]")];
    if ((many ? offer.join() : "") !== items().map((b) => b.lang).join()) {
      group.replaceChildren(
        ...(many
          ? [
              h("div", { class: "ga-menu-label", "aria-hidden": "true" }),
              ...offer.map((l) => {
                const b = h("button", { class: "ga-menu-item", type: "button", role: "menuitemradio", tabindex: "-1", lang: l, html: I.selected }, h("span"));
                b.addEventListener("click", () => this.pick(l));
                return b;
              }),
            ]
          : []),
      );
    }
    group.hidden = !many;
    group.setAttribute("aria-label", this.env.t.language);
    const head = group.firstElementChild;
    if (head) head.textContent = this.env.t.language;
    for (const b of items()) {
      b.setAttribute("aria-checked", String(b.lang === this.lang));
      b.lastElementChild!.textContent = this.raw?.languages?.[b.lang]?.name ?? b.lang;
    }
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
    this.panel.classList.toggle("ga-left", position === "bottom-left");
    this.titleText.textContent = cfg?.assistant.name ?? "";
    const look = resolveLook(o, cfg?.theme);
    const ownImage = safeImageUrl(look.iconUrl, look.apiBase) !== null;
    this.avatar.classList.toggle("ga-avatar-img", ownImage);
    // An image that cannot be loaded: the built-in icon on the coloured tile instead.
    const builtIn = () => {
      this.avatar.classList.remove("ga-avatar-img");
      this.avatar.replaceChildren(lookIcon({ icon: look.icon }, 18));
    };
    this.avatar.replaceChildren(lookIcon(look, ownImage ? 28 : 18, builtIn));
    this.syncLauncher();
    this.composer.configure();
    this.panel.lang = env.lang;
    // The language asked for decides the direction, even when its texts fall back to another language;
    // when neither the embed nor the page names one, the page's own direction.
    const asked = (this.asked() ?? env.lang).toLowerCase().split(/[-_]/)[0] ?? "";
    const page = document.documentElement;
    this.panel.dir = RTL.has(asked) || (!o.locale && !page.lang && page.dir.toLowerCase() === "rtl") ? "rtl" : "ltr";
    this.applyTheme();
    this.applyLabels();
    this.chrome();
  }

  private applyTheme() {
    const state = resolveTheme(this.ctx.options, this.env.cfg?.theme, Boolean(this.mediaDark?.matches), DEFAULT_ACCENT);
    this.panel.classList.toggle("ga-dark", state.dark);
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
    this.aiDesc.textContent = t.aiAssistant;
    this.aiDesc.lang = env.aiLang;
    label(this.backBtn, t.back);
    this.historyBtn.lastElementChild!.textContent = t.history;
    this.newBtn.lastElementChild!.textContent = t.newChat;
    this.syncLanguages();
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
    if (requested) {
      this.handoffBtn.setAttribute("aria-disabled", "true");
      this.failed?.remove();
    } else this.handoffBtn.removeAttribute("aria-disabled");
    this.syncSubtitle();
    this.syncWait();
  }

  /**
   * While a request for a person waits (1.0.47; servers that say since when): the minutes waited, by the server's time
   * (the same in every tab and after a reload), and the cancel button; in the conversation's views only.
   */
  private syncWait() {
    const since = this.waitShown();
    const cancel = handoffTexts(this.env)?.cancel;
    if (since === null) {
      clearInterval(this.waitTick);
      this.waitTick = 0;
      // The cancel button had the focus: it goes to the input, or the conversation on touch screens.
      const had = !this.waitBar.hidden && this.ctx.root.activeElement === this.cancelBtn;
      this.waitBar.hidden = true;
      if (had) (this.mediaCoarse?.matches || this.composer.footer.hidden ? this.body : this.composer.input).focus({ preventScroll: true });
      return;
    }
    const minutes = Math.max(0, Math.floor((this.client.now() - since) / 60_000));
    const t = this.env.t;
    const text = minutes ? t.handoffWaitingFor.replace("{n}", new Intl.NumberFormat(this.env.lang).format(minutes)) : t.handoffWaiting;
    if (this.waitText.textContent !== text) this.waitText.textContent = text;
    this.waitMore.textContent = t.handoffMeanwhile;
    this.waitMore.hidden = this.nav.view === "paused";
    this.cancelBtn.hidden = !cancel;
    if (cancel && this.cancelBtn.textContent !== cancel) this.cancelBtn.textContent = cancel;
    this.waitBar.hidden = false;
    this.waitTick ||= setInterval(() => this.syncWait(), 10_000);
  }

  /**
   * The visitor cancels their waiting request (1.0.47). The button keeps the focus while it is sent (a disabled one would
   * lose it), so the focus moves on to the input when the strip goes.
   */
  private async cancelHandoff() {
    const b = this.cancelBtn;
    if (b.getAttribute("aria-disabled")) return;
    b.setAttribute("aria-disabled", "true");
    try {
      await this.chat.human.cancel();
    } catch (err) {
      if (!this.chat.ackRefused(err)) this.showBanner(errorText(this.env.t, err));
    } finally {
      b.removeAttribute("aria-disabled");
      this.syncHandoff();
    }
  }

  /** Since when the visitor waits (ms, the server's time), while the strip above the input says it; else null. */
  private waitShown(): number | null {
    const { human } = this.chat;
    const v = this.nav.view;
    return human.pending && human.mode !== "human" && (v === "chat" || v === "paused") ? human.waitingSince : null;
  }

  private syncSubtitle() {
    const { env } = this;
    const { human } = this.chat;
    const t = env.t;
    const v = this.nav.view;
    const main = v === "chat" || v === "home" || v === "signin" || v === "paused";
    // Waiting: said once, by the strip where it shows.
    const status =
      human.mode === "human" && human.agentName
        ? t.handoffWith.replace("{name}", human.agentName)
        : (human.pending || human.mode === "human") && this.waitShown() === null
          ? t.handoffWaiting
          : null;
    const text = main ? (status ?? env.cfg?.theme?.subtitle?.trim() ?? "") : "";
    this.subtitle.textContent = text;
    this.subtitle.hidden = !text;
    this.titleSub.hidden = !text;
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
    // The sign-in screen offers nothing but signing in; the paused screen, nothing to ask.
    const gate = v === "signin" || v === "paused";
    // Shown again: its text (put back while it was hidden) is sized now.
    if (this.composer.footer.hidden && v === "chat") {
      this.composer.footer.hidden = false;
      this.composer.fit();
    } else this.composer.footer.hidden = v !== "chat";
    this.tabBar.hidden = !tabs || gate || v === "chat" || v === "article";
    this.tabBtns.messages.hidden = !env.cfg?.features.history;
    for (const [tab, b] of Object.entries(this.tabBtns)) {
      if (tab === nav.tab && !this.tabBar.hidden) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    this.backBtn.hidden = gate || (tabs ? !(v === "chat" || v === "article" || (v === "help" && (!!st.q || inCollection))) : v === "chat");
    // With tabs, Messages has its own "new conversation" button.
    this.newBtn.hidden = gate || (tabs && v !== "chat");
    this.historyBtn.hidden = gate || !env.cfg?.features.history || tabs;
    this.handoffBtn.hidden = gate || !env.cfg?.handoff?.enabled;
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
    this.syncWait();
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

  /** Instead of the chat while the page identifies nobody; `atOpen`: the opening of the panel already tells. */
  private showSignIn(atOpen = false) {
    if (!this.built) return;
    const was = this.nav.view;
    const active = this.ctx.root.activeElement;
    this.nav.view = "signin";
    // The screen says why: an error banner about it would repeat it.
    this.clearBanner();
    this.body.replaceChildren(signInScreen(this.env));
    this.body.scrollTop = 0;
    this.chrome();
    // Focus on something now hidden or gone (e.g. the input) moves to the screen, not back to the page.
    if (active && this.panel.contains(active) && (!active.isConnected || active.closest("[hidden]")))
      (this.body.querySelector<HTMLElement>(".ga-signin-btn") ?? this.body.querySelector<HTMLElement>(".ga-signin-text"))?.focus({ preventScroll: true });
    if (!atOpen && was !== "signin" && this.opened) this.announce(signInText(this.env));
  }

  /**
   * Paused for this visitor: the settings say so (or the server refused a question), unless a person handles the
   * conversation (that goes on). A request for a person still in the queue (also after a person handed the conversation
   * back) is followed meanwhile: nothing can be asked of the assistant, and a person taking it over brings the chat back.
   */
  private pausedNow(): boolean {
    return !!this.raw?.paused && this.chat.human.mode !== "human";
  }

  /** After the settings were read again, or a person joined or left: the paused view while nothing can be asked of the assistant, else the chat. */
  private syncPaused() {
    if (!this.built) return;
    if (this.nav.view === "paused" && !this.pausedNow()) {
      // Focus in the paused view moves to the input, where a refused question waits; on touch screens to the
      // conversation, so no keyboard opens.
      const a = this.ctx.root.activeElement;
      const had = !!a && a !== this.body && this.body.contains(a);
      this.renderChat();
      if (had) (this.mediaCoarse?.matches ? this.body : this.composer.input).focus({ preventScroll: true });
    }
    // Read out with the notice of what changed (a person left or closed the request, see readPaused).
    else if (this.nav.view === "chat" && this.pausedNow()) this.showPaused(true);
  }

  /**
   * The server refused something because the widget is paused: the paused screen, or a banner while a person handles
   * the conversation; `keep`: an answer the pause stopped stays, with the pause's notice under it (the message view
   * draws it).
   */
  private pausedByServer(keep?: boolean) {
    // The server says so before the settings do (they are cached for a minute): kept until they are read again, or
    // until the server takes a question again.
    if (this.raw && !this.raw.paused) this.raw = { ...this.raw, paused: (this.assumedPause = { mode: "notice" }) };
    this.settingsAt = Date.now();
    // Read out as the paused screen is.
    if (keep) {
      if (this.opened) this.announce(this.env.t.paused);
    }
    else if (this.pausedNow()) this.showPaused();
    // A person handles the conversation: it stays, with the reason above the input.
    else this.showBanner(this.env.t.paused);
  }

  /**
   * The paused text in the input's place: while a request for a person waits, that it stays in the queue and a person
   * can still reply here (the usual text says to try again later).
   */
  private pausedText(): string {
    const { t } = this.env;
    const { human } = this.chat;
    return human.pending && human.mode !== "human" ? t.handoffReleasedPaused : t.paused;
  }

  /** The paused text kept true as messages are added (a notice that the request ended); not read out again. */
  private syncPausedText() {
    if (this.nav.view !== "paused") return;
    const p = this.body.querySelector(":scope > .ga-paused-under #ga-paused-text");
    const text = this.pausedText();
    if (p && p.textContent !== text) p.textContent = text;
  }

  /**
   * Instead of the chat while the widget is paused; `quiet`: something else already tells (the opening of the panel, a
   * hand-back's notice). A conversation stays readable: the paused text, notice and links take the input's place,
   * under it.
   */
  private showPaused(quiet = false) {
    if (!this.built) return;
    const was = this.nav.view;
    const active = this.ctx.root.activeElement;
    const b = this.body;
    this.nav.view = "paused";
    // The screen says why: an error banner about it would repeat it.
    this.clearBanner();
    let under: HTMLElement | null = null;
    const said = this.chat.messages.length ? this.pausedText() : this.env.t.paused;
    if (this.chat.messages.length) {
      this.list.render();
      under = b.appendChild(pausedScreen(this.env, true, true, said));
    } else b.replaceChildren(pausedScreen(this.env));
    this.chrome();
    // From the top, or with the start of what replaces the input in view (the browser stops at the end).
    b.scrollTop = under ? under.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 12 : 0;
    // Focus on something now hidden or gone (e.g. the input) moves to the screen, not back to the page; so does focus the
    // page got when what had it in the panel was removed (e.g. the approval card after a decision).
    const fell = !active && this.lastFocus && !this.lastFocus.isConnected;
    if (fell || (active && this.panel.contains(active) && (!active.isConnected || active.closest("[hidden]"))))
      b.querySelector<HTMLElement>("#ga-paused-text")?.focus({ preventScroll: true });
    if (!quiet && was !== "paused" && this.opened) this.announce(said);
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
    this.composer.focus();
  }

  private newChat() {
    if (this.chat.running) void this.chat.stop();
    this.nav.view = "chat";
    this.chat.reset();
  }

  private async requestHandoff() {
    // Already asked (or a person is answering): the button stays focusable and says so; while the strip shows, the focus
    // goes to its cancel button (a tap shows where the request is).
    if (this.handoffBtn.getAttribute("aria-disabled") === "true") {
      if (!this.waitBar.hidden && !this.cancelBtn.hidden) this.cancelBtn.focus();
      return;
    }
    const { human } = this.chat;
    await this.ready().catch(() => {});
    // Asked first (1.0.47): the card in the conversation; nothing is sent before Yes.
    if (human.confirming()) {
      if (this.nav.view !== "chat") this.renderChat();
      return human.offer();
    }
    this.handoffBtn.setAttribute("aria-disabled", "true");
    try {
      await this.ask();
    } finally {
      this.syncHandoff();
    }
  }

  /** Asks for a person (`offer`: the card answered Yes); a failure shows, unless the visitor waits by now. True when asked. */
  private async ask(offer?: ViewMessage): Promise<boolean> {
    try {
      return await this.chat.human.request(offer);
    } catch (err) {
      // Paused, and no conversation to ask in yet (the server takes a request in one already started).
      if (err instanceof ApiError && err.code === "widget_paused") this.pausedByServer();
      // Asked in another tab meanwhile: nothing to try again.
      else if (!this.chat.ackRefused(err) && !this.chat.human.pending) this.failed = this.showBanner(err instanceof ApiError && err.code === "rate_limited" ? errorText(this.env.t, err) : this.env.t.handoffFailed);
      return false;
    }
  }

  /**
   * The visitor's answer to an offer of a person (1.0.47). Yes asks (the assistant's offer by its id); while it is sent
   * both buttons wait; asked, the card becomes the line of the answer. No sends nothing. The focus moves on (keepFocus).
   */
  private async answerOffer(vm: ViewMessage, yes: boolean) {
    const p = vm.proposal;
    if (!p?.open || p.busy) return;
    if (!yes) return this.chat.human.decline(vm);
    p.busy = true;
    this.list.update(vm);
    const asked = await this.ask(vm);
    // Asked: the card became its line (human.ts). Not asked: an open card has its buttons again; one closed meanwhile
    // (a question sent, a person joined) stays closed and nothing was answered: the person button asks.
    p.busy = false;
    if (!asked) this.list.update(vm);
    this.syncHandoff();
  }

  /**
   * A message drawn again or removed (`change`) that had the focus and lost it (a card answered or gone by): the focus stays
   * in the panel, on the input, or after a tap on the conversation (no keyboard opens over it). At once for a message
   * removed (keys typed right after the click go into the input), else once the message is drawn, which puts the focus
   * back where it was in a card still open.
   */
  private keepFocus(change: () => void) {
    const root = this.ctx.root;
    // A widget taken off the page (destroy) keeps nothing.
    const had = !!this.panel?.isConnected && this.panel.contains(root.activeElement);
    change();
    const back = () => {
      if (root.activeElement) return;
      if (this.touchInput || this.mediaCoarse?.matches || this.composer.footer.hidden) this.body.focus({ preventScroll: true });
      else this.composer.focus();
    };
    if (had) back(), requestAnimationFrame(back);
  }

  /** An error or notice above the composer (in every view), announced at once. */
  private showBanner(text: string) {
    if (!this.built) return;
    const t = this.env.t;
    const close = h("button", { class: "ga-icon-btn", type: "button", html: I.x, "aria-label": t.dismiss, title: t.dismiss });
    const banner = h("div", { class: "ga-banner", role: "alert" }, h("span", { class: "ga-banner-text", text }), close);
    close.addEventListener("click", () => {
      banner.remove();
      if (this.nav.view === "chat") this.composer.input.focus();
    });
    this.bannerMoves = this.nav.moves;
    this.bannerSlot.replaceChildren(banner);
    return banner;
  }

  private clearBanner() {
    if (this.built) this.bannerSlot.replaceChildren();
  }

  private announce(text: string | Part[]) {
    this.live.textContent = "";
    setTimeout(() => this.live.replaceChildren(...(typeof text === "string" ? [text] : text.map((p) => h("span", { lang: p.lang, text: `${p.text} ` })))), 50);
  }
}

window.__mAiAMount = (ctx) => new App(ctx).handle;
