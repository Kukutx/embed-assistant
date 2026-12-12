// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppHandle, MAiAApi, MountContext } from "../src/shared.js";
import { LEAVE_MS, LINE_MS, MOTION_MS, PAUSE_MS } from "../src/launcher-look.js";
import { OLD_CASES, snapshot } from "./launcher-cases.js";
import { withoutOldTokens } from "./old-tokens.js";

const g = globalThis as unknown as Record<string, unknown>;
g.__VERSION__ = "test";
g.__APP_FILE__ = "assistant.test.js";
g.__LOOK_FILE__ = "launcher.test.js";

const OLD = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "loader-1.0.46.json"), "utf8")) as Record<string, string>;
const realTimeout = globalThis.setTimeout.bind(globalThis);
/** Lets the config request, the styles' file and the promises after them run (real time, also with fake timers). */
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => realTimeout(r, 0));
};

let config: Record<string, unknown>;
const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => config }) as unknown as Response);
/** The styles' file: requests seen, and how it answers (loads, fails, or waits for `release`). */
let lookRequests: number;
let lookMode: "load" | "fail" | "hold";
let held: HTMLScriptElement | undefined;
/** The chat UI's file never arrives (the chat is still on its way). */
let holdApp: boolean;
const release = () => held!.onload!(new Event("load"));
let images: HTMLImageElement[];

const WIDGET = "wgt_look";
const KEY = `m-ai-a:teaser:${WIDGET}`;
const STILL = "https://cdn.example.org/still.png";
const MOVING = "https://cdn.example.org/moving.webp";

/** The button settings of 1.0.47: a theme with one of them is marked by the server (`launcherLook`, its rule is tested there). */
const NEW = ["launcherStyle", "launcherSize", "teaserMode", "teaserOnHover", "iconUrlAnimated"];

async function load(theme: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, attrs: Record<string, string> = {}) {
  config = {
    theme: { accentColor: "#2563eb", position: "bottom-right", ...theme },
    ...(NEW.some((k) => k in theme) ? { launcherLook: true } : {}),
    defaultLocale: null,
    features: {},
    assistant: { name: "Assistente", greeting: "", placeholder: "", disclaimer: "", suggestions: ["Orari?", "Tari?"] },
    ...extra,
  };
  const s = document.createElement("script");
  s.type = "text/plain";
  s.src = "https://assistant.example.com/widget/loader.js";
  s.setAttribute("data-widget-id", WIDGET);
  for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
  document.head.appendChild(s);
  vi.resetModules();
  await import("../src/loader.js");
  await settle();
}
const api = () => window.MAiA as MAiAApi;
const host = () => document.querySelector<HTMLElement>("[data-m-ai-a]")!;
const launcher = () => host().shadowRoot!.querySelector<HTMLButtonElement>(".ga-launcher")!;
const hint = () => host().shadowRoot!.querySelector<HTMLElement>(".ga-teaser");
/** The line the hint shows (the styles' hint holds its lines, one visible; the loader's, its text). */
const hintText = () => (hint()?.querySelector(".ga-teaser-text .ga-now") ?? hint()?.querySelector(".ga-teaser-text"))?.textContent ?? null;
const lookSheet = () =>
  host()
    .shadowRoot!.adoptedStyleSheets.filter((s) => (s as CSSStyleSheet & { gaName?: string }).gaName === "launcher-look")
    .flatMap((s) => [...s.cssRules].map((r) => withoutOldTokens(r.cssText)))
    .join("");
const pointer = (el: Element, type: string, pointerType = "mouse") => el.dispatchEvent(new PointerEvent(type, { pointerType }));
const escape = (el: EventTarget) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
/** The image the button shows: its address, or "icon" for a built-in icon. */
const buttonImage = () => launcher().querySelector("img")?.src ?? (launcher().querySelector(".ga-look-icon") ? "icon" : null);
/** A fake chat UI that records what the page asks; open() and ask() open it, as the real one does. */
function recordingApp() {
  const asked: string[] = [];
  let opened = 0;
  let ctx: MountContext | undefined;
  const handle = {
    open: () => (opened++, ctx?.emit("open")),
    ask: (q: string) => (asked.push(q), ctx?.emit("open")),
    close() {},
    toggle() {},
    setContext() {},
    identify() {},
    search: async () => [],
    showHelp() {},
    destroy() {},
    isOpen: () => false,
  };
  window.__mAiAMount = (c) => ((ctx = c), handle as unknown as AppHandle);
  return { asked, opened: () => opened, emit: (e: "open" | "close") => ctx!.emit(e) };
}

beforeAll(async () => {
  // The file as the browser runs it: it installs window.__mAiALook.
  await import("../src/launcher-look.js");
});
beforeEach(() => {
  sessionStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  lookRequests = 0;
  lookMode = "load";
  held = undefined;
  holdApp = false;
  images = [];
  const append = document.head.appendChild.bind(document.head);
  vi.spyOn(document.head, "appendChild").mockImplementation(<T extends Node>(n: T): T => {
    if (holdApp && n instanceof HTMLScriptElement && n.src.endsWith("/widget/assistant.test.js")) return n;
    if (!(n instanceof HTMLScriptElement) || !n.src.endsWith("/widget/launcher.test.js")) return append(n);
    lookRequests++;
    if (lookMode == "hold") held = n;
    else queueMicrotask(() => (lookMode == "fail" ? n.onerror!(new Event("error")) : n.onload!(new Event("load"))));
    return n;
  });
  const create = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string, o?: ElementCreationOptions) => {
    const el = create(tag, o);
    if (el instanceof HTMLImageElement) images.push(el);
    return el;
  }) as typeof document.createElement);
});
afterEach(() => {
  try {
    window.MAiA?.destroy?.();
  } catch {
    /* already gone */
  }
  for (const k of ["MAiA", "__mAiAMount", "MAiAConfig"]) delete g[k];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("a widget that sets none of the 1.0.47 button settings", () => {
  it("has the button and hint of 1.0.46, markup and styles byte for byte, and fetches no extra file", async () => {
    for (const [name, c] of Object.entries(OLD_CASES)) {
      config = { theme: c.theme, defaultLocale: c.defaultLocale ?? null, features: {}, ...(c.texts ? { texts: c.texts, mainLocale: c.defaultLocale } : {}) };
      sessionStorage.clear();
      const s = document.createElement("script");
      s.type = "text/plain";
      s.src = "https://assistant.example.com/widget/loader.js";
      s.setAttribute("data-widget-id", "wgt_case");
      for (const [k, v] of Object.entries(c.attrs ?? {})) s.setAttribute(k, v);
      document.head.appendChild(s);
      vi.resetModules();
      await import("../src/loader.js");
      await vi.waitFor(() => expect(launcher().hidden).toBe(false));
      if (c.theme.teaser) await vi.waitFor(() => expect(hint()).not.toBeNull());
      expect(snapshot("wgt_case"), name).toBe(OLD[name]);
      window.MAiA!.destroy();
      document.head.innerHTML = "";
      document.body.innerHTML = "";
    }
    expect(lookRequests).toBe(0);
  });

  it("the loader reads only the server's mark: settings at the values that change nothing fetch no extra file", async () => {
    // As the server serves them: no mark (it leaves such values out; an older server has none of these settings).
    await load({ teaserMode: "once", launcherSize: 56, launcherStyle: "icon", teaserOnHover: false, iconUrlAnimated: null }, { launcherLook: undefined });
    expect(lookRequests).toBe(0);
    expect(launcher().className).toBe("ga-launcher");
    expect(launcher().hidden).toBe(false);
    api().destroy();
    // The mark alone fetches it.
    await load({}, { launcherLook: true });
    expect(lookRequests).toBe(1);
  });
});

describe("button styles (launcherStyle, launcherSize)", () => {
  it("each style marks the button and brings its rules; the size sets the token; the button waits for the file", async () => {
    for (const [style, cls] of [
      ["icon", "ga-l-icon"],
      ["pill", "ga-l-pill"],
      ["avatar", "ga-l-avatar"],
      ["avatar-capsule", "ga-l-capsule"],
    ] as const) {
      api()?.destroy();
      lookMode = "hold";
      await load({ launcherStyle: style, launcherSize: 64, iconUrl: STILL, launcherLabel: "Chiedi a noi" });
      expect(lookRequests, style).toBe(1);
      // Hidden until the file is there: it does not change its look on screen.
      expect(launcher().hidden, style).toBe(true);
      release();
      await settle();
      expect(launcher().hidden, style).toBe(false);
      expect(launcher().classList.contains(cls), style).toBe(true);
      expect(lookSheet(), style).toMatch(/--ga-launcher-size: ?64px/);
      expect(lookSheet(), style).toContain(`.${cls}`);
      expect(buttonImage(), style).toBe(STILL);
      // The name stays the label (WCAG label in name).
      expect(launcher().getAttribute("aria-label"), style).toBe("Chiedi a noi");
      lookRequests = 0;
    }
  });

  it("without launcherStyle: a pill with a label, round without, as before; 56 px sets no size", async () => {
    await load({ launcherSize: 56, launcherLabel: "Aiuto" });
    expect(launcher().classList.contains("ga-l-pill")).toBe(true);
    expect(lookSheet()).not.toMatch(/--ga-launcher-size:/);
    api().destroy();
    await load({ launcherSize: 72 });
    expect(launcher().classList.contains("ga-l-icon")).toBe(true);
    expect(lookSheet()).toMatch(/--ga-launcher-size: ?72px/);
  });

  it("a pill without a label shows the built-in name, a capsule too", async () => {
    await load({ launcherStyle: "pill" });
    expect(launcher().getAttribute("data-ga-name")).toBe("Virtual assistant");
    expect(lookSheet()).toMatch(/\.ga-l-pill:not\(\.ga-pill\)\[aria-expanded="?false"?\]::after[^{]*\{[^}]*content: ?attr\(data-ga-name\)/);
  });

  it("the file does not load: the button and the hint as without the styles", async () => {
    lookMode = "fail";
    await load({ launcherStyle: "pill", teaserMode: "rotate", teaser: "Ciao!", teaserDelay: 0 });
    await settle();
    expect(launcher().hidden).toBe(false);
    expect(launcher().className).toBe("ga-launcher");
    await vi.waitFor(() => expect(hintText()).toBe("Ciao!"));
    expect(hint()!.getAttribute("role")).toBe("status");
  });

  it("a paused widget with the chat hidden keeps its button hidden", async () => {
    await load({ launcherStyle: "pill" }, { paused: { mode: "hide" } });
    expect(lookRequests).toBe(1);
    expect(launcher().hidden).toBe(true);
  });
});

describe("rotating hint (teaserMode rotate)", () => {
  const rotating = { teaserMode: "rotate", teaser: "Ciao!", teaserDelay: 2 };
  /** What the hint shows at each time (ms after load). */
  async function timeline(times: number[]) {
    const seen: (string | null)[] = [];
    let now = 0;
    for (const t of times) {
      await vi.advanceTimersByTimeAsync(t - now);
      now = t;
      seen.push(hintText());
    }
    return seen;
  }

  it("greeting, then each question 4 s, an 8 s pause, three rounds, then nothing; never a status message", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await load(rotating);
    expect(LINE_MS).toBe(4000);
    expect(PAUSE_MS).toBe(8000);
    // Round 1 from 2 s (the delay), each line 4 s; hidden 8 s; round 2 at 22 s, round 3 at 42 s.
    const r1 = [1999, 2000, 5999, 6000, 10000, 13999, 14000];
    expect(await timeline(r1)).toEqual([null, "Ciao!", "Ciao!", "Orari?", "Tari?", "Tari?", null]);
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(7999);
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.hasAttribute("role")).toBe(false);
    expect(hint()!.querySelector(".ga-teaser-close")!.getAttribute("aria-label")).toBe("Dismiss");
    await vi.advanceTimersByTimeAsync(12000); // 34 s: round 2 over
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(8000); // 42 s: round 3
    expect(hintText()).toBe("Ciao!");
    await vi.advanceTimersByTimeAsync(12000); // 54 s: over
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(8000); // 62 s: no fourth round
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(4000);
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(hint()).toBeNull();
  });

  it("rotates on the first page of the tab only: later pages keep the button still, the greeting still shows on hover", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    await load({ ...rotating, teaserOnHover: true, launcherStyle: "avatar", iconUrl: STILL, iconUrlAnimated: MOVING });
    expect(sessionStorage.getItem(KEY)).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(hintText()).toBe("Ciao!");
    // Marked as it shows, not only when closed or followed; this page goes on with its rounds.
    expect(sessionStorage.getItem(KEY)).toBe("1");
    expect(await timeline([4000, 8000])).toEqual(["Orari?", "Tari?"]);
    api().destroy();
    images = [];
    // The next page of the tab (a reload too): nothing rotates, the moving image is not even fetched.
    await load({ ...rotating, teaserOnHover: true, launcherStyle: "avatar", iconUrl: STILL, iconUrlAnimated: MOVING });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hint()).toBeNull();
    expect(images.some((i) => i.src == MOVING)).toBe(false);
    pointer(launcher(), "pointerenter");
    expect(hintText()).toBe("Ciao!");
    expect(buttonImage()).toBe(STILL);
    api().destroy();
    // A new tab (its own session storage): it rotates again.
    sessionStorage.clear();
    await load(rotating);
    await vi.advanceTimersByTimeAsync(2000);
    expect(hintText()).toBe("Ciao!");
  });

  it("its × ends it for the rest of the tab, on the next page too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await load(rotating);
    await vi.advanceTimersByTimeAsync(6000);
    expect(hintText()).toBe("Orari?");
    hint()!.querySelector<HTMLButtonElement>(".ga-teaser-close")!.click();
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(hint()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBe("1");
    api().destroy();
    await load(rotating);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hint()).toBeNull();
  });

  it("opening the chat ends it for the rest of the tab", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const app = recordingApp();
    await load(rotating);
    await vi.advanceTimersByTimeAsync(2000);
    expect(hintText()).toBe("Ciao!");
    api().open();
    await settle();
    expect(app.opened()).toBe(1);
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(hint()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBe("1");
    api().destroy();
    await load(rotating);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hint()).toBeNull();
  });

  it("a click on a question asks it; a click on the greeting opens the chat", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let app = recordingApp();
    await load(rotating);
    await vi.advanceTimersByTimeAsync(6000);
    hint()!.querySelector<HTMLButtonElement>(".ga-teaser-text")!.click();
    await settle();
    expect(app.asked).toEqual(["Orari?"]);
    expect(app.opened()).toBe(0);
    expect(hint()).toBeNull();
    api().destroy();
    sessionStorage.clear();
    app = recordingApp();
    await load(rotating);
    await vi.advanceTimersByTimeAsync(2000);
    hint()!.querySelector<HTMLButtonElement>(".ga-teaser-text")!.click();
    await settle();
    expect(app.asked).toEqual([]);
    expect(app.opened()).toBe(1);
  });

  it("Esc in the widget ends it, as its ×", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await load(rotating);
    await vi.advanceTimersByTimeAsync(2000);
    escape(launcher());
    expect(hint()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBe("1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hint()).toBeNull();
  });

  it("only the questions quotes answer, in quotes mode; no question: the loader's hint, once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await load(rotating, { answerMode: "quotes", assistant: { name: "A", greeting: "", placeholder: "", disclaimer: "", suggestions: ["Orari?", "Tari?"], suggestionsQuotesReady: [false, true] } });
    expect(await timeline([2000, 6000, 10000])).toEqual(["Ciao!", "Tari?", null]);
    api().destroy();
    sessionStorage.clear();
    await load(rotating, { answerMode: "quotes", assistant: { name: "A", greeting: "", placeholder: "", disclaimer: "", suggestions: ["Orari?"], suggestionsQuotesReady: [false] } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.getAttribute("role")).toBe("status");
  });

  it("its line stays while the pointer is on it or the focus in it, also at a round's end; then it gets its full time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    await load(rotating);
    await vi.advanceTimersByTimeAsync(6000);
    expect(hintText()).toBe("Orari?");
    pointer(hint()!, "pointerenter");
    await vi.advanceTimersByTimeAsync(LINE_MS * 5);
    expect(hintText()).toBe("Orari?");
    pointer(hint()!, "pointerleave");
    await vi.advanceTimersByTimeAsync(LINE_MS - 1);
    expect(hintText()).toBe("Orari?");
    await vi.advanceTimersByTimeAsync(1);
    expect(hintText()).toBe("Tari?");
    // The focus on the last question when the round ends: it neither goes nor changes.
    hint()!.querySelector<HTMLButtonElement>(".ga-teaser-text")!.focus();
    await vi.advanceTimersByTimeAsync(LINE_MS + PAUSE_MS + LINE_MS);
    expect(hintText()).toBe("Tari?");
    outside.focus();
    await vi.advanceTimersByTimeAsync(LINE_MS - 1);
    expect(hintText()).toBe("Tari?");
    await vi.advanceTimersByTimeAsync(1);
    expect(hint()).toBeNull();
    // Then the rounds go on as before: the pause, round 2.
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(hintText()).toBe("Ciao!");
  });

  it("a press on a question hides it at once, while the chat is still on its way", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const app = recordingApp();
    await load(rotating);
    await vi.advanceTimersByTimeAsync(6000);
    hint()!.querySelector<HTMLButtonElement>(".ga-teaser-text")!.click();
    expect(app.asked).toEqual([]);
    expect(hint()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBe("1");
    await settle();
    expect(app.asked).toEqual(["Orari?"]);
  });

  it("a paused widget shows no hint: rotating, on hover, or the loader's", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    const paused = { paused: { at: "2026-12-11T10:00:00Z", by: null, mode: "notice" } };
    await load(rotating, paused);
    expect(launcher().hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hint()).toBeNull();
    api().destroy();
    await load({ teaserOnHover: true, teaser: "Ciao!", teaserDelay: 120 }, paused);
    pointer(launcher(), "pointerenter");
    expect(hint()).toBeNull();
    api().destroy();
    lookRequests = 0;
    await load({ teaser: "Ciao!", teaserDelay: 1 }, paused);
    expect(lookRequests).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(hint()).toBeNull();
    expect(launcher().hidden).toBe(false);
  });

  it("for signed-in people only: the greeting alone, as today's hint", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await load(rotating, { access: "signed-in" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.getAttribute("role")).toBe("status");
    await vi.advanceTimersByTimeAsync(LINE_MS * 3 + PAUSE_MS);
    expect(hintText()).toBe("Ciao!");
  });

  it("with one line nothing rotates: a question alone shows as the single hint does, once a tab", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const app = recordingApp();
    const one = { assistant: { name: "A", greeting: "", placeholder: "", disclaimer: "", suggestions: ["Orari?"] } };
    await load({ teaserMode: "rotate", teaserDelay: 2 }, one);
    await vi.advanceTimersByTimeAsync(1999);
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(hintText()).toBe("Orari?");
    expect(hint()!.getAttribute("role")).toBe("status");
    expect(sessionStorage.getItem(KEY)).toBe("1");
    await vi.advanceTimersByTimeAsync(LINE_MS * 3 + PAUSE_MS);
    expect(hintText()).toBe("Orari?");
    hint()!.querySelector<HTMLButtonElement>(".ga-teaser-text")!.click();
    await settle();
    expect(app.asked).toEqual(["Orari?"]);
    api().destroy();
    await load({ teaserMode: "rotate", teaserDelay: 2 }, one);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hint()).toBeNull();
  });

  it("under reduced motion: the greeting only, still, as today's hint", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduced-motion"), media: q, addEventListener() {}, removeEventListener() {} }));
    await load({ ...rotating, launcherStyle: "avatar", iconUrl: STILL, iconUrlAnimated: MOVING });
    await vi.advanceTimersByTimeAsync(2000);
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.getAttribute("role")).toBe("status");
    await vi.advanceTimersByTimeAsync(LINE_MS * 3);
    expect(hintText()).toBe("Ciao!");
    // The moving image is never fetched.
    expect(images.some((i) => i.src == MOVING)).toBe(false);
    expect(buttonImage()).toBe(STILL);
  });
});

describe("the moving image (iconUrlAnimated)", () => {
  const avatar = { launcherStyle: "avatar", iconUrl: STILL, iconUrlAnimated: MOVING };
  const loaded = () => {
    const img = images.find((i) => i.src == MOVING)!;
    img.onload!(new Event("load"));
  };

  it("moves at most 5 s after load without a hint, then the still image; again on hover", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    await load(avatar);
    expect(buttonImage()).toBe(STILL);
    loaded();
    expect(buttonImage()).toBe(MOVING);
    expect(MOTION_MS).toBe(5000);
    await vi.advanceTimersByTimeAsync(MOTION_MS - 1);
    expect(buttonImage()).toBe(MOVING);
    await vi.advanceTimersByTimeAsync(51);
    expect(buttonImage()).toBe(STILL);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(buttonImage()).toBe(STILL);
    // Each time it comes in, it plays from its start (a new src: an animation played once would stay on its last frame).
    const img = images.find((i) => i.src == MOVING)!;
    const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!;
    const sets: string[] = [];
    Object.defineProperty(img, "src", { get: () => src.get!.call(img), set: (v: string) => (sets.push(v), src.set!.call(img, v)), configurable: true });
    pointer(launcher(), "pointerenter");
    expect(buttonImage()).toBe(MOVING);
    expect(sets).toEqual(["", MOVING]);
    pointer(launcher(), "pointerleave");
    expect(buttonImage()).toBe(STILL);
    // A touch is no hover.
    pointer(launcher(), "pointerenter", "touch");
    expect(buttonImage()).toBe(STILL);
  });

  it("moves beside a rotating hint, stops when it ends, and stays still once the chat was opened", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    await load({ ...avatar, teaserMode: "rotate", teaser: "Ciao!", teaserDelay: 0 });
    loaded();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hintText()).toBe("Tari?");
    expect(buttonImage()).toBe(MOVING);
    await vi.advanceTimersByTimeAsync(2000); // 12 s: the pause
    expect(hint()).toBeNull();
    expect(buttonImage()).toBe(STILL);
    await vi.advanceTimersByTimeAsync(8000); // round 2
    expect(buttonImage()).toBe(MOVING);
    api().open();
    await settle();
    expect(buttonImage()).toBe(STILL);
    pointer(launcher(), "pointerenter");
    expect(buttonImage()).toBe(STILL);
  });

  it("a question alone, shown as the single hint, leaves it still after 5 s, as the loader's hint does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    const one = { assistant: { name: "A", greeting: "", placeholder: "", disclaimer: "", suggestions: ["Orari?"] } };
    await load({ ...avatar, teaserMode: "rotate", teaserDelay: 2 }, one);
    loaded();
    await vi.advanceTimersByTimeAsync(2000);
    expect(hintText()).toBe("Orari?");
    expect(buttonImage()).toBe(MOVING);
    await vi.advanceTimersByTimeAsync(MOTION_MS);
    expect(hintText()).toBe("Orari?");
    expect(buttonImage()).toBe(STILL);
  });

  it("a moving image that does not load leaves the still one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    await load(avatar);
    images.find((i) => i.src == MOVING)!.onerror!(new Event("error"));
    pointer(launcher(), "pointerenter");
    expect(buttonImage()).toBe(STILL);
  });

  it("not over http, not without a still image, nor in a tab where the hint was closed", async () => {
    await load({ ...avatar, iconUrlAnimated: "http://cdn.example.org/moving.webp" });
    expect(images.some((i) => i.src.includes("moving"))).toBe(false);
    api().destroy();
    await load({ ...avatar, iconUrl: null });
    expect(buttonImage()).toBe("icon");
    expect(images.some((i) => i.src == MOVING)).toBe(false);
    api().destroy();
    sessionStorage.setItem(KEY, "1");
    await load(avatar);
    expect(images.some((i) => i.src == MOVING)).toBe(false);
  });
});

describe("the greeting on hover and keyboard focus (teaserOnHover)", () => {
  const hovering = { teaserOnHover: true, teaser: "Ciao!", teaserDelay: 120 };

  it("shows at once on hover, stays while the pointer is on it or on the hint, goes 1 s after it leaves", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    await load(hovering);
    expect(hint()).toBeNull();
    pointer(launcher(), "pointerenter");
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.hasAttribute("role")).toBe(false);
    pointer(launcher(), "pointerleave");
    expect(LEAVE_MS).toBe(1000);
    await vi.advanceTimersByTimeAsync(999);
    expect(hint()).not.toBeNull();
    // Onto the hint: it stays (WCAG 1.4.13 hoverable).
    pointer(hint()!, "pointerenter");
    await vi.advanceTimersByTimeAsync(5000);
    expect(hintText()).toBe("Ciao!");
    pointer(hint()!, "pointerleave");
    await vi.advanceTimersByTimeAsync(1000);
    expect(hint()).toBeNull();
    // Not remembered: it shows again on the next hover.
    pointer(launcher(), "pointerenter");
    expect(hintText()).toBe("Ciao!");
  });

  it("a touch leaves no hint behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    await load(hovering);
    pointer(launcher(), "pointerenter", "touch");
    pointer(launcher(), "pointerleave", "touch");
    expect(hint()).toBeNull();
  });

  it("shows on keyboard focus, goes 1 s after the focus leaves, and at once with Esc", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    await load(hovering);
    // happy-dom matches :focus-visible on the document's active element only (the host here); the browser test checks it.
    const l = launcher();
    const matches = l.matches.bind(l);
    l.matches = (s: string) => s == ":focus-visible" || matches(s);
    launcher().focus();
    expect(hintText()).toBe("Ciao!");
    outside.focus();
    await vi.advanceTimersByTimeAsync(1000);
    expect(hint()).toBeNull();
    // Esc anywhere on the page closes a hover hint at once (dismissible), and it comes back on the next hover.
    pointer(launcher(), "pointerenter");
    expect(hintText()).toBe("Ciao!");
    escape(document.body);
    expect(hint()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    pointer(launcher(), "pointerleave");
    pointer(launcher(), "pointerenter");
    expect(hintText()).toBe("Ciao!");
  });

  it("not when the chat, closed from the keyboard, gives the focus back to the button", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const app = recordingApp();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    await load(hovering);
    const l = launcher();
    const matches = l.matches.bind(l);
    l.matches = (s: string) => s == ":focus-visible" || matches(s);
    api().open();
    await settle();
    // As app.ts close(): its event, then the focus back to the button.
    app.emit("close");
    launcher().focus();
    expect(hint()).toBeNull();
    // The visitor's own Tab onto the button later: the greeting.
    outside.focus();
    await settle();
    launcher().focus();
    expect(hintText()).toBe("Ciao!");
  });

  it("with the hint once: it shows after its delay as today's (a status message), once per tab", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await load({ ...hovering, teaserDelay: 3 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.getAttribute("role")).toBe("status");
    expect(sessionStorage.getItem(KEY)).toBe("1");
  });
});

describe("after the review of 1.0.47", () => {
  const rotating = { teaserMode: "rotate", teaser: "Ciao!", teaserDelay: 2 };
  const capsule = { launcherStyle: "avatar-capsule", launcherLabel: "Chiedi a noi", iconUrl: STILL };
  /** As in a browser that shows the focus ring: happy-dom matches :focus-visible on the document's active element only. */
  const keyboardFocus = () => {
    const l = launcher();
    const matches = l.matches.bind(l);
    l.matches = (s: string) => s == ":focus-visible" || matches(s);
    l.focus();
  };

  it("a greeting shown on hover stays while the pointer rests on the button; the rotation waits for it, then goes on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    await load({ ...rotating, teaserOnHover: true });
    // Round 1 from 2 s to 14 s, then the pause; round 2 would show from 22 s to 34 s.
    await vi.advanceTimersByTimeAsync(14_000);
    expect(hint()).toBeNull();
    pointer(launcher(), "pointerenter");
    const greeting = hint();
    expect(hintText()).toBe("Ciao!");
    await vi.advanceTimersByTimeAsync(30_000);
    // The same hover hint, neither replaced by a line nor removed at a round's end.
    expect(hint()).toBe(greeting);
    expect(hintText()).toBe("Ciao!");
    pointer(launcher(), "pointerleave");
    await vi.advanceTimersByTimeAsync(LEAVE_MS);
    expect(hint()).toBeNull();
    // A line's time after the pointer left, the rotation goes on with its round.
    await vi.advanceTimersByTimeAsync(LINE_MS - LEAVE_MS - 1);
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.querySelectorAll(".ga-line")).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(hintText()).toBe("Orari?");
  });

  it("its × closes the greeting however it is pressed, with nothing of where the pointer is; hovering again shows it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    await load({ ...capsule, teaser: "Ciao!", teaserDelay: 1, teaserOnHover: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(hintText()).toBe("Ciao!");
    // A press from the keyboard or a screen reader: a click at no point.
    hint()!.querySelector<HTMLButtonElement>(".ga-teaser-close")!.click();
    expect(hint()).toBeNull();
    for (const at of [100, 600, 1500, 3000]) {
      await vi.advanceTimersByTimeAsync(at);
      expect(hint(), `${at} ms`).toBeNull();
    }
    expect(sessionStorage.getItem(KEY)).toBe("1");
    pointer(launcher(), "pointerenter");
    expect(hintText()).toBe("Ciao!");
  });

  it("a greeting shown on keyboard focus stays while the focus is on the button, also over a rotating line's time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    await load({ ...rotating, teaserOnHover: true });
    await vi.advanceTimersByTimeAsync(1000);
    keyboardFocus();
    const greeting = hint();
    expect(hintText()).toBe("Ciao!");
    // The rotation would start at 2 s.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hint()).toBe(greeting);
    // The pointer passing over the button and away does not take it while the focus stays.
    pointer(launcher(), "pointerenter");
    pointer(launcher(), "pointerleave");
    await vi.advanceTimersByTimeAsync(5000);
    expect(hint()).toBe(greeting);
    outside.focus();
    await vi.advanceTimersByTimeAsync(LEAVE_MS);
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(LINE_MS - LEAVE_MS);
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.querySelectorAll(".ga-line")).toHaveLength(3);
  });

  it("beside the picture with text, the hint shows above the button as with every style: its bubble stays", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const app = recordingApp();
    await load({ ...capsule, teaser: "Ciao!", teaserDelay: 1 });
    // No rule of its own for the hint, nothing hides the bubble.
    expect(lookSheet()).not.toMatch(/\.ga-teaser[\s,{]|~ ?\.ga-teaser|ga-hint-on/);
    expect(lookSheet()).not.toMatch(/\.ga-l-capsule[^{}]*ga-launcher-label[^{}]*\{[^}]*(visibility: ?hidden|display: ?none)/);
    await vi.advanceTimersByTimeAsync(999);
    expect(hint()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    // The loader's hint, once: one line, a status message.
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.querySelector(".ga-lines")).toBeNull();
    expect(hint()!.getAttribute("role")).toBe("status");
    expect(sessionStorage.getItem(KEY)).toBe("1");
    hint()!.querySelector<HTMLButtonElement>(".ga-teaser-text")!.click();
    await settle();
    expect(app.opened()).toBe(1);
    expect(hint()).toBeNull();
  });

  it("the button text and each line of a hint run in the direction of their own text; the open chat's button is round", async () => {
    await load({ ...rotating, launcherStyle: "pill", launcherLabel: "Chiedi a noi" });
    const sheet = lookSheet();
    for (const sel of [".ga-launcher-label", ".ga-l-pill::after", ".ga-l-capsule::after", ".ga-teaser-text", ".ga-line"])
      expect(sheet, sel).toMatch(new RegExp(`${sel.replace(/[.:]/g, (c) => `\\${c}`)}[^{}]*\\{[^}]*unicode-bidi: ?plaintext`));
    // The pill's rule only while the chat is closed: open, the button is the chat's round close button, as before.
    expect(sheet).toMatch(/\.ga-l-pill\.ga-launcher:not\(\[aria-expanded=["']?true["']?\]\) \{[^}]*width: ?auto/);
  });

  it("a styles file that has not come after 3 s: the button and the hint as without it; coming later, it is ignored", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    lookMode = "hold";
    await load({ launcherStyle: "avatar", iconUrl: STILL, launcherLabel: "Chiedi a noi", teaser: "Ciao!", teaserDelay: 1 });
    expect(launcher().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(2999);
    expect(launcher().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(launcher().hidden).toBe(false);
    expect(launcher().className).toBe("ga-launcher ga-pill");
    await vi.advanceTimersByTimeAsync(1000);
    expect(hintText()).toBe("Ciao!");
    expect(hint()!.getAttribute("role")).toBe("status");
    // The file now: nothing changes on this page.
    release();
    await settle();
    expect(launcher().className).toBe("ga-launcher ga-pill");
    expect(lookSheet()).toBe("");
  });

  it("a page that opens the chat at load shows no hint while the chat comes, with the styles' file or without it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    holdApp = true;
    for (const [mode, theme] of [
      ["load", { ...rotating, teaserDelay: 0, teaserOnHover: true }],
      ["load", { ...capsule, teaser: "Ciao!", teaserDelay: 0 }],
      ["fail", { ...rotating, teaserDelay: 0 }],
      ["load", { teaser: "Ciao!", teaserDelay: 0 }],
    ] as const) {
      lookMode = mode;
      await load(theme, {}, { "data-open": "true" });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(launcher().getAttribute("aria-expanded"), mode).toBe("false");
      expect(hint(), `${mode} ${JSON.stringify(theme)}`).toBeNull();
      pointer(launcher(), "pointerenter");
      expect(hint(), mode).toBeNull();
      api().destroy();
      sessionStorage.clear();
    }
  });

  it('data-teaser="" is that page\'s opt-out: no hint there at all, the rotation and the hover included', async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    const start = Date.now();
    // As MAiAConfig.teaser (happy-dom reads no empty data-* attribute; the page's attribute is the same option).
    g.MAiAConfig = { teaser: "" };
    await load({ ...rotating, teaserOnHover: true });
    for (const at of [2000, 6000, 10_000, 30_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(at - Date.now() + start);
      expect(hint(), `${at} ms`).toBeNull();
    }
    pointer(launcher(), "pointerenter");
    expect(hint()).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    api().destroy();
    // The same with the picture with text, whose hint is its own.
    g.MAiAConfig = { teaser: " " };
    await load({ ...capsule, teaser: "Ciao!", teaserDelay: 0 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hint()).toBeNull();
  });

  it("a rotating hint holds all its lines from the first, one shown: its box is the longest line's, only the text changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await load(rotating);
    await vi.advanceTimersByTimeAsync(2000);
    const box = hint()!;
    expect([...box.querySelectorAll(".ga-line")].map((l) => l.textContent)).toEqual(["Ciao!", "Orari?", "Tari?"]);
    expect(box.querySelectorAll(".ga-now")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(hint()).toBe(box);
    expect(hintText()).toBe("Orari?");
    expect(box.querySelectorAll(".ga-now")).toHaveLength(1);
    // The lines share one cell; those not shown keep their room, unseen.
    expect(lookSheet()).toMatch(/\.ga-line \{\s*grid-area: ?1 ?\/ ?1;\s*visibility: ?hidden/);
  });

  it("a question in the hint says what a press does, in the visitor's language; the greeting does not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await load(rotating, {}, { "data-locale": "it" });
    await vi.advanceTimersByTimeAsync(2000);
    const text = () => hint()!.querySelector(".ga-teaser-text")!;
    expect(text().hasAttribute("aria-describedby")).toBe(false);
    await vi.advanceTimersByTimeAsync(LINE_MS);
    expect(hintText()).toBe("Orari?");
    expect(text().getAttribute("aria-describedby")).toBe("ga-ask");
    const said = host().shadowRoot!.getElementById("ga-ask")!;
    expect(said.textContent).toBe("Invia la domanda all'assistente virtuale");
    expect(said.hidden).toBe(true);
    // The visible text stays the question.
    expect(text().querySelector(".ga-now")!.textContent).toBe("Orari?");
  });

  it("a page's own button text makes it round or a pill as before, whatever the other languages hold", async () => {
    // Round saved, without a text in the visitor's language (another language has one): the page's text makes a pill.
    await load({ launcherStyle: "icon", launcherSize: 64 }, { texts: { de: { launcherLabel: "Fragen" } } }, { "data-launcher-label": "Chiedi a noi" });
    expect(launcher().classList.contains("ga-l-pill")).toBe(true);
    expect(launcher().classList.contains("ga-pill")).toBe(true);
    api().destroy();
    // A pill saved with a text, another language empty: the page that empties the text gets the round button.
    g.MAiAConfig = { launcherLabel: "" };
    await load({ launcherStyle: "pill", launcherLabel: "Chiedi a noi", launcherSize: 64 }, { texts: { de: { launcherLabel: "" } } });
    expect(launcher().classList.contains("ga-l-icon")).toBe(true);
    expect(launcher().classList.contains("ga-pill")).toBe(false);
    api().destroy();
    g.MAiAConfig = undefined;
    // Without the page's text the saved choice holds: round with a saved text names the button only.
    await load({ launcherStyle: "icon", launcherLabel: "Chiedi a noi", launcherSize: 64 });
    expect(launcher().classList.contains("ga-l-icon")).toBe(true);
  });

  it("a picture fitted in the circle keeps its corners: it is not rounded, the button draws the white circle and the ring", async () => {
    for (const style of ["avatar", "avatar-capsule"]) {
      lookMode = "hold";
      await load({ launcherStyle: style, iconUrl: STILL, launcherLabel: "Chiedi a noi" });
      const img = launcher().querySelector("img")!;
      Object.defineProperties(img, { naturalWidth: { value: 80 }, naturalHeight: { value: 96 }, complete: { value: true } });
      release();
      await settle();
      expect(img.classList.contains("ga-fit"), style).toBe(true);
      expect(launcher().classList.contains("ga-l-fit"), style).toBe(true);
      const sheet = lookSheet();
      expect(sheet, style).toMatch(/\.ga-look-img\.ga-fit \{[^}]*border-radius: ?0(px)?[;\s}]/);
      // Its square takes no pointer: the click and hover area stays the circle.
      expect(sheet, style).toMatch(/\.ga-look-img\.ga-fit \{[^}]*pointer-events: ?none/);
      expect(sheet, style).toMatch(/\.ga-l-avatar\.ga-l-fit:not\(\[aria-expanded=["']?true["']?\]\) \{[^}]*background: ?(#fff|rgb\(255, 255, 255\))/);
      expect(sheet, style).toMatch(/\.ga-l-capsule\.ga-l-fit:not\(\[aria-expanded=["']?true["']?\]\)::before \{[^}]*border-radius: ?50%/);
      api().destroy();
    }
  });

  it("the white circle and the ring follow the picture on the button, still or moving, either one not square", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    recordingApp();
    const sized = (img: HTMLImageElement, [w, h]: readonly number[]) =>
      Object.defineProperties(img, { naturalWidth: { value: w }, naturalHeight: { value: h }, complete: { value: true } });
    const framed = () => launcher().classList.contains("ga-l-fit");
    const TALL = [80, 96] as const;
    const SQUARE = [96, 96] as const;
    for (const style of ["avatar", "avatar-capsule"])
      for (const [still, moving] of [
        [TALL, SQUARE],
        [SQUARE, TALL],
      ]) {
        const what = `${style}, still ${still}, moving ${moving}`;
        lookMode = "hold";
        images = [];
        await load({ launcherStyle: style, launcherLabel: "Chiedi a noi", iconUrl: STILL, iconUrlAnimated: MOVING });
        sized(launcher().querySelector("img")!, still);
        release();
        await settle();
        expect(framed(), what).toBe(still == TALL);
        const img = images.find((i) => i.src == MOVING)!;
        sized(img, moving);
        img.onload!(new Event("load"));
        await settle();
        expect(buttonImage(), what).toBe(MOVING);
        expect(framed(), `${what}: moving`).toBe(moving == TALL);
        await vi.advanceTimersByTimeAsync(MOTION_MS + 50);
        expect(buttonImage(), what).toBe(STILL);
        expect(framed(), `${what}: after the motion`).toBe(still == TALL);
        pointer(launcher(), "pointerenter");
        expect(buttonImage(), what).toBe(MOVING);
        expect(framed(), `${what}: on hover`).toBe(moving == TALL);
        pointer(launcher(), "pointerleave");
        expect(buttonImage(), what).toBe(STILL);
        expect(framed(), `${what}: after the hover`).toBe(still == TALL);
        api().destroy();
      }
  });

  it("a hint's × gives the focus to the button only when pressed without a pointer with the focus in the hint", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const own = host;
    const pageButton = document.body.appendChild(document.createElement("button"));
    try {
      for (const [how, from, detail, gives] of [
        ["Enter on the × (no pointer, the focus on it)", "x", 0, true],
        ["a mouse click (the press focuses the ×)", "x", 1, false],
        ["a tap (the press focuses the ×)", "x", 1, false],
        ["a virtual click with the focus on the page's own button", "page", 0, false],
      ] as const) {
        sessionStorage.clear();
        await load({ ...rotating, teaserDelay: 0, teaserOnHover: true });
        await vi.advanceTimersByTimeAsync(10);
        expect(hintText(), how).toBe("Ciao!");
        const close = hint()!.querySelector<HTMLButtonElement>(".ga-teaser-close")!;
        (from == "x" ? close : pageButton).focus();
        close.dispatchEvent(new MouseEvent("click", { detail, bubbles: true, composed: true }));
        expect(hint(), how).toBeNull();
        expect(own().shadowRoot!.activeElement === launcher(), how).toBe(gives);
        if (from == "page") expect(document.activeElement, how).toBe(pageButton);
        await vi.advanceTimersByTimeAsync(LEAVE_MS * 2);
        expect(hint(), `${how}: no greeting`).toBeNull();
        api().destroy();
      }
    } finally {
      pageButton.remove();
    }
  });

  it("Esc closes the loader's single hint of a widget with the new settings, the focus in it going to the button", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const pageButton = document.body.appendChild(document.createElement("button"));
    try {
      for (const [how, theme, from, closes, gives] of [
        ["the focus on the hint's text", { launcherStyle: "avatar-capsule", launcherSize: 64 }, "text", true, true],
        ["the focus on the button", { launcherStyle: "avatar-capsule", launcherSize: 64 }, "button", true, false],
        ["the focus on the page", { launcherStyle: "avatar-capsule", launcherSize: 64 }, "page", false, false],
        // 1.0.46 settings only: as 1.0.46, Esc does nothing to the hint.
        ["1.0.46 settings only, the focus on the hint's text", {}, "text", false, false],
      ] as const) {
        sessionStorage.clear();
        await load({ ...theme, launcherLabel: "Chiedi a noi", teaser: "Ciao!", teaserDelay: 0 });
        await vi.advanceTimersByTimeAsync(10);
        expect(hintText(), how).toBe("Ciao!");
        const at = from == "text" ? hint()!.querySelector<HTMLElement>(".ga-teaser-text")! : from == "button" ? launcher() : pageButton;
        at.focus();
        escape(at);
        expect(hint() === null, how).toBe(closes);
        expect(host().shadowRoot!.activeElement === launcher(), how).toBe(gives || from == "button");
        if (closes) expect(sessionStorage.getItem(KEY), `${how}: for the rest of the tab`).toBe("1");
        api().destroy();
      }
    } finally {
      pageButton.remove();
    }
  });

  it("a picture that is not square shows whole inside the circle; a square one fills it", async () => {
    for (const [w, h, fitted] of [
      [80, 96, "0.768"],
      [96, 96, null],
      [300, 100, "0.949"],
    ] as const) {
      lookMode = "hold";
      await load({ launcherStyle: "avatar", iconUrl: STILL });
      const img = launcher().querySelector("img")!;
      // happy-dom loads no image: its size as the browser reads it once loaded.
      Object.defineProperties(img, { naturalWidth: { value: w }, naturalHeight: { value: h }, complete: { value: true } });
      release();
      await settle();
      expect(img.classList.contains("ga-fit"), `${w}x${h}`).toBe(!!fitted);
      expect(img.style.getPropertyValue("--ga-fit") || null, `${w}x${h}`).toBe(fitted);
      api().destroy();
    }
  });
});
