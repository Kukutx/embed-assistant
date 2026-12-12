/**
 * m-ai-a loader (a few KB). Embed with:
 *   <script src="https://YOUR-SERVER/widget/loader.js" data-widget-id="wgt_..." async></script>
 * or define `window.MAiAConfig = { widgetId: "wgt_..." }` before loading it.
 *
 * It renders the launcher immediately and downloads the chat UI only on first use.
 * It distrusts the page it runs on: see "Host pages" in docs/security.md.
 */
import type { PublicWidgetConfig } from "@m-ai-a/protocol";
import {
  chooseLanguage,
  renderLauncher,
  resolveLook,
  type LanguageConfig,
  type Look,
  DEFAULT_ACCENT,
  type AppHandle,
  type MAiAApi,
  type EventName,
  type Listener,
  type PageContextInput,
  type ToolRegistration,
  type UserTokenProvider,
  type WidgetOptions,
} from "./shared.js";
import { LAUNCHER_TEXTS } from "./i18n/launcher.js";
import type { Locale } from "./i18n/index.js";
import { SYSTEM_FONT, presetName } from "./presets.js";
import { applyBaseTheme, intIn, resolveTheme, setStyle, setStyleNonce, type SavedTheme } from "./theme-base.js";

const FONT = `var(--ga-font,${SYSTEM_FONT})`;

/**
 * Alias until 1.0.48: what the widget kept in this browser under its old name (conversation, handoff, notices,
 * privacy acknowledgement, teaser...) moves to the new one, once, before anything reads it. A value under the new
 * name wins; the old key is deleted.
 */
function movePrefix(from: string, to: string): void {
  for (const kind of ["localStorage", "sessionStorage"] as const)
    try {
      const s = window[kind];
      const old: string[] = [];
      for (let i = 0; i < s.length; i++) if (s.key(i)?.startsWith(from)) old.push(s.key(i)!);
      for (const k of old) {
        const now = to + k.slice(from.length);
        if (s.getItem(now) === null) s.setItem(now, s.getItem(k)!);
        s.removeItem(k);
      }
    } catch {
      /* storage blocked or full */
    }
}

(() => {
  const w = window as unknown as Record<string, unknown>;
  const own = (o: unknown, k: string): unknown => (o && Object.prototype.hasOwnProperty.call(o, k) ? (o as Record<string, unknown>)[k] : undefined);
  // Page objects count only as plain objects: <a id="MAiAConfig" name="apiBase" href="…"> (DOM clobbering)
  // makes window.MAiAConfig an element, which must not configure anything.
  const plain = (x: unknown): x is object => !!x && Object.getPrototypeOf(x) === Object.prototype;
  // The page API is window.MAiA; under its old name it is the same object (an alias until 1.0.48).
  const names = ["MAiA", "EmbedAssistant"]; // alias until 1.0.48
  try {
    // Loaded twice. An element with id="MAiA" or a frame named so is not an installed API.
    if (names.some((n) => typeof own(w[n], "open") === "function" && typeof own(w[n], "version") === "string")) {
      // One widget per page: a second tag for another widget is ignored, and the site's developer is told.
      const tag = (document.currentScript ?? [...document.querySelectorAll("script[data-widget-id]")].pop()) as HTMLScriptElement | undefined;
      const id = tag?.dataset?.widgetId;
      if (id && id !== document.querySelector("[data-m-ai-a]")?.getAttribute("data-m-ai-a")) console.warn(`[m-ai-a] ${id} ignored: one widget per page`);
      return;
    }
  } catch {
    /* a cross-origin frame named MAiA */
  }
  // Calls queued before the loader ran: window.MAiA = [["open"], ["on", "ready", fn]].
  const queue: unknown[] = names.flatMap((n) => (Array.isArray(w[n]) ? w[n] : []));

  // Only a real script element: <img name="currentScript" src="https://evil/…"> must not choose where code is loaded from.
  const isScript = (s: unknown): s is HTMLScriptElement => s instanceof HTMLScriptElement;
  const current = document.currentScript;
  const found = isScript(current) ? current : document.querySelector("script[src*='/widget/loader.js']");
  const script = isScript(found) ? found : null;
  const ds = script?.dataset;
  // MAiAConfig, else the same under its old name (an alias until 1.0.48).
  const cfgName = w.MAiAConfig === undefined ? "EmbedAssistantConfig" : "MAiAConfig"; // alias until 1.0.48
  const globalCfg = plain(w[cfgName]) ? w[cfgName] : undefined;
  if (w[cfgName] !== undefined && !globalCfg) console.warn(`[m-ai-a] window.${cfgName} ignored: not a plain object`);
  const text = (v: unknown) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);
  /** An option from MAiAConfig (wins) or the script's data-* attribute; only plain values. */
  const pick = (key: string): string | undefined => text(own(globalCfg, key)) ?? text(own(ds, key));
  const flag = (key: string, dflt: boolean) => {
    const v = pick(key);
    return v === undefined ? dflt : v !== "false" && v !== "0";
  };
  const int = (key: string, max: number) => {
    const v = pick(key);
    return v ? intIn(Number(v), max) : undefined;
  };

  const widgetId = pick("widgetId");
  if (!widgetId) {
    console.warn("[m-ai-a] missing data-widget-id");
    return;
  }
  const scriptOrigin = script?.src ? new URL(script.src, location.href).origin : location.origin;
  const position = pick("position");
  const mode = pick("mode");
  const accent = pick("accentColor");
  const preset = pick("preset");
  const storage = pick("storage");
  const teaserDelay = pick("teaserDelay");
  const strings = own(globalCfg, "strings");
  const options: WidgetOptions = {
    widgetId,
    apiBase: (pick("apiBase") ?? scriptOrigin).replace(/\/$/, ""),
    locale: pick("locale"),
    position: position === "bottom-left" || position === "bottom-right" ? position : undefined,
    // "#rrggbb", or "auto" to use the host page's brand colour (theme-base.ts hostAccent).
    accentColor: /^#[0-9a-f]{6}$/i.test(accent ?? "") || accent === "auto" ? accent : undefined,
    accentProbe: pick("accentProbe"),
    mode: mode === "light" || mode === "dark" || mode === "auto" ? mode : undefined,
    preset: preset ? presetName(preset) : undefined,
    icon: pick("icon"),
    iconUrl: pick("iconUrl"),
    launcherLabel: pick("launcherLabel"),
    teaser: pick("teaser"),
    teaserDelay: teaserDelay && Number.isFinite(Number(teaserDelay)) ? Number(teaserDelay) : undefined,
    launcher: flag("launcher", true),
    open: flag("open", false),
    pageContext: flag("pageContext", true),
    messageContent: flag("messageContent", true),
    zIndex: int("zIndex", 2147483647),
    zIndexOpen: int("zIndexOpen", 2147483647),
    offsetX: int("offsetX", 400),
    offsetY: int("offsetY", 400),
    launcherShape: pick("launcherShape"),
    storage: storage === "session" || storage === "local" ? storage : undefined,
    nonce: pick("nonce") ?? (script?.nonce || undefined),
    target: pick("target"),
    // The chat UI uses only its string values.
    strings: plain(strings) ? (strings as Record<string, string>) : undefined,
  };
  movePrefix("embed-assistant:", "m-ai-a:"); // alias until 1.0.48
  const assetBase = script?.src ? script.src.replace(/[^/]*$/, "") : `${options.apiBase}/widget/`;
  /** A value the chat UI keeps for this widget (client.ts), in the storage it uses. */
  const stored = (name: string) => {
    try {
      return (options.storage === "session" ? sessionStorage : localStorage).getItem(`m-ai-a:${widgetId}:${name}`);
    } catch {
      return null; // storage blocked
    }
  };

  // ---------------------------------------------------------------- host + launcher
  const host = document.createElement("div");
  host.setAttribute("data-m-ai-a", widgetId);
  host.setAttribute("data-embed-assistant", widgetId); // the old name, an alias until 1.0.48: sites' CSS selects it
  // !important beats page rules such as [data-m-ai-a]{letter-spacing:2px!important}. `all` leaves
  // custom properties alone, so the documented token overrides ([data-m-ai-a]{--ga-…}) still apply.
  host.style.cssText = "all:initial!important";
  // Keys typed in the widget are not the page's keyboard shortcuts (the widget handles its own, e.g. Esc, inside).
  for (const type of ["keydown", "keyup", "keypress"]) host.addEventListener(type, (e) => e.stopPropagation());
  const root = host.attachShadow({ mode: "open" });
  setStyleNonce(root, options.nonce);
  // Launcher and hint use the design tokens (styles.ts); fallbacks cover the time before the app is loaded.
  const setLauncherStyle = (pos: string) => {
    const side = pos === "bottom-left" ? "left" : "right";
    const z = "z-index:var(--ga-z-index,2147483000)";
    setStyle(
      root,
      "launcher",
      /* css */ `.ga-launcher{position:fixed;${side}:var(--ga-offset-x,20px);bottom:var(--ga-offset-y,20px);${z};
width:var(--ga-launcher-size,56px);height:var(--ga-launcher-size,56px);border-radius:var(--ga-launcher-radius,50%);
border:var(--ga-launcher-border,none);cursor:pointer;background:var(--ga-launcher-bg,var(--ga-accent));
color:var(--ga-launcher-fg,var(--ga-accent-text));display:grid;place-items:center;
box-shadow:var(--ga-launcher-shadow,0 6px 24px rgba(0,0,0,.18),0 2px 6px rgba(0,0,0,.12));transition:transform .15s ease,box-shadow .15s ease;
-webkit-tap-highlight-color:transparent;padding:0}
.ga-launcher.ga-pill{width:auto;height:52px;border-radius:var(--ga-launcher-pill-radius,26px);padding-block:0;padding-inline:16px 20px;
display:flex;align-items:center;gap:8px;font:600 15px/1 ${FONT};letter-spacing:.01em;white-space:nowrap;max-width:calc(100vw - 40px)}
.ga-launcher-label{overflow:hidden;text-overflow:ellipsis}
.ga-look-icon{display:grid;place-items:center}
.ga-look-img{display:block;object-fit:contain;border-radius:6px}
.ga-teaser{position:fixed;${side}:var(--ga-offset-x,20px);bottom:calc(var(--ga-offset-y,20px) + var(--ga-launcher-size,56px) + 12px);${z};
max-width:min(300px,calc(100vw - 40px));display:flex;align-items:flex-start;gap:4px;padding-block:10px;padding-inline:14px 6px;
border-radius:var(--ga-radius-md,min(12px,var(--ga-radius,16px)));border-inline-start:3px solid var(--ga-accent);
background:var(--ga-bg,#fff);color:var(--ga-fg,#16181d);box-shadow:0 8px 28px rgba(16,24,40,.18),0 1px 4px rgba(16,24,40,.1);
font:14px/1.45 ${FONT};animation:ga-teaser-in .2s ease-out}
:host([data-ga-scheme=dark]) .ga-teaser{background:var(--ga-surface,#25272c);color:var(--ga-fg,#ececee)}
.ga-teaser-text{all:unset;cursor:pointer;flex:1;overflow-wrap:anywhere}
.ga-teaser-close{all:unset;cursor:pointer;width:24px;height:24px;display:grid;place-items:center;border-radius:var(--ga-radius-sm,6px);opacity:.6;flex:none;font-size:18px;line-height:1}
.ga-teaser-close:hover{opacity:1}
.ga-teaser-text:focus-visible,.ga-teaser-close:focus-visible{outline:2px solid var(--ga-focus,var(--ga-accent));outline-offset:2px}
@keyframes ga-teaser-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.ga-launcher:hover{filter:brightness(.94);transform:translateY(-1px)}
.ga-launcher:focus-visible{outline:3px solid var(--ga-focus,var(--ga-accent));outline-offset:2px;
box-shadow:0 0 0 2px var(--ga-focus-halo,#fff),0 0 0 7px var(--ga-focus-halo,#fff)}
.ga-launcher[hidden]{display:none}
@media (forced-colors:active){.ga-launcher{border:2px solid ButtonText}}
@media (prefers-reduced-motion:reduce){.ga-teaser{animation:none}.ga-launcher{transition:none}.ga-launcher:hover{transform:none}}
@media print{:host,.ga-launcher,.ga-teaser{display:none!important}}`,
    );
  };
  setLauncherStyle(options.position ?? "bottom-right");

  // Theme: preset + accent + light/dark (theme-base.ts resolveTheme), applied again when the saved settings arrive.
  const themeFor = (saved?: SavedTheme) =>
    resolveTheme(options, saved, Boolean(matchMedia?.("(prefers-color-scheme: dark)").matches), DEFAULT_ACCENT);
  applyBaseTheme(root, themeFor());

  let launcher: HTMLButtonElement | null = null;
  // Texts of the button and the hint in the visitor's language, chosen as the chat chooses it (shared.ts).
  let lang = "en";
  let dismiss = LAUNCHER_TEXTS.en[1];
  const setLanguage = (cfg?: LanguageConfig) => {
    lang = chooseLanguage(options.locale, cfg, stored("lang"), (l) => !!own(LAUNCHER_TEXTS, l));
    const [name, close] = LAUNCHER_TEXTS[lang as Locale];
    host.lang = lang;
    dismiss = close;
    launcher?.setAttribute("data-ga-name", name);
  };
  // Inline mode: render inside a page element instead of floating.
  let container: Element | null = null;
  if (options.target) {
    try {
      container = document.querySelector(options.target);
    } catch {
      container = null;
    }
    if (container) {
      options.inline = true;
      options.launcher = false;
      host.style.cssText = "all:initial!important;display:block!important;width:100%!important;height:100%!important;min-height:inherit!important";
    } else console.warn(`[m-ai-a] target ${options.target} not found; using the floating button`);
  }
  if (options.launcher) {
    launcher = document.createElement("button");
    launcher.type = "button";
    launcher.className = "ga-launcher";
    launcher.hidden = true; // shown once the widget config confirms this site is allowed
    launcher.addEventListener("click", () => api.toggle());
    launcher.addEventListener("pointerenter", () => void loadApp(), { once: true });
    root.appendChild(launcher);
  }
  setLanguage();
  if (launcher) renderLauncher(launcher, resolveLook(options, undefined), false);

  // ---------------------------------------------------------------- events + queue
  const listeners = new Map<EventName, Set<Listener>>();
  const emit = (event: EventName, detail?: unknown) => {
    if (event === "open") hideTeaser(true);
    listeners.get(event)?.forEach((fn) => {
      try {
        fn(detail);
      } catch (err) {
        console.error(err);
      }
    });
  };
  const initial: { context: PageContextInput; identify: UserTokenProvider | null } = { context: {}, identify: null };
  const tools = new Map<string, ToolRegistration>();
  let app: AppHandle | null = null;
  let pending: ((a: AppHandle) => void)[] = [];
  /** Callers waiting for a result, told when the UI could not load. */
  let failed: ((err: Error) => void)[] = [];
  let loading: Promise<void> | null = null;

  /** A language's file next to the chat UI; 0 when it cannot be read within 3 seconds (the request is then stopped). */
  function languageFile(l: string): Promise<unknown> {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 3e3);
    return fetch(`${assetBase}i18n/${l}.json`, { signal: stop.signal })
      .then((r) => r.json())
      .catch(() => 0)
      .finally(() => clearTimeout(timer));
  }

  /** Why the server refused this widget here (a site it does not allow, no such widget): like its button, nothing opens. */
  let refused: Error | null = null;
  /** Refused: nothing queued runs, and callers waiting for a result are told why none comes. */
  const drop = (err: Error) => {
    pending = [];
    const waiting = failed;
    failed = [];
    waiting.forEach((fn) => fn(err));
  };

  /** One of the widget's files beside the loader: the chat UI, or the launcher styles (launcher-look.ts, `ms` at most). */
  const addScript = (file: string, ms?: number) =>
    new Promise<void>((resolve, reject) => {
      if (ms) setTimeout(reject, ms);
      const s = document.createElement("script");
      s.src = assetBase + file;
      s.async = true;
      s.crossOrigin = "anonymous";
      const nonce = script?.nonce || options.nonce;
      if (nonce) s.nonce = nonce;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("failed to load chat UI"));
      document.head.appendChild(s);
    });

  function loadApp(): Promise<void> {
    const l = lang;
    loading ??= Promise.all([
      window.__mAiAMount || addScript(__APP_FILE__),
      // The texts of the language in use, beside the chat UI (which holds English), so it opens in that language.
      // A request still running after 3 seconds is stopped by a timer (browsers without AbortSignal.timeout too), so
      // it does not hold the chat up: English then, and the chat UI asks again.
      l != "en" && languageFile(l),
    ])
      .then(([, t]) => {
        // Refused while the chat UI was on its way: it is not started (no open, no history entry).
        if (refused) return drop(refused);
        if (app || !window.__mAiAMount) return;
        app = window.__mAiAMount({ options, root, host, launcher, emit, initial, tools, strings: [l, t] });
        const queued = pending;
        pending = [];
        failed = [];
        queued.forEach((fn) => fn(app!));
      })
      .catch((err: Error) => {
        loading = null;
        const waiting = failed;
        failed = [];
        waiting.forEach((fn) => fn(err));
        emit("error", { code: "load_failed", message: err.message });
      });
    return loading;
  }

  const withApp = (fn: (a: AppHandle) => void) => {
    if (refused) return drop(refused);
    if (app) return fn(app);
    pending.push(fn);
    void loadApp();
  };

  /** Runs one queued command: ["open"], ["ask", "…"], ["on", "message", fn]… Only the API's own methods. */
  const run = (command: unknown) => {
    try {
      const [method, ...args] = command as [string, ...unknown[]];
      const fn = Array.isArray(command) && typeof method === "string" ? own(api, method) : undefined;
      if (typeof fn === "function") fn(...args);
      else console.warn("[m-ai-a] unknown command", command);
    } catch (err) {
      console.error(err);
    }
  };

  const api: MAiAApi = {
    version: __VERSION__,
    open: () => withApp((a) => a.open()),
    close: () => app?.close(),
    toggle: () => withApp((a) => a.toggle()),
    ask: (q) => withApp((a) => a.ask(q)),
    search: (q, opts) =>
      new Promise((resolve, reject) => {
        if (typeof q !== "string" || !q.trim()) return reject(new TypeError("[m-ai-a] search needs a query"));
        if (!app) failed.push(reject);
        withApp((a) => a.search(q, opts?.limit).then(resolve, reject));
      }),
    showHelp: (o) => withApp((a) => a.showHelp(o)),
    setContext: (ctx) => {
      initial.context = { ...initial.context, ...ctx };
      app?.setContext(ctx);
    },
    identify: (provider) => {
      initial.identify = provider;
      app?.identify(provider);
    },
    on: (event, fn) => {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(fn);
      return () => set!.delete(fn);
    },
    registerTool: (tool) => {
      if (!tool || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(tool.name) || typeof tool.handler !== "function" || !tool.description) {
        throw new TypeError("[m-ai-a] registerTool needs a valid name, a description and a handler");
      }
      tools.set(tool.name, tool);
      return () => {
        if (tools.get(tool.name) === tool) tools.delete(tool.name);
      };
    },
    unregisterTool: (name) => void tools.delete(name),
    destroy: () => {
      hideTeaser(false);
      app?.destroy();
      host.remove();
      delete window.MAiA;
      delete window.EmbedAssistant; // alias until 1.0.48
    },
    push: (...commands) => commands.forEach(run),
  };
  window.MAiA = window.EmbedAssistant = api; // alias until 1.0.48
  queue.forEach(run);

  // ---------------------------------------------------------------- teaser
  // A short message next to the button after a few seconds ("Questions about your order?"),
  // shown once per browser session and never again after it is dismissed or the chat is opened.
  let teaser: HTMLDivElement | null = null;
  let teaserTimer: ReturnType<typeof setTimeout> | undefined;
  const teaserKey = `m-ai-a:teaser:${options.widgetId}`;
  const teaserSeen = () => {
    try {
      return sessionStorage.getItem(teaserKey) === "1";
    } catch {
      return false;
    }
  };
  const rememberTeaser = () => {
    try {
      sessionStorage.setItem(teaserKey, "1");
    } catch {
      /* storage blocked: it may show again on the next page */
    }
  };
  function hideTeaser(remember: boolean) {
    clearTimeout(teaserTimer);
    teaser?.remove();
    teaser = null;
    if (remember) rememberTeaser();
  }
  function scheduleTeaser(text: string, delaySeconds: number) {
    if (!launcher || !text.trim() || teaserSeen()) return;
    teaserTimer = setTimeout(() => {
      if (!launcher || launcher.hidden || app?.isOpen()) return;
      teaser = document.createElement("div");
      teaser.className = "ga-teaser";
      teaser.setAttribute("role", "status");
      const body = document.createElement("button");
      body.type = "button";
      body.className = "ga-teaser-text";
      body.textContent = text.trim().slice(0, 140);
      body.addEventListener("click", () => api.open());
      const close = document.createElement("button");
      close.type = "button";
      close.className = "ga-teaser-close";
      close.textContent = "×";
      close.setAttribute("aria-label", dismiss);
      close.addEventListener("click", () => hideTeaser(true));
      teaser.append(body, close);
      root.appendChild(teaser);
      // Shown once per session: it must not come back on every page the visitor opens.
      rememberTeaser();
    }, Math.max(0, Math.min(120, delaySeconds)) * 1000);
  }

  // ---------------------------------------------------------------- boot
  const boot = () => {
    (container ?? document.body).appendChild(host);
    // Prefetch public config (HTTP-cached) to theme the launcher and confirm the site is allowed.
    fetch(`${options.apiBase}/v1/widgets/${encodeURIComponent(options.widgetId)}/config`, { credentials: "omit" })
      .then(async (res) => {
        if (!res.ok) {
          const err = new Error(`config ${res.status}`);
          // Refused, not a failure that may pass (the network, the server, too many requests).
          if (res.status < 500 && res.status != 429) refused = err;
          throw err;
        }
        type Texts = { launcherLabel?: string | null; teaser?: string | null };
        const cfg = (await res.json()) as PublicWidgetConfig & LanguageConfig & {
          theme: SavedTheme & Look & Texts & { position: string; teaserDelay?: number };
          texts?: Record<string, Texts>;
          features?: { storage?: string };
          paused?: { mode?: string } | null;
        };
        // The chat UI reads the storage from the options when it starts (the page's choice wins).
        if (cfg.features?.storage === "session") options.storage ??= "session";
        setLanguage(cfg);
        // The button's label and the hint in that language: its version's, else the main ones (data-* still win).
        const theme = { ...cfg.theme, ...(cfg.texts || {})[lang] };
        setLauncherStyle(options.position ?? theme.position);
        applyBaseTheme(root, themeFor(theme));
        if (launcher && !app?.isOpen()) renderLauncher(launcher, resolveLook(options, theme), false);
        // Paused with the chat hidden: no button (the chat UI shows it for a request for a person still open).
        const hide = (cfg.paused || {}).mode == "hide";
        // The button styles and hints of 1.0.47 are a file of their own, for the widgets the server marks; the button
        // waits for it (else it would change its look on screen), 3 seconds at most.
        const look = launcher && cfg.launcherLook;
        if (launcher) launcher.hidden = hide || !!look;
        emit("ready");
        // Paused, also with the button, or opened by the page at load: no hint (it would invite a question nothing
        // answers, or show while the chat is coming).
        const teaser = () =>
          cfg.paused || options.open || options.inline || scheduleTeaser(options.teaser ?? theme.teaser ?? "", options.teaserDelay ?? theme.teaserDelay ?? 8);
        if (look)
          addScript(__LOOK_FILE__, 3e3)
            .then(() => window.__mAiALook!(launcher!, options, cfg, api, teaser))
            // Not loaded within 3 seconds: the button as without the styles (a file that comes later is ignored).
            .catch(teaser)
            .finally(() => hide || (launcher!.hidden = false));
        if (options.open || options.inline) api.open();
        else if (!look) teaser();
        // A request for a person still open (set by the chat UI): it loads now to follow the replies (unread badge).
        if (stored("handoff")) void loadApp();
      })
      .catch((err: Error) => {
        console.warn("[m-ai-a] widget unavailable on this site:", err.message);
        // A chat the page opened meanwhile goes too, and a search it asked for is refused.
        if (refused) {
          app?.destroy();
          // Gone: close(), identify() and setContext() reach nothing, and a search is refused like the rest.
          app = null;
          host.remove();
          drop(refused);
        }
        emit("error", { code: "config_failed", message: err.message });
      });
  };
  if (document.body) boot();
  else document.addEventListener("DOMContentLoaded", boot, { once: true });

  window.dispatchEvent(new CustomEvent("m-ai-a:loaded"));
  window.dispatchEvent(new CustomEvent("embed-assistant:loaded")); // the old name, an alias until 1.0.48
})();
