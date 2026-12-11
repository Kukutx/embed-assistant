// @vitest-environment happy-dom
// Acknowledgement of the privacy notice before the first question (1.0.43), against a scripted API.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as protocol from "@m-ai-a/protocol";
import "../src/app.js";
import { languageFile } from "./language-files.js";
import { STRINGS, type Locale } from "../src/i18n/index.js";
import { ackParts, textFor } from "../src/privacy-ack.js";

type Json = Record<string, unknown>;
const NOTICE = "https://www.example.org/privacy";
const OLD = "2025-11-20T10:39:00.000Z";
const IT = STRINGS.it;

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: "", headers: new Headers(), json: async () => body, blob: async () => new Blob() }) as unknown as Response;

function sse(text: string): Response {
  const events: [string, Json][] = [
    ["message.started", { messageId: "msg_a" }],
    ["message.completed", { message: { id: "msg_a", conversationId: "conv_1", role: "assistant", content: text, citations: [], status: "complete", feedback: null, createdAt: OLD } }],
    ["run.completed", { usage: null }],
  ];
  const body = events.map(([type, data], i) => `id: ${i + 1}\nevent: ${type}\ndata: ${JSON.stringify({ seq: i + 1, runId: "run_1", ts: OLD, type, data })}\n\n`).join("");
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(body));
      c.close();
    },
  });
  return { ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response;
}

/**
 * The server: `ack` as in the public config (null = off); `version`: what it holds as current (a newer one than the
 * config's, after a change); `handoff`: the assistant offers a person.
 */
function server(ack: Json | null, version = (ack?.version as string) ?? "", o: { handoff?: boolean; texts?: Json } = {}) {
  const state = { acked: null as string | null, sent: [] as { method: string; path: string; body: unknown }[] };
  const notice = (v: string) => ({
    version: v,
    text: "Ho letto l'informativa aggiornata",
    markdown: `Ho letto l'[informativa aggiornata](${NOTICE}/v2)`,
    links: [{ label: "informativa aggiornata", url: `${NOTICE}/v2` }],
    url: `${NOTICE}/v2`,
    reaskDays: null,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const file = languageFile(path);
      if (file) return file;
      const method = init?.method ?? "GET";
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      state.sent.push({ method, path, body });
      if (path.endsWith("/config"))
        return json({
          widgetId: "wgt_1",
          assistant: { name: "Assistente", greeting: "Buongiorno", suggestions: ["Orari dell'anagrafe"], placeholder: null, disclaimer: "Risposte automatiche." },
          theme: { accentColor: "#0066cc", mode: "light", position: "bottom-right", radius: 16, privacyUrl: NOTICE },
          defaultLocale: "it",
          features: { feedback: true, sources: true, history: true },
          privacyAck: ack,
          ...(o.texts ? { mainLocale: "it", texts: o.texts } : {}),
          ...(o.handoff ? { handoff: { enabled: true, url: null, label: null } } : {}),
          protocolVersion: "1",
        });
      if (path === "/v1/sessions") return json({ token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "s", kind: "anonymous", name: null } });
      if (path === "/v1/conversations" && method === "POST") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD });
      if (path === "/v1/conversations/conv_1/privacy-ack") {
        const v = (body as { version: string }).version;
        if (v !== version) return json({ error: { code: "privacy_ack_required", message: "ack", details: notice(version) } }, 428);
        state.acked = v;
        return json({ required: true, version: v, acknowledgedAt: OLD });
      }
      if (path === "/v1/conversations/conv_1/runs") {
        if (ack && state.acked !== version) return json({ error: { code: "privacy_ack_required", message: "ack", details: notice(version) } }, 428);
        const { content } = body as { content: string };
        return json({
          run: { id: "run_1", conversationId: "conv_1", status: "running", createdAt: OLD },
          userMessage: { id: "msg_u", conversationId: "conv_1", role: "user", content, citations: [], status: "complete", feedback: null, createdAt: OLD },
        });
      }
      if (path === "/v1/runs/run_1/events") return sse("L'anagrafe è aperta dal lunedì al venerdì.");
      // A request for a person: refused like a question while the conversation holds no acknowledgement.
      if (path === "/v1/conversations/conv_1/handoff") {
        if (ack && state.acked !== version) return json({ error: { code: "privacy_ack_required", message: "ack", details: notice(version) } }, 428);
        return json({ message: "Un operatore risponderà qui.", url: null, requestedAt: OLD });
      }
      if (path === "/v1/conversations/conv_1/events") return { ok: true, status: 200, headers: new Headers(), body: new ReadableStream() } as unknown as Response;
      return json({ error: { code: "not_found", message: "no" } }, 404);
    }),
  );
  return state;
}

async function until(test: () => unknown, ms = 3000) {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const mounted: { destroy(): void }[] = [];
function mount(locale = "it") {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: "open" });
  const handle = window.__mAiAMount!({
    options: { widgetId: "wgt_1", apiBase: "https://api.example", locale, launcher: false, open: false, pageContext: false } as never,
    root,
    host,
    launcher: null,
    emit: () => {},
    initial: { context: {}, identify: null },
    tools: new Map(),
  });
  mounted.push(handle);
  const $ = <T extends Element = HTMLElement>(s: string) => root.querySelector<T>(s);
  return { root, handle, $ };
}
const runs = (s: ReturnType<typeof server>) => s.sent.filter((r) => r.path.endsWith("/runs"));
const shown = (w: ReturnType<typeof mount>) => {
  const el = w.$(".ga-ack");
  return !!el && !el.hidden;
};

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  for (const h of mounted.splice(0)) h.destroy();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("acknowledgement of the privacy notice", () => {
  const ACK = { version: "v1", url: NOTICE, texts: {}, reaskDays: null };

  it("off: no block, and the question goes through as before", async () => {
    const s = server(null);
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    expect(shown(w)).toBe(false);
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    expect(s.sent.some((r) => r.path.endsWith("/privacy-ack"))).toBe(false);
  });

  it("shows the text with the link and the button; nothing is asked until the visitor acknowledges", async () => {
    const s = server(ACK);
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    expect(shown(w)).toBe(true);
    const block = w.$(".ga-ack")!;
    expect(block.getAttribute("role")).toBe("group");
    // Named by its title only (not the whole text with the hidden "(opens in a new tab)").
    expect(block.getAttribute("aria-label")).toBe(IT.privacy);
    expect(block.hasAttribute("aria-labelledby")).toBe(false);
    expect(block.textContent).toContain("Ho letto l'informativa privacy");
    const a = block.querySelector("a")!;
    expect(a.href).toBe(NOTICE);
    expect(a.textContent).toContain("informativa privacy");
    const button = w.$<HTMLButtonElement>(".ga-ack-btn")!;
    expect(button.tagName).toBe("BUTTON");
    expect(button.textContent).toBe(IT.privacyAckButton);
    // The button says what it does; it does not repeat the text as its description.
    expect(button.hasAttribute("aria-describedby")).toBe(false);
    // The AI notice stays visible outside the block.
    expect(w.$(".ga-disclaimer")!.closest(".ga-ack")).toBeNull();

    // Typed and sent before acknowledging: kept in the box, the focus on the button.
    const input = w.$<HTMLTextAreaElement>(".ga-input")!;
    input.value = "Orari?";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await new Promise((r) => setTimeout(r, 50));
    expect(runs(s)).toEqual([]);
    expect(input.value).toBe("Orari?");
    expect(w.root.activeElement).toBe(button);

    button.click();
    expect(shown(w)).toBe(false);
    expect(window.localStorage.getItem("m-ai-a:wgt_1:privacyAck")).toMatch(/^v1,\d+$/);
    expect(w.root.activeElement).toBe(input);
    // The first question of the conversation: the acknowledgement goes first, then the question.
    w.$<HTMLButtonElement>(".ga-send")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack")).map((r) => r.body)).toEqual([{ version: "v1" }]);
    expect(runs(s)).toHaveLength(1);
    expect(s.sent.findIndex((r) => r.path.endsWith("/privacy-ack"))).toBeLessThan(s.sent.findIndex((r) => r.path.endsWith("/runs")));
  });

  it("is remembered with the visitor's other data: no block on the next visit", async () => {
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    server(ACK);
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    expect(shown(w)).toBe(false);
  });

  it("asks again after the days set, and when the version changes", async () => {
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now() - 31 * 86_400_000}`);
    server({ ...ACK, reaskDays: 30 });
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    expect(shown(w)).toBe(true);

    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v0,${Date.now()}`);
    server(ACK);
    const w2 = mount();
    w2.handle.open();
    await until(() => w2.$(".ga-suggestion") && w2.$(".ga-ack"));
    expect(shown(w2)).toBe(true);
  });

  it("a version newer than the config: the server's notice is shown and the question waits in the box", async () => {
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    const s = server(ACK, "v2");
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => shown(w));
    expect(w.$(".ga-ack a")!.getAttribute("href")).toBe(`${NOTICE}/v2`);
    expect(w.$(".ga-ack-text")!.textContent).toContain("informativa aggiornata");
    expect(w.$<HTMLTextAreaElement>(".ga-input")!.value).toBe("Orari dell'anagrafe");
    expect(w.root.querySelectorAll(".ga-msg-user")).toHaveLength(0);
    w.$<HTMLButtonElement>(".ga-ack-btn")!.click();
    w.$<HTMLButtonElement>(".ga-send")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack")).map((r) => r.body)).toEqual([{ version: "v1" }, { version: "v2" }]);
  });

  it("a config read before it was switched on: the acknowledgement kept in the browser is sent when the server asks", async () => {
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    const s = server(null, "v1");
    // The server asks for it although the config said nothing (read before the change).
    const fetch0 = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    let acked = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/privacy-ack")) acked = true;
      if (path.endsWith("/runs") && !acked) {
        s.sent.push({ method: "POST", path, body: null });
        return json({ error: { code: "privacy_ack_required", message: "ack", details: { version: "v1", text: "x", markdown: "[x]", links: [], url: NOTICE, reaskDays: null } } }, 428);
      }
      return fetch0(url, init);
    });
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack")).map((r) => r.body)).toEqual([{ version: "v1" }]);
    expect(shown(w)).toBe(false);
  });

  it("a config read before it was switched on: an acknowledgement kept here, older than the server's days, is not sent", async () => {
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now() - 31 * 86_400_000}`);
    const s = server(null, "v1");
    const fetch0 = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/runs") && !s.acked) {
        s.sent.push({ method: "POST", path, body: null });
        return json({ error: { code: "privacy_ack_required", message: "ack", details: { version: "v1", text: "x", markdown: "[x]", links: [], url: NOTICE, reaskDays: 30 } } }, 428);
      }
      return fetch0(url, init);
    });
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => shown(w));
    // The visitor reads the notice again: nothing was acknowledged for them, the question waits in the box.
    expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack"))).toEqual([]);
    expect(w.$<HTMLTextAreaElement>(".ga-input")!.value).toBe("Orari dell'anagrafe");
    w.$<HTMLButtonElement>(".ga-ack-btn")!.click();
    w.$<HTMLButtonElement>(".ga-send")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack")).map((r) => r.body)).toEqual([{ version: "v1" }]);
  });

  it("where the browser keeps nothing, the acknowledgement given on the page goes with the visitor who signs out", async () => {
    const real = Object.getOwnPropertyDescriptor(window, "localStorage")!;
    Object.defineProperty(window, "localStorage", { configurable: true, get: () => { throw new DOMException("denied", "SecurityError"); } });
    try {
      const s = server(ACK);
      const w = mount();
      w.handle.identify(async () => "user-token");
      w.handle.open();
      await until(() => w.$(".ga-suggestion"));
      w.$<HTMLButtonElement>(".ga-ack-btn")!.click();
      w.$<HTMLButtonElement>(".ga-suggestion")!.click();
      await until(() => w.$(".ga-msg-assistant .ga-actions"));
      expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack"))).toHaveLength(1);

      // Signed out: the next person on this page reads the notice at once, before anything is sent.
      w.handle.identify(null);
      expect(shown(w)).toBe(true);
      const input = w.$<HTMLTextAreaElement>(".ga-input")!;
      input.value = "Orari?";
      input.dispatchEvent(new Event("input"));
      w.$<HTMLButtonElement>(".ga-send")!.click();
      await until(() => shown(w));
      await new Promise((r) => setTimeout(r, 50));
      expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack"))).toHaveLength(1);
      expect(runs(s)).toHaveLength(1);
      expect(input.value).toBe("Orari?");
    } finally {
      Object.defineProperty(window, "localStorage", real);
    }
  });

  it("kept by the browser, the acknowledgement goes with the visitor who signs out, and the notice shows at once", async () => {
    const s = server(ACK);
    const w = mount();
    w.handle.identify(async () => "user-token");
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    w.$<HTMLButtonElement>(".ga-ack-btn")!.click();
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    expect(window.localStorage.getItem("m-ai-a:wgt_1:privacyAck")).toMatch(/^v1,/);

    w.handle.identify(null);
    expect(window.localStorage.getItem("m-ai-a:wgt_1:privacyAck")).toBeNull();
    expect(shown(w)).toBe(true);
    expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack"))).toHaveLength(1);
  });

  it("uses the widget's text in the visitor's language, with links to several pages", async () => {
    server({ ...ACK, texts: { en: "I have read the [privacy notice] and the [terms](https://www.example.org/terms)." } });
    const w = mount("en");
    w.handle.open();
    await until(() => w.$(".ga-ack") && shown(w));
    expect([...w.root.querySelectorAll<HTMLAnchorElement>(".ga-ack a")].map((a) => a.href)).toEqual([NOTICE, "https://www.example.org/terms"]);
    expect(w.$(".ga-ack-btn")!.textContent).toBe("I have read");
    // Its icon last, after the hidden "(opens in a new tab)": nothing of the link can wrap after the icon (Firefox).
    const terms = w.root.querySelectorAll(".ga-ack a")[1]!;
    expect([...terms.childNodes].map((n) => (n as Element).tagName?.toLowerCase() ?? "text")).toEqual(["text", "span", "svg"]);
    expect(terms.querySelector(".ga-sr")!.textContent).toBe(" (opens in a new tab)");
  });

  it("links the notice of the language shown, when that language's texts have their own address", async () => {
    const english = "https://www.example.org/privacy-en";
    server(ACK, "v1", { texts: { en: { privacyUrl: english } } });
    const w = mount("en");
    w.handle.open();
    await until(() => w.$(".ga-ack") && shown(w));
    expect([...w.root.querySelectorAll<HTMLAnchorElement>(".ga-ack a")].map((a) => a.href)).toEqual([english]);
  });

  it("picks the text by the language of the page's locale, as every text per language (pt-BR reads pt)", async () => {
    server({ ...ACK, texts: { pt: "Li o [aviso de privacidade] da Prefeitura." } });
    const w = mount("pt-BR");
    w.handle.open();
    await until(() => w.$(".ga-ack") && shown(w));
    expect(w.$(".ga-ack-text")!.textContent).toContain("Li o aviso de privacidade");
    expect(w.$(".ga-ack-text")!.textContent).toContain("da Prefeitura.");
  });

  it("asks for a person only once the notice is acknowledged, and sends the acknowledgement first", async () => {
    const s = server(ACK, "v1", { handoff: true });
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    const person = w.$<HTMLButtonElement>(`button[aria-label="${IT.talkToHuman}"]`)!;
    expect(person.hidden).toBe(false);
    person.click();
    await new Promise((r) => setTimeout(r, 50));
    expect(s.sent.filter((r) => r.path.endsWith("/handoff") || r.path === "/v1/conversations")).toEqual([]);
    expect(shown(w)).toBe(true);
    expect(w.root.activeElement).toBe(w.$(".ga-ack-btn"));
    expect(w.$(".ga-banner")).toBeNull();

    w.$<HTMLButtonElement>(".ga-ack-btn")!.click();
    person.click();
    await until(() => w.$(".ga-handoff"));
    const order = s.sent.map((r) => r.path).filter((p) => /privacy-ack|handoff/.test(p));
    expect(order).toEqual(["/v1/conversations/conv_1/privacy-ack", "/v1/conversations/conv_1/handoff"]);
  });

  it("a request for a person refused for a newer notice: that notice shows, not an error", async () => {
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    const s = server(ACK, "v2", { handoff: true });
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    w.$<HTMLButtonElement>(`button[aria-label="${IT.talkToHuman}"]`)!.click();
    await until(() => shown(w));
    expect(w.$(".ga-ack a")!.getAttribute("href")).toBe(`${NOTICE}/v2`);
    expect(w.$(".ga-banner")).toBeNull();
    expect(w.$(".ga-handoff")).toBeNull();
    // The acknowledgement kept here was refused for the newer one: nobody was asked.
    expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack")).map((r) => r.body)).toEqual([{ version: "v1" }]);
    expect(s.sent.filter((r) => r.path.endsWith("/handoff"))).toEqual([]);
  });

  it("goes away when another tab acknowledges, and the input box takes the focus", async () => {
    server(ACK);
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    const button = w.$<HTMLButtonElement>(".ga-ack-btn")!;
    button.focus();
    // Another tab of the same site: the browser tells this one with a storage event.
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    window.dispatchEvent(new StorageEvent("storage", { key: "m-ai-a:wgt_1:other", newValue: "x" }));
    expect(shown(w)).toBe(true);
    window.dispatchEvent(new StorageEvent("storage", { key: "m-ai-a:wgt_1:privacyAck", newValue: `v1,${Date.now()}` }));
    expect(shown(w)).toBe(false);
    expect(w.root.activeElement).toBe(w.$(".ga-input"));
  });

  it("goes away when another tab acknowledges while the focus is on its link: the input box takes the focus too", async () => {
    server(ACK);
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    const a = w.$<HTMLAnchorElement>(".ga-ack a")!;
    a.focus();
    expect(w.root.activeElement).toBe(a);
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    window.dispatchEvent(new StorageEvent("storage", { key: "m-ai-a:wgt_1:privacyAck", newValue: `v1,${Date.now()}` }));
    expect(shown(w)).toBe(false);
    expect(w.root.activeElement).toBe(w.$(".ga-input"));
  });

  it("goes away when another tab acknowledges while the focus is on the page: the focus stays there", async () => {
    server(ACK);
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    const outside = document.body.appendChild(document.createElement("button"));
    try {
      outside.focus();
      expect(document.activeElement).toBe(outside);
      window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
      window.dispatchEvent(new StorageEvent("storage", { key: "m-ai-a:wgt_1:privacyAck", newValue: `v1,${Date.now()}` }));
      expect(shown(w)).toBe(false);
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("acknowledged in another tab without a storage event: the next question goes, and the block goes with it", async () => {
    const s = server(ACK);
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    expect(shown(w)).toBe(true);
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    expect(runs(s)).toHaveLength(1);
    expect(shown(w)).toBe(false);
  });

  it("a notice address with parentheses, from the server's refusal: one link, no address in the text", async () => {
    const odd = "https://www.example.org/privacy_(it)";
    server(null);
    const fetch0 = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname.endsWith("/runs")) {
        const details = { version: "v9", text: "Ho letto l'informativa privacy", markdown: `Ho letto l'[informativa privacy](${odd})`, links: [{ label: "informativa privacy", url: odd }], url: odd, reaskDays: null };
        return json({ error: { code: "privacy_ack_required", message: "ack", details } }, 428);
      }
      return fetch0(url, init);
    });
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => shown(w));
    const links = [...w.root.querySelectorAll<HTMLAnchorElement>(".ga-ack a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([odd]);
    expect(w.$(".ga-ack-text")!.textContent).not.toContain("(https");
  });
});

describe("acknowledgement texts", () => {
  it("are the protocol's in every language of the widget, split the same way", () => {
    for (const lang of ["en", "zh", "it", "es", "fr", "de", "ja", "pt"]) {
      expect(STRINGS[lang as Locale].privacyAckText, lang).toBe(protocol.PRIVACY_ACK_TEXTS[lang]);
    }
    for (const text of [
      "a [b] c [d](https://x.example/y) e",
      "no link",
      "[x](javascript:1)",
      "[",
      "[](https://x.example)",
      "Ho letto l'[informativa](https://x.example/privacy_(it)) e [altro](HTTPS://x.example/a_(b)_(c)).",
      "[x](https://x.example/a)b)",
      "[x](https://x.example/a(b)",
    ]) {
      expect(ackParts(text)).toEqual(protocol.ackParts(text));
    }
  });

  it("are chosen for a locale as the protocol's textInLanguage chooses them", () => {
    // A region tag is not a key (the API refuses it): pt-BR reads pt.
    const texts = { it: "Ho letto", pt: "Li", "pt-BR": "Li (BR)", fil: "Nabasa", zh: "  ", en: "Read" };
    for (const locale of ["it", "it-IT", "IT", " it ", "pt-BR", "pt_PT", "fil-PH", "zh-CN", "en-GB", "de", "", null, undefined, "constructor", "__proto__", "toString"]) {
      expect(textFor(texts, locale), String(locale)).toBe(protocol.textInLanguage(texts, locale));
    }
    expect(textFor(texts, "pt-BR")).toBe("Li");
    expect(textFor(texts, "zh")).toBeNull();
  });
});
