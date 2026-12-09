// @vitest-environment happy-dom
// Names that sites already embed: the snippet, the page API, the attributes, the CSS tokens and parts, the
// storage keys. Sites are not updated with the server, so none of them may change (decision of 2026-12-07; the rename
// m-ai-a -> m-ai-a keeps them, see scripts/rename/INVENTORY.md; the rename script never edits this file).
// Every expected value is written out here on purpose: never derive it from the code under test.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "../src/client.js";
import { DEFAULT_Z_INDEX, DEFAULT_Z_INDEX_OPEN } from "../src/presets.js";
import type { AppHandle, MAiAApi, MountContext } from "../src/shared.js";
import { applyTheme } from "../src/theme.js";

const g = globalThis as unknown as Record<string, unknown>;
g.__VERSION__ = "test";
g.__APP_FILE__ = "assistant.test.js";

const fetchMock = vi.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => ({ theme: {}, defaultLocale: null, features: {} }) }));
let mounted: MountContext | undefined;

/** The snippet sites were given: a script tag with data-* options (not run by the DOM: the module runs it). */
async function embed(attrs: Record<string, string>, src = "https://assistant.example.com/widget/loader.js") {
  const s = document.createElement("script");
  s.type = "text/plain";
  s.src = src;
  for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
  document.body.appendChild(s);
  vi.resetModules();
  await import("../src/loader.js");
  await new Promise((r) => setTimeout(r, 0));
}
const api = () => window.MAiA as MAiAApi;

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  mounted = undefined;
  // The hook the chat file installs; the loader looks for it under this name.
  const handle = { open() {}, close() {}, toggle() {}, ask() {}, setContext() {}, identify() {}, search: async () => [], showHelp() {}, destroy() {}, isOpen: () => false };
  window.__mAiAMount = (ctx) => ((mounted = ctx), handle as unknown as AppHandle);
});
afterEach(() => {
  try {
    window.MAiA?.destroy?.();
  } catch {
    /* not installed */
  }
  for (const k of ["MAiA", "MAiAConfig", "__mAiAMount"]) delete g[k];
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the embed snippet", () => {
  it("finds itself by the /widget/loader.js path and reads the config from that server", async () => {
    await embed({ "data-widget-id": "wgt_1" });
    expect(fetchMock.mock.calls[0]![0]).toBe("https://assistant.example.com/v1/widgets/wgt_1/config");
  });

  it("installs window.MAiA with the documented methods and tells the page", async () => {
    const loaded = vi.fn();
    window.addEventListener("m-ai-a:loaded", loaded);
    await embed({ "data-widget-id": "wgt_1" });
    window.removeEventListener("m-ai-a:loaded", loaded);
    expect(loaded).toHaveBeenCalledOnce();
    expect(typeof api().version).toBe("string");
    for (const m of ["open", "close", "toggle", "ask", "search", "showHelp", "setContext", "identify", "on", "registerTool", "unregisterTool", "destroy", "push"]) {
      expect(typeof (api() as unknown as Record<string, unknown>)[m], m).toBe("function");
    }
  });

  it("marks its host element with data-m-ai-a=<widget id>", async () => {
    await embed({ "data-widget-id": "wgt_1" });
    expect(document.querySelector("[data-m-ai-a]")?.getAttribute("data-m-ai-a")).toBe("wgt_1");
  });

  it("reads every data-* option sites use", async () => {
    await embed({
      "data-widget-id": "wgt_1",
      "data-api-base": "https://api.example.com",
      "data-locale": "it",
      "data-position": "bottom-left",
      "data-accent-color": "#0b3d91",
      "data-accent-probe": "header a",
      "data-mode": "dark",
      "data-preset": "institutional",
      "data-icon": "help",
      "data-icon-url": "https://www.example.com/logo.png",
      "data-launcher-label": "Ask us",
      "data-teaser": "Questions?",
      "data-teaser-delay": "4",
      "data-launcher": "false",
      "data-open": "true",
      "data-page-context": "false",
      "data-message-content": "false",
      "data-z-index": "1000",
      "data-z-index-open": "2000",
      "data-offset-x": "24",
      "data-offset-y": "32",
      "data-launcher-shape": "pill",
      "data-storage": "session",
      "data-nonce": "n0nce",
      "data-target": "#chat",
    });
    api().open();
    await vi.waitFor(() => expect(mounted).toBeDefined());
    expect(mounted!.options).toMatchObject({
      widgetId: "wgt_1",
      apiBase: "https://api.example.com",
      locale: "it",
      position: "bottom-left",
      accentColor: "#0b3d91",
      accentProbe: "header a",
      mode: "dark",
      preset: "institutional",
      icon: "help",
      iconUrl: "https://www.example.com/logo.png",
      launcherLabel: "Ask us",
      teaser: "Questions?",
      teaserDelay: 4,
      launcher: false,
      open: true,
      pageContext: false,
      messageContent: false,
      zIndex: 1000,
      zIndexOpen: 2000,
      offsetX: 24,
      offsetY: 32,
      launcherShape: "pill",
      storage: "session",
      nonce: "n0nce",
      target: "#chat",
    });
  });

  it("takes window.MAiAConfig and runs calls queued in window.MAiA", async () => {
    const opened = vi.fn();
    g.MAiAConfig = { widgetId: "wgt_2", locale: "en" };
    g.MAiA = [["on", "open", opened], ["open"]];
    await embed({}, "https://assistant.example.com/widget/loader.js");
    expect(fetchMock.mock.calls[0]![0]).toBe("https://assistant.example.com/v1/widgets/wgt_2/config");
    await vi.waitFor(() => expect(mounted?.options.widgetId).toBe("wgt_2"));
    mounted!.emit("open");
    expect(opened).toHaveBeenCalled();
  });

  it("writes its messages for the site's developer under [m-ai-a]", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await embed({});
    expect(warn).toHaveBeenCalledWith("[m-ai-a] missing data-widget-id");
  });
});

describe("what the browser keeps", () => {
  it("names each widget's storage keys m-ai-a:<widget id>:<name>", () => {
    expect(new Client("https://a.example", "wgt_1", "it").key("conversation")).toBe("m-ai-a:wgt_1:conversation");
  });

  it("reopens a chat waiting for a person from m-ai-a:<widget id>:handoff", async () => {
    localStorage.setItem("m-ai-a:wgt_1:handoff", JSON.stringify({ c: "conv_1", t: Date.now() }));
    await embed({ "data-widget-id": "wgt_1" });
    await vi.waitFor(() => expect(mounted).toBeDefined());
  });

  it("keeps the other names it uses in the page exactly as before", () => {
    const src = sources();
    for (const literal of [
      "`m-ai-a:teaser:${options.widgetId}`", // teaser seen, per session
      'const HISTORY_KEY = "mAiAChat"', // the back button's history entry
      "window.__mAiAMount =", // hook between the loader and the chat file, cached apart
      "gaName", // stylesheet names, read by the loader and the chat file
      "gaNonce",
    ]) expect(src, literal).toContain(literal);
  });
});

describe("what sites style", () => {
  it("sets the data-ga-* variants on the host element", () => {
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    applyTheme(root, { preset: "default", accent: "#2563eb", dark: true, zIndex: DEFAULT_Z_INDEX, zIndexOpen: DEFAULT_Z_INDEX_OPEN });
    for (const a of ["data-ga-scheme", "data-ga-header", "data-ga-suggestions", "data-ga-messages", "data-ga-feedback", "data-ga-meta", "data-ga-sections"]) {
      expect(host.hasAttribute(a), a).toBe(true);
    }
    expect(host.getAttribute("data-ga-scheme")).toBe("dark");
  });

  it("still reads every documented --ga-* token", () => {
    const src = sources();
    for (const t of TOKENS) expect(src.includes(`var(${t}`) || src.includes(`var(${t},`), t).toBe(true);
  });

  it("still has every ga-* part sites and tests select", () => {
    const src = sources();
    for (const p of PARTS) expect(new RegExp(`\\.${p}(?![\\w-])`).test(src), p).toBe(true);
  });

  it("serves its type declarations as m-ai-a.d.ts", () => {
    expect(readFileSync(join(import.meta.dirname, "..", "build.mjs"), "utf8")).toContain('"dist/m-ai-a.d.ts"');
  });
});

/** The widget's TypeScript sources, as one text. */
function sources(): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) out.push(readFileSync(p, "utf8"));
    }
  };
  walk(join(import.meta.dirname, "..", "src"));
  return out.join("\n");
}

/** The design tokens of docs/theming.md (sites set them on [data-m-ai-a]). */
const TOKENS = [
  "--ga-accent", "--ga-accent-text", "--ga-accent-link", "--ga-focus", "--ga-focus-halo", "--ga-composer-focus", "--ga-bg", "--ga-fg",
  "--ga-muted", "--ga-faint", "--ga-border", "--ga-surface", "--ga-surface-2", "--ga-code-bg", "--ga-danger", "--ga-shadow",
  "--ga-font", "--ga-font-mono", "--ga-font-size", "--ga-line-height", "--ga-title-size", "--ga-title-weight", "--ga-heading-size",
  "--ga-heading-weight", "--ga-heading-color", "--ga-label-color", "--ga-label-weight",
  "--ga-radius", "--ga-radius-sm", "--ga-radius-md", "--ga-radius-bubble", "--ga-radius-input", "--ga-radius-control", "--ga-radius-pill", "--ga-avatar-radius",
  "--ga-width", "--ga-max-height", "--ga-offset-x", "--ga-offset-y", "--ga-z-index", "--ga-z-index-open", "--ga-launcher-size", "--ga-gap",
  "--ga-header-bg", "--ga-header-fg", "--ga-header-border", "--ga-header-button", "--ga-header-button-hover",
  "--ga-user-bg", "--ga-user-fg", "--ga-disclaimer-align",
  "--ga-launcher-bg", "--ga-launcher-fg", "--ga-launcher-radius", "--ga-launcher-pill-radius", "--ga-launcher-border", "--ga-launcher-shadow",
];

/** The widget's part (class) names on 2026-12-07: the shadow root is open, so sites and their tests select them. */
const PARTS = (
  "ga-ack ga-ack-btn ga-ack-text ga-action ga-actions ga-actions-text ga-ai ga-article ga-article-ask ga-article-date ga-ask ga-ask-go " +
  "ga-ask-text ga-attach ga-attach-hint ga-author-dot ga-avatar ga-avatar-img ga-badge ga-banner ga-banner-text ga-body ga-btn " +
  "ga-btn-primary ga-bubble ga-caret ga-cite ga-composer ga-confirm ga-confirm-row ga-content ga-copy ga-count ga-dark ga-dir " +
  "ga-disclaimer ga-dots ga-drop ga-empty ga-error ga-error-alt ga-expand ga-expanded ga-file ga-file-icon ga-file-label ga-file-text " +
  "ga-flash ga-followup ga-followups ga-followups-label ga-footer ga-handoff ga-header ga-help ga-help-list ga-help-row " +
  "ga-help-row-text ga-help-snippet ga-history ga-history-item ga-history-new ga-history-open ga-icon-btn ga-image ga-image-missing " +
  "ga-images ga-inline ga-input ga-intro ga-launcher ga-launcher-label ga-left ga-link-action ga-link-btn ga-link-card ga-link-text " +
  "ga-links ga-loading ga-long ga-look-icon ga-look-img ga-memory ga-memory-hint ga-memory-item ga-memory-list ga-menu ga-menu-item " +
  "ga-menu-wrap ga-meta ga-mic ga-mic-on ga-more ga-msg ga-msg-assistant ga-msg-user ga-note ga-notes-btn ga-notes-open ga-notice " +
  "ga-notice-text ga-open ga-panel ga-pill ga-rate ga-rate-btn ga-search ga-search-input ga-section ga-section-title ga-send " +
  "ga-signin ga-signin-btn ga-signin-icon ga-signin-text ga-source ga-source-date ga-source-text ga-source-verified ga-sources " +
  "ga-sources-label ga-spin ga-sr ga-status ga-subtitle ga-suggestion ga-suggestions ga-system ga-tab ga-table ga-tabs ga-teaser " +
  "ga-teaser-close ga-teaser-text ga-title ga-title-sub ga-title-text ga-tool ga-tool-error ga-tools ga-tray ga-tray-bad " +
  "ga-tray-error ga-tray-file ga-tray-item ga-tray-x ga-unread-sr ga-welcome"
).split(" ");
