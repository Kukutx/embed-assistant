// @vitest-environment happy-dom
// The privacy acknowledgement before a file is uploaded, a conversation starts or a search runs (1.0.46), against a
// scripted API: the file waits in the tray, the search in the Help tab, until the visitor acknowledges.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/app.js";
import { languageFile } from "./language-files.js";
import { STRINGS } from "../src/i18n/index.js";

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
 * The server asks for the acknowledgement of version `v1` before questions and uploads, and before a search when
 * `search` is set (the widget then has the help center). `config`: the acknowledgement as the public config has it
 * (null: a config read before it was on). `searchVersion`: the version a search needs (the notice changed after the
 * config was read); `refuseSearch`: called on each refused search, which is refused whatever it sends when it returns true.
 */
function server(o: { config: Json | null; search?: boolean; searchVersion?: string; refuseSearch?: (n: number) => boolean }) {
  const state = { acked: false, sent: [] as { method: string; path: string; body: unknown; query: string }[], searches: 0 };
  const current = o.searchVersion ?? "v1";
  const searchNotice = { version: current, text: "Ho letto l'informativa aggiornata", markdown: `Ho letto l'[informativa aggiornata](${NOTICE})`, links: [{ label: "informativa aggiornata", url: NOTICE }], url: NOTICE, reaskDays: null };
  const searchRefused = () => json({ error: { code: "privacy_ack_required", message: "ack", details: searchNotice } }, 428);
  const notice = { version: "v1", text: "Ho letto l'informativa privacy", markdown: `Ho letto l'[informativa privacy](${NOTICE})`, links: [{ label: "informativa privacy", url: NOTICE }], url: NOTICE, reaskDays: null };
  const refused = () => json({ error: { code: "privacy_ack_required", message: "ack", details: notice } }, 428);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const path = u.pathname;
      const file = languageFile(path);
      if (file) return file;
      const method = init?.method ?? "GET";
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      state.sent.push({ method, path, body, query: u.search });
      if (path.endsWith("/config"))
        return json({
          widgetId: "wgt_1",
          assistant: { name: "Assistente", greeting: "Buongiorno", suggestions: ["Orari dell'anagrafe"], placeholder: null, disclaimer: "Risposte automatiche." },
          theme: { accentColor: "#0066cc", mode: "light", position: "bottom-right", radius: 16, privacyUrl: NOTICE },
          defaultLocale: "it",
          features: { feedback: true, sources: true, history: true, attachments: false, files: true, helpCenter: !!o.search },
          privacyAck: o.config,
          protocolVersion: "1",
        });
      if (path === "/v1/sessions") return json({ token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "s", kind: "anonymous", name: null } });
      if (path === "/v1/conversations" && method === "POST") {
        // Recorded on the new conversation when the current version comes with it.
        const v = (body as { privacyAckVersion?: string }).privacyAckVersion;
        if (v === "v1") state.acked = true;
        return json({ id: "conv_1", title: null, privacyAcknowledgedAt: v === "v1" ? OLD : null, createdAt: OLD, updatedAt: OLD });
      }
      if (path === "/v1/conversations/conv_1/privacy-ack") {
        state.acked = (body as { version: string }).version === "v1";
        return state.acked ? json({ required: true, version: "v1", acknowledgedAt: OLD }) : refused();
      }
      if (path === "/v1/conversations/conv_1/attachments" && method === "POST") return state.acked ? json({ id: "att_1", mediaType: "application/pdf", name: "modulo.pdf", size: 3 }, 201) : refused();
      if (path === "/v1/conversations/conv_1/runs") {
        if (!state.acked) return refused();
        const { content } = body as { content: string };
        return json({
          run: { id: "run_1", conversationId: "conv_1", status: "running", createdAt: OLD },
          userMessage: { id: "msg_u", conversationId: "conv_1", role: "user", content, citations: [], status: "complete", feedback: null, createdAt: OLD },
        });
      }
      if (path === "/v1/runs/run_1/events") return sse("Il modulo è completo.");
      if (path === "/v1/conversations/conv_1/events") return { ok: true, status: 200, headers: new Headers(), body: new ReadableStream() } as unknown as Response;
      if (path === "/v1/help/collections") return json({ items: [{ id: "src_1", name: "Guide", articleCount: 1 }] });
      if (path === "/v1/help/articles") {
        if (o.search && u.searchParams.has("q")) {
          state.searches++;
          // A widget that retried without end would never yield to the test's timers; stop it with a server error.
          if (state.searches > 10) return json({ error: { code: "internal", message: "too many searches" } }, 500);
          if (o.refuseSearch?.(state.searches) || u.searchParams.get("privacyAckVersion") !== current) return searchRefused();
        }
        return json({ items: [{ id: "doc_1", collectionId: "src_1", title: "Carta d'identità", url: null, date: null, snippet: "Si richiede in Comune." }], nextCursor: null });
      }
      if (path === "/v1/search") {
        if (o.search && (body as { privacyAckVersion?: string }).privacyAckVersion !== "v1") return refused();
        return json({ results: [] });
      }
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
function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: "open" });
  const handle = window.__mAiAMount!({
    options: { widgetId: "wgt_1", apiBase: "https://api.example", locale: "it", launcher: false, open: false, pageContext: false } as never,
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
const sentTo = (s: ReturnType<typeof server>, end: string) => s.sent.filter((r) => r.path.endsWith(end));

/** Opens the chat on its input box and puts a PDF in the tray. */
async function withFile(w: ReturnType<typeof mount>) {
  w.handle.open();
  await until(() => w.$(".ga-suggestion"));
  await until(() => w.$<HTMLButtonElement>(".ga-attach") && !w.$<HTMLButtonElement>(".ga-attach")!.hidden);
  const input = w.$<HTMLInputElement>("input[type=file]")!;
  Object.defineProperty(input, "files", { value: [new File(["pdf"], "modulo.pdf", { type: "application/pdf" })], configurable: true });
  input.dispatchEvent(new Event("change"));
  await until(() => w.$(".ga-tray-item"));
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  for (const h of mounted.splice(0)) h.destroy();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("acknowledgement of the privacy notice before a file, a conversation or a search", () => {
  const ACK = { version: "v1", url: NOTICE, texts: {}, reaskDays: null };

  it("a file waits in the tray until the visitor acknowledges; then it goes, after the acknowledgement", async () => {
    const s = server({ config: ACK });
    const w = mount();
    await withFile(w);
    w.$<HTMLButtonElement>(".ga-send")!.click();
    await until(() => w.root.activeElement === w.$(".ga-ack-btn"));
    await new Promise((r) => setTimeout(r, 50));
    // Nothing was sent: no conversation, no file; the file is still in the tray, without an error.
    expect(sentTo(s, "/attachments")).toEqual([]);
    expect(w.root.querySelectorAll(".ga-tray-item")).toHaveLength(1);
    expect(w.$(".ga-tray-error")).toBeNull();

    w.$<HTMLButtonElement>(".ga-ack-btn")!.click();
    w.$<HTMLButtonElement>(".ga-send")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    // The conversation starts with the acknowledgement: no separate call for it, and the file goes after it.
    expect(sentTo(s, "/v1/conversations").map((r) => r.body)).toEqual([{ privacyAckVersion: "v1" }]);
    expect(sentTo(s, "/privacy-ack")).toEqual([]);
    expect(sentTo(s, "/attachments")).toHaveLength(1);
    expect((sentTo(s, "/runs")[0]!.body as { attachmentIds: string[] }).attachmentIds).toEqual(["att_1"]);
  });

  it("refused by the server (settings read before it was switched on): the notice shows, the file stays in the tray without an error", async () => {
    const s = server({ config: null });
    const w = mount();
    await withFile(w);
    const input = w.$<HTMLTextAreaElement>(".ga-input")!;
    input.value = "È completo?";
    input.dispatchEvent(new Event("input"));
    w.$<HTMLButtonElement>(".ga-send")!.click();
    await until(() => w.$(".ga-ack") && !w.$(".ga-ack")!.hidden);
    await until(() => w.root.activeElement === w.$(".ga-ack-btn"));
    // The file was refused before it was stored; nothing was asked.
    expect(sentTo(s, "/attachments")).toHaveLength(1);
    expect(sentTo(s, "/runs")).toEqual([]);
    expect(w.root.querySelectorAll(".ga-tray-item")).toHaveLength(1);
    expect(w.$(".ga-tray-error")).toBeNull();
    expect(w.$(".ga-tray-bad")).toBeNull();
    expect(input.value).toBe("È completo?");
    expect(w.root.querySelectorAll(".ga-msg-user")).toHaveLength(0);

    w.$<HTMLButtonElement>(".ga-ack-btn")!.click();
    w.$<HTMLButtonElement>(".ga-send")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-actions"));
    expect(sentTo(s, "/privacy-ack").map((r) => r.body)).toEqual([{ version: "v1" }]);
    expect(sentTo(s, "/attachments")).toHaveLength(2);
    expect(sentTo(s, "/runs")).toHaveLength(1);
  });

  it("a search in the Help tab refused for it: the notice there, and once given the search goes on with it", async () => {
    const s = server({ config: ACK, search: true });
    const w = mount();
    w.handle.showHelp();
    await until(() => w.$(".ga-help .ga-help-row"));
    // The visitor searches from the Help tab.
    const box = w.$<HTMLInputElement>(".ga-help .ga-search-input")!;
    box.value = "carta d'identità";
    box.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => w.$(".ga-help .ga-ack") && !w.$(".ga-help .ga-ack")!.hidden);
    const button = w.$<HTMLButtonElement>(".ga-help .ga-ack-btn")!;
    await until(() => w.root.activeElement === button);
    expect(w.$(".ga-help .ga-ack a")!.getAttribute("href")).toBe(NOTICE);
    const searches = () => sentTo(s, "/v1/help/articles").filter((r) => r.query.includes("q="));
    expect(searches()).toHaveLength(1);
    expect(searches()[0]!.query).not.toContain("privacyAckVersion");

    button.click();
    await until(() => w.$(".ga-help-row"));
    expect(searches()).toHaveLength(2);
    expect(new URLSearchParams(searches()[1]!.query).get("privacyAckVersion")).toBe("v1");
    expect(window.localStorage.getItem("m-ai-a:wgt_1:privacyAck")).toMatch(/^v1,\d+$/);
    expect(w.$(".ga-help .ga-ack")).toBeNull();
  });

  /** Searches from the Help tab until the notice is asked for; resolves with its button, which has the focus. */
  async function searchHeldBack(w: ReturnType<typeof mount>) {
    w.handle.showHelp();
    await until(() => w.$(".ga-help .ga-help-row"));
    const box = w.$<HTMLInputElement>(".ga-help .ga-search-input")!;
    box.value = "carta d'identità";
    box.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => w.$(".ga-help .ga-ack") && !w.$(".ga-help .ga-ack")!.hidden);
    const button = w.$<HTMLButtonElement>(".ga-help .ga-ack-btn")!;
    await until(() => w.root.activeElement === button);
    return button;
  }
  const live = (w: ReturnType<typeof mount>) => w.$(".ga-sr[aria-live]")!;

  it("a search held back says why, above the notice, in the words read out; the line goes once the search runs", async () => {
    server({ config: ACK, search: true });
    const w = mount();
    const button = await searchHeldBack(w);
    // Between the search box and the notice: the search waits for the acknowledgement.
    const why = w.$(".ga-help > .ga-status")!;
    expect(why.textContent).toBe(IT.privacyAckSearch);
    expect(why.previousElementSibling).toBe(w.$(".ga-help .ga-search"));
    expect(why.nextElementSibling!.contains(w.$(".ga-help .ga-ack"))).toBe(true);
    await until(() => live(w).textContent === IT.privacyAckSearch);

    button.click();
    await until(() => w.$(".ga-help .ga-help-row"));
    expect(w.$(".ga-help > .ga-status")).toBeNull();
  });

  it("given with the keyboard: the search box takes the focus, not lost with the button", async () => {
    server({ config: ACK, search: true });
    const w = mount();
    const button = await searchHeldBack(w);
    // A pointer used first, then the keyboard: the last one counts.
    button.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    button.click();
    await until(() => w.$(".ga-help .ga-help-row"));
    expect(w.root.activeElement).toBe(w.$(".ga-help .ga-search-input"));
    expect(w.$<HTMLInputElement>(".ga-help .ga-search-input")!.value).toBe("carta d'identità");
  });

  it("given with a finger or the mouse: the focus goes to the Help tab's view, so no on-screen keyboard opens over the results", async () => {
    server({ config: ACK, search: true });
    const w = mount();
    const button = await searchHeldBack(w);
    button.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    button.click();
    await until(() => w.$(".ga-help .ga-help-row"));
    expect(w.root.activeElement).toBe(w.$(".ga-body"));
  });

  it("given in another tab while the focus is on the notice's link: the search runs, the line goes, the focus moves on", async () => {
    const s = server({ config: ACK, search: true });
    const w = mount();
    await searchHeldBack(w);
    const a = w.$<HTMLAnchorElement>(".ga-help .ga-ack a")!;
    a.focus();
    expect(w.root.activeElement).toBe(a);
    // Another tab of the same site: the browser tells this one with a storage event.
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    window.dispatchEvent(new StorageEvent("storage", { key: "m-ai-a:wgt_1:privacyAck", newValue: `v1,${Date.now()}` }));
    await until(() => w.$(".ga-help .ga-help-row"));
    expect(w.$(".ga-help > .ga-status")).toBeNull();
    expect(w.root.activeElement).toBe(w.$(".ga-help .ga-search-input"));
    const searches = sentTo(s, "/v1/help/articles").filter((r) => r.query.includes("q="));
    expect(searches.map((r) => new URLSearchParams(r.query).get("privacyAckVersion"))).toEqual([null, "v1"]);
  });

  it("its button pressed while the focus stays on the notice's link (as a screen reader may click): one search, with the acknowledgement", async () => {
    const s = server({ config: ACK, search: true });
    const w = mount();
    const button = await searchHeldBack(w);
    w.$<HTMLAnchorElement>(".ga-help .ga-ack a")!.focus();
    button.click();
    await until(() => w.$(".ga-help .ga-help-row"));
    await new Promise((r) => setTimeout(r, 100));
    const searches = sentTo(s, "/v1/help/articles").filter((r) => r.query.includes("q="));
    expect(searches.map((r) => new URLSearchParams(r.query).get("privacyAckVersion"))).toEqual([null, "v1"]);
    expect(w.root.activeElement).toBe(w.$(".ga-help .ga-search-input"));
  });

  it("the chat's own acknowledgement is unchanged: said for the first question, no line about a search, the input box takes the focus", async () => {
    server({ config: ACK });
    const w = mount();
    w.handle.open();
    await until(() => w.$(".ga-suggestion"));
    const input = w.$<HTMLTextAreaElement>(".ga-input")!;
    input.value = "Orari dell'anagrafe?";
    input.dispatchEvent(new Event("input"));
    w.$<HTMLButtonElement>(".ga-send")!.click();
    const button = w.$<HTMLButtonElement>(".ga-ack-btn")!;
    await until(() => w.root.activeElement === button);
    await until(() => live(w).textContent === IT.privacyAckRequired);
    expect(w.$(".ga-panel")!.textContent).not.toContain(IT.privacyAckSearch);
    expect(w.$(".ga-panel .ga-status")).toBeNull();
    // Also with a pointer, as before 1.0.46.
    button.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    button.click();
    expect(w.root.activeElement).toBe(input);
    expect(input.value).toBe("Orari dell'anagrafe?");
  });

  it("a notice changed after the settings were read: given in the Help tab, the search goes on with the new version", async () => {
    // The settings read at load hold v1; the administrator has since changed the notice, so the server asks for v2.
    const s = server({ config: ACK, search: true, searchVersion: "v2" });
    const w = mount();
    w.handle.showHelp();
    await until(() => w.$(".ga-help .ga-help-row"));
    const box = w.$<HTMLInputElement>(".ga-help .ga-search-input")!;
    box.value = "carta d'identità";
    box.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => w.$(".ga-help .ga-ack") && !w.$(".ga-help .ga-ack")!.hidden);
    expect(w.$(".ga-help .ga-ack-text")!.textContent).toContain("informativa aggiornata");
    w.$<HTMLButtonElement>(".ga-help .ga-ack-btn")!.click();
    await until(() => w.$(".ga-help .ga-help-row"));
    const sent = sentTo(s, "/v1/help/articles").filter((r) => r.query.includes("q="));
    expect(sent.map((r) => new URLSearchParams(r.query).get("privacyAckVersion"))).toEqual([null, "v2"]);
    expect(w.$(".ga-banner")).toBeNull();
  });

  it("a search refused again for the version just given is tried once more, then the visitor reads an error", async () => {
    // Given in another tab while the first search was on its way; the server refuses that version all the same.
    const s = server({
      config: ACK,
      search: true,
      refuseSearch: (n) => {
        if (n === 1) window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
        return true;
      },
    });
    const w = mount();
    w.handle.showHelp({ query: "carta d'identità" });
    await until(() => w.$(".ga-banner"));
    await new Promise((r) => setTimeout(r, 200));
    const sent = sentTo(s, "/v1/help/articles").filter((r) => r.query.includes("q="));
    expect(sent.map((r) => new URLSearchParams(r.query).get("privacyAckVersion"))).toEqual([null, "v1"]);
    expect(s.searches).toBe(2);
    // No notice to confirm there: no line saying the search waits for it.
    expect(w.$(".ga-help .ga-ack:not([hidden])")).toBeNull();
    expect(w.$(".ga-help > .ga-status")).toBeNull();
  });

  it("the page's search() sends the acknowledgement kept in the browser, also before the chat was opened", async () => {
    window.localStorage.setItem("m-ai-a:wgt_1:privacyAck", `v1,${Date.now()}`);
    const s = server({ config: ACK, search: true });
    const w = mount();
    await w.handle.search("carta d'identità");
    expect(sentTo(s, "/v1/search").map((r) => (r.body as { privacyAckVersion?: string }).privacyAckVersion)).toEqual(["v1"]);
  });

  it("the page's search() without it is refused with the server's code", async () => {
    server({ config: ACK, search: true });
    const w = mount();
    await expect(w.handle.search("carta d'identità")).rejects.toMatchObject({ code: "privacy_ack_required" });
    expect(IT.privacyAckRequired).toBeTruthy();
  });
});
