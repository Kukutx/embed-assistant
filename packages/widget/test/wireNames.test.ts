// @vitest-environment happy-dom
// Names that sites already embed: the snippet, the page API, the attributes, the CSS tokens and parts, the
// storage keys. Sites are not updated with the server, so none of them may change (decision of 2026-12-07; the rename
// embed-assistant -> m-ai-a keeps them, see scripts/rename/INVENTORY.md; the rename script never edits this file).
// Every expected value is written out here on purpose: never derive it from the code under test.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "../src/client.js";
import { DEFAULT_Z_INDEX, DEFAULT_Z_INDEX_OPEN } from "../src/presets.js";
import type { AppHandle, EmbedAssistantApi, MountContext } from "../src/shared.js";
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
const api = () => window.EmbedAssistant as EmbedAssistantApi;

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  mounted = undefined;
  // The hook the chat file installs; the loader looks for it under this name.
  const handle = { open() {}, close() {}, toggle() {}, ask() {}, setContext() {}, identify() {}, search: async () => [], showHelp() {}, destroy() {}, isOpen: () => false };
  window.__embedAssistantMount = (ctx) => ((mounted = ctx), handle as unknown as AppHandle);
});
afterEach(() => {
  try {
    window.EmbedAssistant?.destroy?.();
  } catch {
    /* not installed */
  }
  for (const k of ["EmbedAssistant", "EmbedAssistantConfig", "__embedAssistantMount"]) delete g[k];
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

  it("installs window.EmbedAssistant with the documented methods and tells the page", async () => {
    const loaded = vi.fn();
    window.addEventListener("embed-assistant:loaded", loaded);
    await embed({ "data-widget-id": "wgt_1" });
    window.removeEventListener("embed-assistant:loaded", loaded);
    expect(loaded).toHaveBeenCalledOnce();
    expect(typeof api().version).toBe("string");
    for (const m of ["open", "close", "toggle", "ask", "search", "showHelp", "setContext", "identify", "on", "registerTool", "unregisterTool", "destroy", "push"]) {
      expect(typeof (api() as unknown as Record<string, unknown>)[m], m).toBe("function");
    }
  });

  it("marks its host element with data-embed-assistant=<widget id>", async () => {
    await embed({ "data-widget-id": "wgt_1" });
    expect(document.querySelector("[data-embed-assistant]")?.getAttribute("data-embed-assistant")).toBe("wgt_1");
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

  it("takes window.EmbedAssistantConfig and runs calls queued in window.EmbedAssistant", async () => {
    const opened = vi.fn();
    g.EmbedAssistantConfig = { widgetId: "wgt_2", locale: "en" };
    g.EmbedAssistant = [["on", "open", opened], ["open"]];
    await embed({}, "https://assistant.example.com/widget/loader.js");
    expect(fetchMock.mock.calls[0]![0]).toBe("https://assistant.example.com/v1/widgets/wgt_2/config");
    await vi.waitFor(() => expect(mounted?.options.widgetId).toBe("wgt_2"));
    mounted!.emit("open");
    expect(opened).toHaveBeenCalled();
  });

  it("writes its messages for the site's developer under [embed-assistant]", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await embed({});
    expect(warn).toHaveBeenCalledWith("[embed-assistant] missing data-widget-id");
  });
});

describe("what the browser keeps", () => {
  it("names each widget's storage keys embed-assistant:<widget id>:<name>", () => {
    expect(new Client("https://a.example", "wgt_1", "it").key("conversation")).toBe("embed-assistant:wgt_1:conversation");
  });

  it("reopens a chat waiting for a person from embed-assistant:<widget id>:handoff", async () => {
    localStorage.setItem("embed-assistant:wgt_1:handoff", JSON.stringify({ c: "conv_1", t: Date.now() }));
    await embed({ "data-widget-id": "wgt_1" });
    await vi.waitFor(() => expect(mounted).toBeDefined());
  });

  it("keeps the other names it uses in the page exactly as before", () => {
    const src = sources();
    for (const literal of [
      "`embed-assistant:teaser:${options.widgetId}`", // teaser seen, per session
      'const HISTORY_KEY = "embedAssistantChat"', // the back button's history entry
      "window.__embedAssistantMount =", // hook between the loader and the chat file, cached apart
      "eaName", // stylesheet names, read by the loader and the chat file
      "eaNonce",
    ]) expect(src, literal).toContain(literal);
  });
});

describe("what sites style", () => {
  it("sets the data-ea-* variants on the host element", () => {
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    applyTheme(root, { preset: "default", accent: "#2563eb", dark: true, zIndex: DEFAULT_Z_INDEX, zIndexOpen: DEFAULT_Z_INDEX_OPEN });
    for (const a of ["data-ea-scheme", "data-ea-header", "data-ea-suggestions", "data-ea-messages", "data-ea-feedback", "data-ea-meta", "data-ea-sections"]) {
      expect(host.hasAttribute(a), a).toBe(true);
    }
    expect(host.getAttribute("data-ea-scheme")).toBe("dark");
  });

  it("still reads every documented --ea-* token", () => {
    const src = sources();
    for (const t of TOKENS) expect(src.includes(`var(${t}`) || src.includes(`var(${t},`), t).toBe(true);
  });

  it("still has every ea-* part sites and tests select", () => {
    const src = sources();
    for (const p of PARTS) expect(new RegExp(`\\.${p}(?![\\w-])`).test(src), p).toBe(true);
  });

  it("serves its type declarations as embed-assistant.d.ts", () => {
    expect(readFileSync(join(import.meta.dirname, "..", "build.mjs"), "utf8")).toContain('"dist/embed-assistant.d.ts"');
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

/** The design tokens of docs/theming.md (sites set them on [data-embed-assistant]). */
const TOKENS = [
  "--ea-accent", "--ea-accent-text", "--ea-accent-link", "--ea-focus", "--ea-focus-halo", "--ea-composer-focus", "--ea-bg", "--ea-fg",
  "--ea-muted", "--ea-faint", "--ea-border", "--ea-surface", "--ea-surface-2", "--ea-code-bg", "--ea-danger", "--ea-shadow",
  "--ea-font", "--ea-font-mono", "--ea-font-size", "--ea-line-height", "--ea-title-size", "--ea-title-weight", "--ea-heading-size",
  "--ea-heading-weight", "--ea-heading-color", "--ea-label-color", "--ea-label-weight",
  "--ea-radius", "--ea-radius-sm", "--ea-radius-md", "--ea-radius-bubble", "--ea-radius-input", "--ea-radius-control", "--ea-radius-pill", "--ea-avatar-radius",
  "--ea-width", "--ea-max-height", "--ea-offset-x", "--ea-offset-y", "--ea-z-index", "--ea-z-index-open", "--ea-launcher-size", "--ea-gap",
  "--ea-header-bg", "--ea-header-fg", "--ea-header-border", "--ea-header-button", "--ea-header-button-hover",
  "--ea-user-bg", "--ea-user-fg", "--ea-disclaimer-align",
  "--ea-launcher-bg", "--ea-launcher-fg", "--ea-launcher-radius", "--ea-launcher-pill-radius", "--ea-launcher-border", "--ea-launcher-shadow",
];

/** The widget's part (class) names on 2026-12-07: the shadow root is open, so sites and their tests select them. */
const PARTS = (
  "ea-ack ea-ack-btn ea-ack-text ea-action ea-actions ea-actions-text ea-ai ea-article ea-article-ask ea-article-date ea-ask ea-ask-go " +
  "ea-ask-text ea-attach ea-attach-hint ea-author-dot ea-avatar ea-avatar-img ea-badge ea-banner ea-banner-text ea-body ea-btn " +
  "ea-btn-primary ea-bubble ea-caret ea-cite ea-composer ea-confirm ea-confirm-row ea-content ea-copy ea-count ea-dark ea-dir " +
  "ea-disclaimer ea-dots ea-drop ea-empty ea-error ea-error-alt ea-expand ea-expanded ea-file ea-file-icon ea-file-label ea-file-text " +
  "ea-flash ea-followup ea-followups ea-followups-label ea-footer ea-handoff ea-header ea-help ea-help-list ea-help-row " +
  "ea-help-row-text ea-help-snippet ea-history ea-history-item ea-history-new ea-history-open ea-icon-btn ea-image ea-image-missing " +
  "ea-images ea-inline ea-input ea-intro ea-launcher ea-launcher-label ea-left ea-link-action ea-link-btn ea-link-card ea-link-text " +
  "ea-links ea-loading ea-long ea-look-icon ea-look-img ea-memory ea-memory-hint ea-memory-item ea-memory-list ea-menu ea-menu-item " +
  "ea-menu-wrap ea-meta ea-mic ea-mic-on ea-more ea-msg ea-msg-assistant ea-msg-user ea-note ea-notes-btn ea-notes-open ea-notice " +
  "ea-notice-text ea-open ea-panel ea-pill ea-rate ea-rate-btn ea-search ea-search-input ea-section ea-section-title ea-send " +
  "ea-signin ea-signin-btn ea-signin-icon ea-signin-text ea-source ea-source-date ea-source-text ea-source-verified ea-sources " +
  "ea-sources-label ea-spin ea-sr ea-status ea-subtitle ea-suggestion ea-suggestions ea-system ea-tab ea-table ea-tabs ea-teaser " +
  "ea-teaser-close ea-teaser-text ea-title ea-title-sub ea-title-text ea-tool ea-tool-error ea-tools ea-tray ea-tray-bad " +
  "ea-tray-error ea-tray-file ea-tray-item ea-tray-x ea-unread-sr ea-welcome"
).split(" ");
