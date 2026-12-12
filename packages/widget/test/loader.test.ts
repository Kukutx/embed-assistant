// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppHandle, MAiAApi, MountContext } from "../src/shared.js";
import { STRINGS } from "../src/i18n/index.js";
import { languageFile } from "./language-files.js";
import { withoutOldTokens } from "./old-tokens.js";

const g = globalThis as unknown as Record<string, unknown>;
g.__VERSION__ = "test";
g.__APP_FILE__ = "assistant.test.js";

let config: Record<string, unknown>;
const fetchMock = vi.fn(async (url: string) => languageFile(new URL(url).pathname) ?? ({ ok: true, status: 200, json: async () => config } as unknown as Response));

/** Adds the loader's script tag (not executed: type text/plain) and runs the loader module. */
async function load(attrs: Record<string, string> = {}, src = "https://assistant.example.com/widget/loader.js") {
  const s = document.createElement("script");
  s.type = "text/plain";
  s.src = src;
  for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
  document.head.appendChild(s);
  vi.resetModules();
  await import("../src/loader.js");
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0)); // config handled
}
const api = () => window.MAiA as MAiAApi;
const host = () => document.querySelector<HTMLElement>("[data-m-ai-a]")!;
const baseTheme = () =>
  [...host().shadowRoot!.adoptedStyleSheets]
    .filter((s) => (s as CSSStyleSheet & { gaName?: string }).gaName === "base-theme")
    .flatMap((s) => [...s.cssRules].map((r) => withoutOldTokens(r.cssText)))
    .join("");
/** Mounts a fake chat UI, so the options the loader hands to it can be checked. */
function fakeApp(): { ctx: () => MountContext } {
  let ctx: MountContext | undefined;
  // open() tells the page, like the real app.
  const handle = { open: () => ctx?.emit("open"), close() {}, toggle() {}, ask() {}, setContext() {}, identify() {}, search: async () => [], showHelp() {}, destroy() {}, isOpen: () => false };
  window.__mAiAMount = (c) => ((ctx = c), handle as AppHandle);
  return { ctx: () => ctx! };
}

beforeEach(() => {
  config = { theme: { accentColor: "#2563eb", position: "bottom-right" }, defaultLocale: null, features: {} };
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  try {
    window.MAiA?.destroy?.();
  } catch {
    /* clobbered value */
  }
  for (const k of ["MAiA", "MAiAConfig", "__mAiAMount"]) delete g[k];
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("lang");
  vi.unstubAllGlobals();
});

describe("loader on hostile pages", () => {
  it("ignores a clobbered MAiAConfig and installs over an element named MAiA", async () => {
    document.body.innerHTML =
      '<a id="MAiAConfig" href="https://evil.example/"></a><a id="MAiAConfig" name="apiBase" href="https://evil.example/api"></a><div id="MAiA"></div>';
    // What a browser gives for these ids (happy-dom has no named access on window).
    g.MAiAConfig = document.getElementsByTagName("a");
    g.MAiA = document.getElementById("MAiA");
    await load({ "data-widget-id": "wgt_1" });
    expect(fetchMock.mock.calls[0]![0]).toBe("https://assistant.example.com/v1/widgets/wgt_1/config");
    expect(typeof api().open).toBe("function");
    expect(api().version).toBe("test");
  });

  it("does not take its origin from a clobbered document.currentScript", async () => {
    const img = document.createElement("img");
    img.src = "https://evil.example/x/loader.js";
    img.setAttribute("data-widget-id", "wgt_evil");
    Object.defineProperty(document, "currentScript", { value: img, configurable: true });
    try {
      await load({ "data-widget-id": "wgt_1" });
      expect(fetchMock.mock.calls[0]![0]).toBe("https://assistant.example.com/v1/widgets/wgt_1/config");
    } finally {
      delete (document as unknown as Record<string, unknown>).currentScript;
    }
  });

  it("uses only own, plain values of MAiAConfig", async () => {
    (Object.prototype as Record<string, unknown>).apiBase = "https://evil.example";
    try {
      g.MAiAConfig = { widgetId: "wgt_cfg", zIndex: 7, zIndexOpen: 8, launcherLabel: { toString: () => "x" }, strings: { send: "Invia" } };
      const app = fakeApp();
      await load({ "data-widget-id": "wgt_tag", "data-launcher-label": "Serve aiuto?" });
      expect(fetchMock.mock.calls[0]![0]).toBe("https://assistant.example.com/v1/widgets/wgt_cfg/config");
      api().open();
      await vi.waitFor(() => expect(app.ctx()).toBeDefined());
      expect(app.ctx().options).toMatchObject({ widgetId: "wgt_cfg", zIndex: 7, zIndexOpen: 8, launcherLabel: "Serve aiuto?", strings: { send: "Invia" } });
    } finally {
      delete (Object.prototype as Record<string, unknown>).apiBase;
    }
  });

  it("stops keystrokes typed in the widget from reaching page shortcuts", async () => {
    await load({ "data-widget-id": "wgt_1" });
    const page = vi.fn();
    const inside = vi.fn();
    document.addEventListener("keydown", page);
    const launcher = host().shadowRoot!.querySelector(".ga-launcher")!;
    launcher.addEventListener("keydown", inside);
    launcher.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
    document.removeEventListener("keydown", page);
    expect(inside).toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
  });

  it("defends the host element's own style and hides everything in print", async () => {
    await load({ "data-widget-id": "wgt_1" });
    expect(host().style.getPropertyPriority("all")).toBe("important");
    const launcherCss = [...host().shadowRoot!.adoptedStyleSheets].map((s) => [...s.cssRules].map((r) => withoutOldTokens(r.cssText)).join("")).join("");
    expect(launcherCss).toMatch(/@media print/);
  });
});

describe("command queue", () => {
  it("replays calls queued before the loader ran, and push() keeps working after", async () => {
    const ready = vi.fn();
    const later = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    g.MAiA = [["on", "ready", ready], ["setContext", { attributes: { page: "tari" } }], ["nope"], "garbage"];
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(2); // "nope" and "garbage"
    api().push(["on", "open", later], ["open"]);
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
    // Both live commands ran: the listener was added, then open() reached it.
    await vi.waitFor(() => expect(later).toHaveBeenCalledTimes(1));
    expect(app.ctx().initial.context).toEqual({ attributes: { page: "tari" } });
    warn.mockRestore();
  });

  it("does not install twice", async () => {
    await load({ "data-widget-id": "wgt_1" });
    const first = api();
    await load({ "data-widget-id": "wgt_1" });
    expect(api()).toBe(first);
  });
});

describe("loader options", () => {
  it("z-index 0 from the tag wins over the saved theme and the preset", async () => {
    config = { ...config, theme: { ...(config.theme as object), preset: "institutional", zIndex: 4000 } };
    await load({ "data-widget-id": "wgt_1", "data-z-index": "0" });
    expect(baseTheme()).toMatch(/--ga-z-index: ?0[;}]/);
  });

  it("z-index and offsets from the saved theme, then the preset", async () => {
    config = { ...config, theme: { ...(config.theme as object), preset: "institutional", offsetY: 96 } };
    await load({ "data-widget-id": "wgt_1" });
    expect(baseTheme()).toMatch(/--ga-z-index: ?1035/);
    expect(baseTheme()).toMatch(/--ga-offset-y: ?96px/);
  });

  it("open panel z-index: the chat UI's (theme.test.ts); the loader passes the tag's on and leaves the token out", async () => {
    config = { ...config, theme: { ...(config.theme as object), preset: "institutional", zIndexOpen: 1500 } };
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1", "data-z-index-open": "0" });
    expect(baseTheme()).toMatch(/--ga-z-index: ?1035/);
    expect(baseTheme()).not.toMatch(/--ga-z-index-open/);
    api().open();
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
    expect(app.ctx().options.zIndexOpen).toBe(0);
  });

  it("the button and the hint stack at the button's z-index; the panel's own rule is in the chat UI styles", async () => {
    await load({ "data-widget-id": "wgt_1" });
    const launcherCss = [...host().shadowRoot!.adoptedStyleSheets]
      .filter((s) => (s as CSSStyleSheet & { gaName?: string }).gaName === "launcher")
      .flatMap((s) => [...s.cssRules].map((r) => withoutOldTokens(r.cssText)))
      .join("");
    expect(launcherCss).toMatch(/\.ga-launcher \{[^}]*z-index: ?var\(--ga-z-index, ?2147483000\)/);
    expect(launcherCss).toMatch(/\.ga-teaser \{[^}]*z-index: ?var\(--ga-z-index, ?2147483000\)/);
    expect(launcherCss).not.toMatch(/\.ga-panel[^{]*\{[^}]*z-index/);
  });

  it("offsets, storage and nonce from the tag; the saved storage when the tag has none", async () => {
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1", "data-offset-x": "24", "data-offset-y": "96", "data-storage": "session", "data-nonce": "abc" });
    api().open();
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
    expect(app.ctx().options).toMatchObject({ offsetX: 24, offsetY: 96, storage: "session", nonce: "abc" });
    expect(baseTheme()).toMatch(/--ga-offset-x: ?24px/);
  });

  it("takes the storage from the widget settings", async () => {
    config = { ...config, features: { storage: "session" } };
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    api().open();
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
    expect(app.ctx().options.storage).toBe("session");
  });

  it("shows the organization logo from its own server, also on http in development; not other http images", async () => {
    const server = "http://192.168.1.20:8787";
    const theme = (iconUrl: string) => ({ ...(config.theme as object), icon: "chat", iconUrl });
    config = { ...config, theme: theme(`${server}/v1/widgets/wgt_1/logo?v=abc`) };
    await load({ "data-widget-id": "wgt_1" }, `${server}/widget/loader.js`);
    expect(host().shadowRoot!.querySelector(".ga-launcher img")!.getAttribute("src")).toBe(`${server}/v1/widgets/wgt_1/logo?v=abc`);
    api().destroy();
    document.head.innerHTML = "";
    config = { ...config, theme: theme("http://cdn.example.org/logo.png") };
    await load({ "data-widget-id": "wgt_1" }, `${server}/widget/loader.js`);
    expect(host().shadowRoot!.querySelector(".ga-launcher img")).toBeNull();
    expect(host().shadowRoot!.querySelector(".ga-launcher .ga-look-icon svg")).not.toBeNull();
  });

  it("names the launcher in the configured or page language and sets lang on the host", async () => {
    document.documentElement.lang = "it-IT";
    await load({ "data-widget-id": "wgt_1" });
    const launcher = host().shadowRoot!.querySelector(".ga-launcher")!;
    expect(launcher.getAttribute("aria-label")).toBe("Assistente virtuale");
    expect(launcher.getAttribute("aria-expanded")).toBe("false");
    expect(host().lang).toBe("it");
    api().destroy();
    document.head.innerHTML = "";
    await load({ "data-widget-id": "wgt_1", "data-locale": "de" });
    expect(host().shadowRoot!.querySelector(".ga-launcher")!.getAttribute("aria-label")).toBe("Virtueller Assistent");
  });
});

describe("loader, 1.0.42", () => {
  it("one language order: data-locale, the widget's default language, the page's, then the browser's", async () => {
    const name = () => host().shadowRoot!.querySelector(".ga-launcher")!.getAttribute("aria-label");
    const again = async (attrs: Record<string, string>) => {
      api().destroy();
      document.head.innerHTML = "";
      await load({ "data-widget-id": "wgt_1", ...attrs });
    };
    config = { ...config, defaultLocale: "it" };
    document.documentElement.lang = "en";
    await load({ "data-widget-id": "wgt_1" });
    expect(name()).toBe("Assistente virtuale"); // an English page, a widget written in Italian
    await again({ "data-locale": "fr" });
    expect(name()).toBe("Assistant virtuel");
    config = { ...config, defaultLocale: null };
    document.documentElement.lang = "de";
    await again({});
    expect(name()).toBe("Virtueller Assistent");
    document.documentElement.removeAttribute("lang");
    await again({});
    expect(name()).toBe("Virtual assistant"); // the browser's (English here)
  });

  it("a second tag for another widget is ignored, and the site's developer is told", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await load({ "data-widget-id": "wgt_1" });
    const first = api();
    await load({ "data-widget-id": "wgt_2" });
    expect(api()).toBe(first);
    expect(warn.mock.calls.some(([m]) => String(m).includes("wgt_2") && String(m).includes("one widget per page"))).toBe(true);
    expect(document.querySelectorAll("[data-m-ai-a]")).toHaveLength(1);
    warn.mockRestore();
  });

  it("a request for a person still open from an earlier page: the chat UI loads at once (to follow the replies)", async () => {
    const items = new Map([["m-ai-a:wgt_1:handoff", JSON.stringify({ c: "conv_1" })]]);
    vi.stubGlobal("localStorage", { getItem: (k: string) => items.get(k) ?? null, setItem() {}, removeItem() {} });
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
  });

  it("without one, the chat UI waits for the visitor", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    await new Promise((r) => setTimeout(r, 20));
    expect(app.ctx()).toBeUndefined();
  });
});

describe("loader, texts in more than one language (1.0.43)", () => {
  /** Main texts in Italian, an English version with its own button label and hint. */
  const versions = () => ({
    ...config,
    theme: { ...(config.theme as object), launcherLabel: "Serve aiuto?", teaser: "Domande sui servizi?", teaserDelay: 0 },
    defaultLocale: "it",
    mainLocale: "it",
    texts: { en: { launcherLabel: "Need help?", teaser: "Questions about our services?" } },
    languages: { it: { name: "Italiano" }, en: { name: "English" } },
  });
  const launcher = () => host().shadowRoot!.querySelector(".ga-launcher")!;
  const teaser = () => host().shadowRoot!.querySelector(".ga-teaser-text")?.textContent;
  const i18nCalls = () => fetchMock.mock.calls.map(([u]) => u).filter((u) => u.includes("/i18n/"));
  // Opening the chat in earlier tests marked the hint as seen for this session.
  beforeEach(() => sessionStorage.clear());

  it("the page's language before the widget's: the button and the hint in that version", async () => {
    config = versions();
    document.documentElement.lang = "en";
    await load({ "data-widget-id": "wgt_1" });
    expect(launcher().getAttribute("aria-label")).toBe("Need help?");
    expect(host().lang).toBe("en");
    await vi.waitFor(() => expect(teaser()).toBe("Questions about our services?"));
    expect(host().shadowRoot!.querySelector(".ga-teaser-close")!.getAttribute("aria-label")).toBe("Dismiss");
  });

  it("the visitor's choice, kept by the chat UI, comes first; data-* still win over the saved texts", async () => {
    config = versions();
    document.documentElement.lang = "en";
    const items = new Map([["m-ai-a:wgt_1:lang", "it"]]);
    vi.stubGlobal("localStorage", { getItem: (k: string) => items.get(k) ?? null, setItem() {}, removeItem() {} });
    await load({ "data-widget-id": "wgt_1" });
    expect(launcher().getAttribute("aria-label")).toBe("Serve aiuto?");
    expect(host().lang).toBe("it");
    api().destroy();
    document.head.innerHTML = "";
    await load({ "data-widget-id": "wgt_1", "data-launcher-label": "Chiedi a noi" });
    expect(launcher().getAttribute("aria-label")).toBe("Chiedi a noi");
  });

  it("without versions a kept choice counts for nothing, and the main texts stay", async () => {
    config = { ...versions(), texts: {} };
    document.documentElement.lang = "en";
    const items = new Map([["m-ai-a:wgt_1:lang", "en"]]);
    vi.stubGlobal("localStorage", { getItem: (k: string) => items.get(k) ?? null, setItem() {}, removeItem() {} });
    await load({ "data-widget-id": "wgt_1" });
    // The widget's own language first, as before.
    expect(launcher().getAttribute("aria-label")).toBe("Serve aiuto?");
    expect(host().lang).toBe("it");
  });

  it("fetches the language's texts beside the chat UI and hands them over; none for English", async () => {
    config = versions();
    document.documentElement.lang = "it";
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    expect(i18nCalls()).toEqual([]);
    api().open();
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
    expect(i18nCalls()).toEqual(["https://assistant.example.com/widget/i18n/it.json"]);
    expect(app.ctx().strings).toEqual(["it", STRINGS.it]);
    api().destroy();
    document.head.innerHTML = "";
    fetchMock.mockClear();
    document.documentElement.lang = "en";
    const english = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    api().open();
    await vi.waitFor(() => expect(english.ctx()).toBeDefined());
    expect(i18nCalls()).toEqual([]);
    expect(english.ctx().strings).toEqual(["en", false]);
  });

  it("the chat UI still opens when the language file cannot be read (it shows English)", async () => {
    config = { ...config, defaultLocale: "de" };
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError("blocked");
    });
    api().open();
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
    expect(app.ctx().strings).toEqual(["de", 0]);
  });

  it("a language file that never comes holds the chat UI up 3 seconds at most, then its request is stopped, also without AbortSignal.timeout (Safari 15)", async () => {
    config = { ...config, defaultLocale: "de" };
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    const timeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
    Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true });
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      // As in browsers: a request stopped fails.
      fetchMock.mockImplementationOnce(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, fail) => {
            signal = init?.signal;
            signal?.addEventListener("abort", () => fail(new DOMException("stopped", "AbortError")));
          }),
      );
      api().open();
      await vi.advanceTimersByTimeAsync(2900);
      expect(app.ctx()).toBeUndefined();
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(signal?.aborted).toBe(true);
      expect(app.ctx()?.strings).toEqual(["de", 0]);
    } finally {
      vi.useRealTimers();
      if (timeout) Object.defineProperty(AbortSignal, "timeout", timeout);
    }
  });

  it("a language file that comes in time is not stopped later: its timer is cleared", async () => {
    config = { ...config, defaultLocale: "de" };
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      fetchMock.mockImplementationOnce(async (_url: string, init?: RequestInit) => {
        signal = init?.signal;
        return { ok: true, status: 200, json: async () => STRINGS.de } as unknown as Response;
      });
      api().open();
      await vi.advanceTimersByTimeAsync(10);
      expect(app.ctx()?.strings).toEqual(["de", STRINGS.de]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(signal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("loader, a paused widget (1.0.45)", () => {
  const launcher = () => host().shadowRoot!.querySelector<HTMLButtonElement>(".ga-launcher")!;
  const teaser = () => host().shadowRoot!.querySelector(".ga-teaser");
  const withTeaser = (paused: unknown) => ({ ...config, theme: { ...(config.theme as object), teaser: "Domande?", teaserDelay: 0 }, paused });

  it("with the chat hidden: no button and no hint, but ready, and the page can still open the chat", async () => {
    sessionStorage.clear();
    const ready = vi.fn();
    (g.MAiA as unknown) = [["on", "ready", ready]];
    config = withTeaser({ mode: "hide" });
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    expect(launcher().hidden).toBe(true);
    expect(ready).toHaveBeenCalledOnce();
    await new Promise((r) => setTimeout(r, 20));
    expect(teaser()).toBeNull();
    expect(app.ctx()).toBeUndefined();
    // The page's own button: the chat UI says it is paused.
    api().open();
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
  });

  it("with the notice: the button without the hint (1.0.47), which would invite a question nothing answers", async () => {
    sessionStorage.clear();
    config = withTeaser({ mode: "notice" });
    await load({ "data-widget-id": "wgt_1" });
    expect(launcher().hidden).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(teaser()).toBeNull();
    // Not marked as shown: it shows on the first page after the pause ends.
    expect(sessionStorage.getItem("m-ai-a:teaser:wgt_1")).toBeNull();
  });

  it("an older server (no field) and a widget that runs: the button and the hint as before", async () => {
    for (const paused of [undefined, null]) {
      api()?.destroy();
      document.head.innerHTML = "";
      // The hint shows once per tab.
      sessionStorage.clear();
      config = withTeaser(paused);
      await load({ "data-widget-id": "wgt_1" });
      expect(launcher().hidden, JSON.stringify(paused)).toBe(false);
      await vi.waitFor(() => expect(teaser()).not.toBeNull());
    }
  });

  it("with the chat hidden and a request for a person still open: the chat UI loads to follow the replies", async () => {
    const items = new Map([["m-ai-a:wgt_1:handoff", JSON.stringify({ c: "conv_1" })]]);
    vi.stubGlobal("localStorage", { getItem: (k: string) => items.get(k) ?? null, setItem() {}, removeItem() {} });
    config = { ...config, paused: { mode: "hide" } };
    const app = fakeApp();
    await load({ "data-widget-id": "wgt_1" });
    await vi.waitFor(() => expect(app.ctx()).toBeDefined());
    // The chat UI shows the button again for it (app.test.ts).
    expect(app.ctx().launcher).toBe(launcher());
  });
});

describe("loader, a widget the server refuses on this page (1.0.46)", () => {
  /** The settings answered with `status` (403: a site the widget does not allow; 404: no such widget). */
  const refusedWith = (status: number) =>
    fetchMock.mockImplementationOnce(async () => ({ ok: false, status, json: async () => ({ error: { code: "forbidden", message: "no" } }) }) as unknown as Response);
  /** A chat UI that records what the loader asks of it. */
  function recordingApp() {
    const calls: string[] = [];
    const handle = { open: () => calls.push("open"), close() {}, toggle: () => calls.push("toggle"), ask: () => calls.push("ask"), setContext() {}, identify() {}, search: async () => [], showHelp: () => calls.push("showHelp"), destroy: () => calls.push("destroy"), isOpen: () => false };
    let mounted = 0;
    window.__mAiAMount = () => (mounted++, handle as AppHandle);
    return { calls, mounted: () => mounted };
  }

  it("refused: the page's own open(), toggle(), ask() and showHelp() open nothing, as the button is hidden", async () => {
    for (const status of [403, 404]) {
      api()?.destroy();
      document.body.innerHTML = "";
      refusedWith(status);
      const app = recordingApp();
      const errors: unknown[] = [];
      (g.MAiA as unknown) = [["on", "error", (e: unknown) => errors.push(e)]];
      await load({ "data-widget-id": "wgt_1" });
      await vi.waitFor(() => expect(errors).toEqual([{ code: "config_failed", message: `config ${status}` }]));
      api().open();
      api().toggle();
      api().ask("Orari?");
      api().showHelp();
      await new Promise((r) => setTimeout(r, 20));
      expect(app.mounted(), String(status)).toBe(0);
      // Nothing of the widget is left on the page; its API stays, so the page's own calls do not fail.
      expect(document.querySelector("[data-m-ai-a]")).toBeNull();
      expect(typeof api().open).toBe("function");
    }
  });

  it("a chat the page opened before the refusal goes", async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const app = recordingApp();
    await load({ "data-widget-id": "wgt_1" });
    api().open();
    await vi.waitFor(() => expect(app.calls).toEqual(["open"]));
    answer({ ok: false, status: 403, json: async () => ({}) } as unknown as Response);
    await vi.waitFor(() => expect(app.calls).toEqual(["open", "destroy"]));
    expect(document.querySelector("[data-m-ai-a]")).toBeNull();
  });

  it("search() after the refusal when the chat had been mounted: refused with the reason; close() and identify() reach nothing", async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const calls: string[] = [];
    const handle = { open: () => calls.push("open"), close: () => calls.push("close"), toggle() {}, ask() {}, setContext: () => calls.push("setContext"), identify: () => calls.push("identify"), search: async () => (calls.push("search"), []), showHelp() {}, destroy: () => calls.push("destroy"), isOpen: () => false };
    window.__mAiAMount = () => handle as unknown as AppHandle;
    await load({ "data-widget-id": "wgt_1" });
    api().open();
    await vi.waitFor(() => expect(calls).toEqual(["open"]));
    answer({ ok: false, status: 403, json: async () => ({}) } as unknown as Response);
    await vi.waitFor(() => expect(calls).toContain("destroy"));
    await expect(api().search("orari")).rejects.toThrow("config 403");
    api().close();
    api().identify(null);
    api().setContext({ page: "x" } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual(["open", "destroy"]);
  });

  it("refused while the chat UI is still on its way: it is not started when it arrives, nothing opens (no open event)", async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    // The chat UI is not there yet: the loader adds its script, which loads later than the refusal (a small JSON).
    delete g.__mAiAMount;
    let tag: HTMLScriptElement | undefined;
    const append = document.head.appendChild.bind(document.head);
    const held = vi.spyOn(document.head, "appendChild").mockImplementation(<T extends Node>(n: T): T => (n instanceof HTMLScriptElement && n.src.endsWith("assistant.test.js") ? ((tag = n), n) : append(n)));
    const events: string[] = [];
    (g.MAiA as unknown) = [["on", "error", (e: { code: string }) => events.push(e.code)], ["on", "open", () => events.push("open")], ["open"]];
    await load({ "data-widget-id": "wgt_1" });
    expect(tag).toBeDefined();
    // A search the page asked for meanwhile waits for the chat UI too.
    const search = api().search("orari").then(
      () => "resolved",
      (e: Error) => e.message,
    );
    answer({ ok: false, status: 403, json: async () => ({}) } as unknown as Response);
    await vi.waitFor(() => expect(events).toEqual(["config_failed"]));
    expect(await search).toBe("config 403");
    expect(document.querySelector("[data-m-ai-a]")).toBeNull();
    // The script arrives: the chat UI is not started, the queued open is gone.
    const app = recordingApp();
    tag!.onload!(new Event("load"));
    await new Promise((r) => setTimeout(r, 20));
    expect(app.mounted()).toBe(0);
    expect(app.calls).toEqual([]);
    expect(events).toEqual(["config_failed"]);
    // Asked again later: refused at once, nothing loaded.
    await expect(api().search("orari")).rejects.toThrow("config 403");
    api().open();
    await new Promise((r) => setTimeout(r, 10));
    expect(app.mounted()).toBe(0);
    held.mockRestore();
  });

  it("a failure that may pass (the network, the server, too many requests): the page can still open the chat, which tries again", async () => {
    for (const fail of [500, 503, 429, 0]) {
      api()?.destroy();
      document.body.innerHTML = "";
      if (fail) refusedWith(fail);
      else fetchMock.mockImplementationOnce(async () => Promise.reject(new TypeError("Failed to fetch")));
      const app = recordingApp();
      await load({ "data-widget-id": "wgt_1" });
      await new Promise((r) => setTimeout(r, 10));
      api().open();
      await vi.waitFor(() => expect(app.calls, String(fail)).toEqual(["open"]));
      expect(document.querySelector("[data-m-ai-a]")).not.toBeNull();
    }
  });
});
