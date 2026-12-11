// @vitest-environment happy-dom
// Asking before passing the visitor to a person, the wait's limit, cancelling and the office's contacts (1.0.47),
// in the chat UI as the loader mounts it, against a scripted API (no server).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/app.js";
import { languageFile } from "./language-files.js";
import { STRINGS } from "../src/i18n/index.js";

const IT = STRINGS.it;
const OLD = "2025-11-20T10:39:00.000Z";
type Json = Record<string, unknown>;

/** The server's texts of a request for a person, in Italian (languages.it.handoff). */
const HO = {
  question: "Vuoi parlare con un operatore?",
  line: "La richiesta arriva al personale dell'ufficio.",
  yes: "Sì, parla con un operatore",
  no: "No, continua con l'assistente",
  cancel: "Annulla la richiesta",
  busy: "In questo momento gli operatori sono tutti occupati. Puoi continuare a scrivere qui all'assistente.",
};
const BACK = "Gli operatori sono disponibili da lunedì alle 9:00.";
const PAGE = "https://www.comune.example.com/contatti";

function config(handoff: Json = {}, it: Json = {}): Json {
  return {
    widgetId: "wgt_1",
    assistant: { name: "Assistente del Comune", greeting: "Buongiorno", suggestions: ["Orari dell'anagrafe"], placeholder: null, disclaimer: null },
    theme: { accentColor: "#0066cc", mode: "light", position: "bottom-right", radius: 16 },
    defaultLocale: "it",
    mainLocale: "it",
    languages: { it: { name: "Italiano", handoff: HO, ...it } },
    features: { feedback: true, sources: true, history: true },
    protocolVersion: "1",
    handoff: { enabled: true, url: PAGE, label: null, confirm: true, waitMinutes: 3, afterWait: "contacts", phone: "+39 06 1234 5678", email: "urp@comune.example.com", ...handoff },
  };
}

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: "", headers: new Headers(), json: async () => body, blob: async () => new Blob() }) as unknown as Response;

function sse(events: [string, Json][], runId = "run_1"): Response {
  const enc = new TextEncoder();
  const text = events.map(([type, data], i) => `id: ${i + 1}\nevent: ${type}\ndata: ${JSON.stringify({ seq: i + 1, runId, ts: OLD, type, data })}\n\n`).join("");
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(text));
      c.close();
    },
  });
  return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
}

/** A Storage in memory, shared by the "tabs" of a test, so a test can set what an earlier page kept. */
function memoryStorage(items: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(items));
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
}

const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
const conv = (c: Json = {}): Json => ({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, handoffRequestedAt: null, handoffEnded: null, mode: "assistant", agentName: null, ...c });

/** A test's own answer to a request (undefined: the default route). */
type Route = (path: string, method: string, body: unknown) => Response | Promise<Response> | undefined;

/**
 * The scripted API of one test, shared by its tabs. Each follow of the conversation's events stays open; `push` sends
 * a conversation event to every tab that follows it. `conversation`: what GET /v1/conversations/conv_1 answers.
 */
function server(o: { config?: Json; route?: Route; runs?: [string, Json][][]; conversation?: Json; messages?: Json[] } = {}) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  let runs = 0;
  const follows: { signal: AbortSignal; push(frame: string): void }[] = [];
  let next = 100;
  const state = { conversation: o.conversation ?? conv() };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const path = new URL(url).pathname;
      const method = init?.method ?? "GET";
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      sent.push({ method, path, body });
      const own = o.route?.(path, method, body) ?? languageFile(path);
      if (own) return own;
      if (path.endsWith("/config")) return json(o.config ?? config());
      if (path === "/v1/sessions") return json({ token: "tok", expiresAt: iso(3600_000), subject: { id: "s", kind: "anonymous", name: null } });
      if (path === "/v1/conversations" && method === "POST") return json(conv());
      if (path === "/v1/conversations/conv_1" && method === "GET") return json(state.conversation);
      if (path === "/v1/conversations/conv_1/messages") return json({ items: o.messages ?? [], nextCursor: null });
      if (path === "/v1/conversations/conv_1/runs") {
        const { content } = JSON.parse(String(init!.body)) as { content: string };
        runs++;
        return json({
          run: { id: `run_${runs}`, conversationId: "conv_1", status: "running", createdAt: OLD },
          userMessage: { id: `msg_u${runs}`, conversationId: "conv_1", role: "user", content, citations: [], status: "complete", feedback: null, createdAt: iso(-2000) },
        });
      }
      const run = /^\/v1\/runs\/run_(\d+)\/events$/.exec(path);
      if (run) return sse(o.runs?.[Number(run[1]) - 1] ?? [], `run_${run[1]}`);
      if (path === "/v1/conversations/conv_1/handoff" && method === "POST")
        return json({ message: "Un operatore ti risponderà qui.", url: null, requestedAt: iso(-1000), expiresAt: iso(179_000) });
      if (path === "/v1/conversations/conv_1/events") {
        const enc = new TextEncoder();
        let push!: (frame: string) => void;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            push = (frame) => c.enqueue(enc.encode(frame));
            push(`: ready\nid: 7\n\n`);
            init!.signal!.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
          },
        });
        follows.push({ signal: init!.signal!, push });
        return { ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response;
      }
      return json({ error: { code: "not_found", message: "no" } }, 404);
    }),
  );
  return {
    sent,
    follows,
    state,
    /** The conversation as it is now, to every tab that follows it (`only`: to that one of them) and to the next reload. */
    update(c: Json, only?: number) {
      state.conversation = conv(c);
      const id = next++;
      const frame = `id: ${id}\ndata: ${JSON.stringify({ id, conversationId: "conv_1", ts: OLD, type: "conversation.updated", data: { conversation: state.conversation } })}\n\n`;
      for (const [i, f] of follows.entries()) if (!f.signal.aborted && (only === undefined || only === i)) f.push(frame);
    },
    handoffs: () => sent.filter((r) => r.path === "/v1/conversations/conv_1/handoff"),
  };
}

async function until(test: () => unknown, ms = 3000) {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

const mounted: { destroy(): void }[] = [];

/** A tab with the chat UI, its panel open. */
function tab() {
  const host = document.createElement("div");
  host.setAttribute("data-m-ai-a", "");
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
  const $$ = (s: string) => [...root.querySelectorAll<HTMLElement>(s)];
  const said: string[] = [];
  const w = {
    root,
    handle,
    $,
    $$,
    said,
    person: () => $<HTMLButtonElement>(`button[aria-label="${IT.talkToHuman}"], button[aria-label="${IT.handoffRequested}"]`),
    /** Types a question and sends it. */
    type(text: string) {
      const input = $<HTMLTextAreaElement>(".ga-input")!;
      input.value = text;
      input.dispatchEvent(new Event("input"));
      $<HTMLButtonElement>(".ga-send")!.click();
    },
    card: () => $(".ga-propose"),
    button: (text: string) => $$(".ga-propose button").find((b) => b.textContent === text) as HTMLButtonElement | undefined,
    waitBar: () => $(".ga-wait")!,
    notices: () => $$(".ga-system, .ga-busy > span").map((n) => n.textContent),
    busy: () => $$(".ga-busy"),
  };
  handle.open();
  return w;
}
type Tab = ReturnType<typeof tab>;

/** What the live region reads out from now on. */
function listen(w: Tab) {
  const live = w.$(".ga-sr[aria-live=polite]")!;
  new MutationObserver(() => w.said.push(live.textContent!)).observe(live, { childList: true, characterData: true, subtree: true });
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
});
afterEach(() => {
  for (const handle of mounted.splice(0)) handle.destroy();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("asking before passing the visitor to a person (1.0.47)", () => {
  it("the person button shows the card and sends nothing; the card takes the focus and is read once", async () => {
    const s = server();
    const w = tab();
    await until(() => w.$(".ga-suggestion") && w.person()?.hidden === false);
    listen(w);
    w.person()!.click();
    await until(() => w.card());
    const card = w.card()!;
    expect(card.getAttribute("role")).toBe("group");
    expect(w.root.getElementById(card.getAttribute("aria-labelledby")!)!.textContent).toBe(HO.question);
    expect(w.root.getElementById(card.getAttribute("aria-describedby")!)!.textContent).toBe(HO.line);
    expect(w.$$(".ga-propose button").map((b) => b.textContent)).toEqual([HO.yes, HO.no]);
    await until(() => w.root.activeElement === card);
    // Read out by its focus, as a group named by the question: not through the live region too.
    expect(w.said.filter((x) => x.includes(HO.question))).toEqual([]);
    expect(s.handoffs()).toEqual([]);
    expect(s.sent.some((r) => r.path === "/v1/conversations" && r.method === "POST")).toBe(false);
    // Pressed again: the same card takes the focus again, no second one.
    w.$<HTMLTextAreaElement>(".ga-input")!.focus();
    w.person()!.click();
    await until(() => w.root.activeElement === w.card());
    expect(w.$$(".ga-propose")).toHaveLength(1);
  });

  it("Yes asks for a person: the card goes, the request's notice and the wait with the minutes and the cancel button", async () => {
    const s = server();
    const w = tab();
    await until(() => w.person()?.hidden === false);
    w.person()!.click();
    await until(() => w.button(HO.yes));
    w.button(HO.yes)!.click();
    await until(() => s.handoffs().length === 1 && w.$(".ga-handoff"));
    // The person button's card: no proposal id.
    expect(s.handoffs()[0]!.body).toEqual({});
    expect(w.card()).toBeNull();
    expect(w.$(".ga-handoff")!.textContent).toContain("Un operatore ti risponderà qui.");
    await until(() => !w.waitBar().hidden);
    expect(w.$(".ga-wait-text")!.textContent).toBe(IT.handoffWaiting);
    expect(w.$(".ga-wait button")!.textContent).toBe(HO.cancel);
    expect(w.person()!.getAttribute("aria-disabled")).toBe("true");
    // Every tab hears the wait from the server: the minutes waited, by the server's time.
    await until(() => s.follows.length === 1);
    s.update({ handoffRequestedAt: iso(-5 * 60_000 - 5000), handoffWaitingSince: iso(-5 * 60_000 - 5000), handoffExpiresAt: iso(60_000) });
    await until(() => w.$(".ga-wait-text")!.textContent === IT.handoffWaitingFor.replace("{n}", "5"));
  });

  it("No sends nothing, and Escape is No: the chat stays open, the focus goes back to the input", async () => {
    const s = server();
    const w = tab();
    await until(() => w.person()?.hidden === false);
    w.person()!.click();
    await until(() => w.button(HO.no));
    w.button(HO.no)!.click();
    await until(() => !w.card());
    expect(w.root.activeElement).toBe(w.$(".ga-input"));
    w.person()!.click();
    await until(() => w.root.activeElement === w.card());
    w.card()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true }));
    await until(() => !w.card());
    expect(w.$(".ga-panel")!.hidden).toBe(false);
    expect(w.root.activeElement).toBe(w.$(".ga-input"));
    await tick(50);
    expect(s.handoffs()).toEqual([]);
    expect(s.sent.filter((r) => r.method === "POST" && r.path !== "/v1/sessions").map((r) => r.path)).toEqual([]);
    expect(w.waitBar().hidden).toBe(true);
    expect(w.person()!.getAttribute("aria-disabled")).toBeNull();
  });

  it("a typed request: the run's card on the assistant's message; Yes sends the proposal's id", async () => {
    const proposal = { id: "msg_a", conversationId: "conv_1", role: "assistant", content: "", citations: [], status: "complete", feedback: null, createdAt: iso(-1000), handoffProposed: true };
    const s = server({
      runs: [[
        ["run.started", {}],
        ["message.started", { messageId: "msg_a" }],
        ["handoff.proposed", { messageId: "msg_a", ...HO, lang: "it" }],
        ["message.completed", { message: proposal }],
        ["run.completed", { usage: null }],
      ]],
    });
    const w = tab();
    await until(() => w.$(".ga-input"));
    w.type("Voglio parlare con un operatore");
    await until(() => w.$(".ga-msg-assistant .ga-propose"));
    // Not an answer: nothing to rate or copy, no AI line of its own words.
    expect(w.$(".ga-msg-assistant .ga-actions")).toBeNull();
    expect(w.$(".ga-msg-assistant .ga-content")).toBeNull();
    w.button(HO.yes)!.click();
    await until(() => s.handoffs().length === 1);
    expect(s.handoffs()[0]!.body).toEqual({ proposalId: "msg_a" });
    // Answered: the question stays as a line, without buttons.
    await until(() => !w.$(".ga-propose"));
    expect(w.$(".ga-msg-assistant .ga-system")!.textContent).toBe(HO.question);
  });

  it("the model's offer: its words, then the card; its step is not shown, and there is nothing to rate", async () => {
    const said = "Per questa pratica posso metterti in contatto con l'ufficio.";
    const message = { id: "msg_a", conversationId: "conv_1", role: "assistant", content: said, citations: [], status: "complete", feedback: null, createdAt: iso(-1000), handoffProposed: true };
    const reply = { id: "msg_b", conversationId: "conv_1", role: "assistant", content: "Prego.", citations: [], status: "complete", feedback: null, createdAt: iso(0) };
    server({
      runs: [[
        ["message.started", { messageId: "msg_a" }],
        ["message.delta", { messageId: "msg_a", text: said }],
        ["tool.started", { callId: "c1", name: "handoff_to_human", title: "Contacting the team" }],
        ["handoff.proposed", { messageId: "msg_a", ...HO, lang: "it" }],
        ["tool.completed", { callId: "c1", name: "handoff_to_human", isError: false }],
        ["message.completed", { message }],
        ["run.completed", { usage: null }],
      ], [
        ["message.started", { messageId: "msg_b" }],
        ["message.delta", { messageId: "msg_b", text: "Prego." }],
        ["message.completed", { message: reply }],
        ["run.completed", { usage: null }],
      ]],
    });
    const w = tab();
    await until(() => w.$(".ga-suggestion"));
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-propose"));
    const answer = w.$(".ga-msg-assistant")!;
    expect(answer.querySelector(".ga-content")!.textContent).toBe(said);
    expect(answer.querySelector(".ga-content")!.nextElementSibling!.className).toBe("ga-propose");
    expect(answer.textContent).not.toContain(IT.stepHandoff);
    expect(answer.querySelector(".ga-actions")).toBeNull();
    // The visitor writes on: the offer is past; its words stay, still nothing to rate.
    w.type("Grazie, scrivo io");
    await until(() => w.$$(".ga-msg-assistant").length === 2 && !w.$(".ga-propose"));
    expect(answer.querySelector(".ga-content")!.textContent).toBe(said);
    expect(answer.querySelector(".ga-actions")).toBeNull();
  });

  it("outside operator hours the card also says when the team is back", async () => {
    server({ config: config({ availability: { open: false, opensAt: iso(3600_000) } }, { availability: BACK }) });
    const w = tab();
    await until(() => w.person()?.hidden === false);
    w.person()!.click();
    await until(() => w.card());
    expect(w.$$(".ga-propose-line").map((p) => p.textContent)).toEqual([HO.line, BACK]);
    const described = w.card()!.getAttribute("aria-describedby")!.split(" ");
    expect(described.map((id) => w.root.getElementById(id)!.textContent)).toEqual([HO.line, BACK]);
  });

  it("confirm off, or an older server: the button asks at once, as before", async () => {
    for (const handoff of [{ confirm: false }, { confirm: undefined, waitMinutes: undefined, afterWait: undefined, phone: undefined, email: undefined }]) {
      const old = handoff.confirm === undefined;
      const s = server({ config: { ...config(handoff), ...(old ? { languages: undefined, mainLocale: undefined } : {}) } });
      const w = tab();
      await until(() => w.person()?.hidden === false);
      w.person()!.click();
      await until(() => s.handoffs().length === 1 && w.$(".ga-handoff"));
      expect(w.card()).toBeNull();
      expect(s.handoffs()[0]!.body).toEqual({});
      for (const handle of mounted.splice(0)) handle.destroy();
      document.body.innerHTML = "";
      localStorage.clear();
    }
  });
});

describe("the wait, its limit and cancelling (1.0.47)", () => {
  const STORED = { "m-ai-a:wgt_1:conversation": "conv_1" };
  const question = { id: "msg_u", conversationId: "conv_1", role: "user", content: "Mi serve un certificato", citations: [], status: "complete", feedback: null, createdAt: OLD };
  /** A request made `ago` ms before now, still waiting, with its limit `left` ms ahead. */
  const waiting = (ago: number, left: number): Json => ({ handoffRequestedAt: iso(-ago), handoffWaitingSince: iso(-ago), handoffExpiresAt: iso(left) });

  it("cancel: the request ends, the visitor is told once, the person button is free", async () => {
    const at = iso(-60_000);
    const s = server({
      conversation: conv(waiting(60_000, 120_000)),
      messages: [question],
      route: (path, method) =>
        path === "/v1/conversations/conv_1/handoff/cancel" && method === "POST" ? json(conv({ handoffRequestedAt: at, handoffEnded: "cancelled", handoffWaitingSince: null, handoffExpiresAt: null })) : undefined,
    });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => !w.waitBar().hidden && s.follows.length === 1);
    expect(w.$(".ga-wait-text")!.textContent).toBe(IT.handoffWaitingFor.replace("{n}", "1"));
    w.$<HTMLButtonElement>(".ga-wait button")!.click();
    await until(() => w.waitBar().hidden);
    expect(s.sent.filter((r) => r.path.endsWith("/handoff/cancel"))).toHaveLength(1);
    // Every tab hears it too, this one included: still one notice.
    s.update({ handoffRequestedAt: at, handoffEnded: "cancelled", handoffWaitingSince: null, handoffExpiresAt: null });
    await tick(80);
    expect(w.notices().filter((n) => n === IT.handoffCancelled)).toHaveLength(1);
    expect(w.person()!.getAttribute("aria-disabled")).toBeNull();
    expect(w.person()!.getAttribute("aria-label")).toBe(IT.talkToHuman);
  });

  it("at the limit, two tabs on the conversation both show the busy text and the office's contacts, each once", async () => {
    const at = iso(-180_000);
    const s = server({ conversation: conv(waiting(179_000, 1000)), messages: [question] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const a = tab();
    const b = tab();
    await until(() => s.follows.length === 2 && !a.waitBar().hidden && !b.waitBar().hidden);
    // Two tabs in one document here: no focus in either (happy-dom's ShadowRoot.activeElement throws when it is in the
    // other one's shadow root, where a browser says null). The e2e test runs two real pages.
    for (const w of [a, b])
      try {
        (w.root.activeElement as HTMLElement | null)?.blur();
      } catch {
        /* the focus is in the other one */
      }
    // The end reaches one tab, then the other (as in two browser tabs): the second one shows it too, though the first kept it.
    const ended = { handoffRequestedAt: at, handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null };
    s.update(ended, 0);
    await until(() => a.busy().length + b.busy().length === 1);
    s.update(ended, 1);
    for (const w of [a, b]) {
      await until(() => w.busy().length === 1);
      expect(w.waitBar().hidden).toBe(true);
      expect(w.person()!.getAttribute("aria-disabled")).toBeNull();
      const box = w.busy()[0]!;
      expect(box.firstElementChild!.textContent).toBe(HO.busy);
      expect([...box.querySelectorAll("a")].map((x) => [x.getAttribute("href"), x.querySelector("b")!.textContent, x.querySelector("b + span")!.textContent])).toEqual([
        [PAGE, IT.contactPage, "www.comune.example.com"],
        ["tel:+390612345678", IT.contactCall, "+39 06 1234 5678"],
        ["mailto:urp@comune.example.com", IT.contactMail, "urp@comune.example.com"],
      ]);
    }
    // The same end heard again (a check at the limit, a reload): no second notice.
    s.update({ handoffRequestedAt: at, handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null });
    await tick(80);
    expect([a.busy().length, b.busy().length]).toEqual([1, 1]);
    // Kept once in the browser for the next pages.
    const notes = JSON.parse(localStorage.getItem("m-ai-a:wgt_1:notices")!) as Record<string, { k?: string; x?: 1 }[]>;
    expect(notes.conv_1!.filter((n) => n.k === `end:${at}`)).toEqual([expect.objectContaining({ x: 1 })]);
  });

  it("only the contacts that are set are offered; none: the busy text alone", async () => {
    const s = server({ config: config({ url: null, phone: null }), conversation: conv(waiting(179_000, 1000)), messages: [question] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => s.follows.length === 1);
    s.update({ handoffRequestedAt: iso(-180_000), handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null });
    await until(() => w.busy().length === 1);
    expect([...w.busy()[0]!.querySelectorAll("a")].map((x) => x.getAttribute("href"))).toEqual(["mailto:urp@comune.example.com"]);
  });

  it("a reload during the wait: the minutes waited, the cancel button, no card, the person button taken", async () => {
    const offer = { id: "msg_a", conversationId: "conv_1", role: "assistant", content: "", citations: [], status: "complete", feedback: null, createdAt: iso(-7 * 60_000 - 1000), handoffProposed: true };
    server({ conversation: conv(waiting(7 * 60_000, 60_000)), messages: [question, offer] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => !w.waitBar().hidden);
    expect(w.$(".ga-wait-text")!.textContent).toBe(IT.handoffWaitingFor.replace("{n}", "7"));
    expect(w.$(".ga-wait button")!.textContent).toBe(HO.cancel);
    expect(w.card()).toBeNull();
    expect(w.$(".ga-msg-assistant .ga-system")!.textContent).toBe(HO.question);
    expect(w.person()!.getAttribute("aria-disabled")).toBe("true");
  });

  it("a reload with an offer not answered yet: the card is open again; one the visitor said No to is not", async () => {
    const offer = { id: "msg_a", conversationId: "conv_1", role: "assistant", content: "", citations: [], status: "complete", feedback: null, createdAt: iso(-60_000), handoffProposed: true };
    const s = server({ conversation: conv(), messages: [question, offer] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    let w = tab();
    await until(() => w.card());
    w.button(HO.no)!.click();
    await until(() => !w.card());
    for (const handle of mounted.splice(0)) handle.destroy();
    document.body.innerHTML = "";
    w = tab();
    await until(() => w.$(".ga-msg-assistant .ga-system"));
    expect(w.card()).toBeNull();
    expect(s.handoffs()).toEqual([]);
  });

  it("a wait that ended at its limit while no page showed it: the busy text and the contacts after a reload, once", async () => {
    const at = iso(-10 * 60_000);
    server({ conversation: conv({ handoffRequestedAt: at, handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null }), messages: [question] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    let w = tab();
    await until(() => w.busy().length === 1);
    expect(w.busy()[0]!.querySelectorAll("a")).toHaveLength(3);
    for (const handle of mounted.splice(0)) handle.destroy();
    document.body.innerHTML = "";
    w = tab();
    await until(() => w.$(".ga-msg-user"));
    await tick(80);
    expect(w.busy()).toHaveLength(1);
  });

  it("a person joining a second before the limit: no busy text, the visitor writes to them", async () => {
    const s = server({ conversation: conv(waiting(179_000, 1000)), messages: [question] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => s.follows.length === 1 && !w.waitBar().hidden);
    s.update({ handoffRequestedAt: iso(-180_000), handoffWaitingSince: null, handoffExpiresAt: null, mode: "human", agentName: "Maria Rossi" });
    await until(() => w.notices().includes(IT.agentJoined.replace("{name}", "Maria Rossi")));
    expect(w.waitBar().hidden).toBe(true);
    await tick(1200);
    expect(w.busy()).toEqual([]);
    expect(w.$<HTMLTextAreaElement>(".ga-input")!.placeholder).toContain("Maria Rossi");
  });
});
