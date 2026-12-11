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
const release = () => held!.onload!(new Event("load"));
let images: HTMLImageElement[];

const WIDGET = "wgt_look";
const KEY = `m-ai-a:teaser:${WIDGET}`;
const STILL = "https://cdn.example.org/still.png";
const MOVING = "https://cdn.example.org/moving.webp";

async function load(theme: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, attrs: Record<string, string> = {}) {
  config = {
    theme: { accentColor: "#2563eb", position: "bottom-right", ...theme },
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
const hintText = () => hint()?.querySelector(".ga-teaser-text")?.textContent ?? null;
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
  images = [];
  const append = document.head.appendChild.bind(document.head);
  vi.spyOn(document.head, "appendChild").mockImplementation(<T extends Node>(n: T): T => {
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
  for (const k of ["MAiA", "__mAiAMount"]) delete g[k];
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

  it("teaserOnHover off, as saved by the console, fetches no extra file either", async () => {
    await load({ teaserOnHover: false, iconUrlAnimated: null });
    expect(lookRequests).toBe(0);
    expect(launcher().className).toBe("ga-launcher");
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
    // Not closed: the next page rotates again (three rounds a page).
    expect(sessionStorage.getItem(KEY)).toBeNull();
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
