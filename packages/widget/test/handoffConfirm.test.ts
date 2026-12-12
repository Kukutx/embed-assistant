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
function server(o: { config?: Json; route?: Route; runs?: [string, Json][][]; conversation?: Json; messages?: Json[]; ahead?: number } = {}) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  let runs = 0;
  const follows: { signal: AbortSignal; push(frame: string): void }[] = [];
  let next = 100;
  const state = { conversation: o.conversation ?? conv() };
  // `ahead`: how far the server's clock is ahead of this device's (ms); its answers then say its time (Date header).
  const dated = (r: Response) => {
    if (o.ahead !== undefined) r.headers.set("date", new Date(Date.now() + o.ahead).toUTCString());
    return r;
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => dated(await answer(url, init))),
  );
  async function answer(url: string, init?: RequestInit): Promise<Response> {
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
  }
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
    // The answer stays as a line; the focus goes back to the input.
    expect(w.notices()).toEqual([IT.offerNo]);
    await until(() => w.root.activeElement === w.$(".ga-input"));
    w.person()!.click();
    await until(() => w.root.activeElement === w.card());
    w.card()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true }));
    await until(() => !w.card());
    expect(w.$(".ga-panel")!.hidden).toBe(false);
    await until(() => w.root.activeElement === w.$(".ga-input"));
    await tick(50);
    expect(s.handoffs()).toEqual([]);
    expect(s.sent.filter((r) => r.method === "POST" && r.path !== "/v1/sessions").map((r) => r.path)).toEqual([]);
    expect(w.waitBar().hidden).toBe(true);
    expect(w.person()!.getAttribute("aria-disabled")).toBeNull();
  });

  it("the input has the focus as soon as the card goes, not a frame later: keys typed at once after No or Escape go into it", async () => {
    server();
    const w = tab();
    await until(() => w.person()?.hidden === false);
    w.person()!.click();
    await until(() => w.root.activeElement === w.card());
    w.button(HO.no)!.focus();
    w.button(HO.no)!.click();
    // In the same task as the click: no frame in between.
    expect([w.card(), w.root.activeElement]).toEqual([null, w.$(".ga-input")]);
    w.person()!.click();
    await until(() => w.root.activeElement === w.card());
    w.card()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true }));
    expect([w.card(), w.root.activeElement]).toEqual([null, w.$(".ga-input")]);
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
    listen(w);
    w.type("Voglio parlare con un operatore");
    await until(() => w.$(".ga-msg-assistant .ga-propose"));
    // Not an answer: nothing to rate or copy, no AI line of its own words.
    expect(w.$(".ga-msg-assistant .ga-actions")).toBeNull();
    expect(w.$(".ga-msg-assistant .ga-content")).toBeNull();
    // What the visitor types next is not lost: the focus stays in the input; the question is read out once.
    await tick(50);
    expect(w.root.activeElement).toBe(w.$(".ga-input"));
    expect(w.said.filter((x) => x === HO.question)).toHaveLength(1);
    w.button(HO.yes)!.click();
    await until(() => s.handoffs().length === 1);
    expect(s.handoffs()[0]!.body).toEqual({ proposalId: "msg_a" });
    // Answered: the visitor's answer stays as a line, without buttons.
    await until(() => !w.$(".ga-propose"));
    expect(w.$(".ga-msg-assistant .ga-system")!.textContent).toBe(IT.offerYes);
  });

  it("the model's offer: its words, then the card; its step is not shown; its words can be copied and rated", async () => {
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
    listen(w);
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => w.$(".ga-msg-assistant .ga-propose"));
    // Read out once, the question after the answer's words (not first, nor cut off by them).
    await until(() => w.said.some((x) => x.includes(said)));
    await tick(80);
    expect(w.said.filter((x) => x.includes(HO.question))).toEqual([`${IT.answerReady}. ${said} ${HO.question}`]);
    const answer = w.$(".ga-msg-assistant")!;
    expect(answer.querySelector(".ga-content")!.textContent).toBe(said);
    expect(answer.querySelector(".ga-content")!.nextElementSibling!.className).toBe("ga-propose");
    expect(answer.textContent).not.toContain(IT.stepHandoff);
    expect(answer.querySelector(".ga-actions")).not.toBeNull();
    // The visitor writes on: the offer is past; its words and their buttons stay, nothing of the card.
    w.type("Grazie, scrivo io");
    await until(() => w.$$(".ga-msg-assistant").length === 2 && !w.$(".ga-propose"));
    expect(answer.querySelector(".ga-content")!.textContent).toBe(said);
    expect(answer.querySelector(".ga-actions")).not.toBeNull();
    expect(answer.querySelector(".ga-system")).toBeNull();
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
      expect([...box.querySelectorAll("a")].map((x) => [x.getAttribute("href"), x.querySelector("b")!.textContent, x.querySelector(".ga-link-detail")!.textContent])).toEqual([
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

describe("the server's state and clock, the focus, the lines of an answered card (1.0.47)", () => {
  const STORED = { "m-ai-a:wgt_1:conversation": "conv_1" };
  const MIN = 60_000;
  const message = (id: string, role: string, createdAt: string, more: Json = {}): Json => ({ id, conversationId: "conv_1", role, content: "", citations: [], status: "complete", feedback: null, createdAt, ...more });
  const question = message("msg_u", "user", OLD, { content: "Mi serve un certificato" });
  const offerRun = (createdAt: string): [string, Json][] => [
    ["run.started", {}],
    ["message.started", { messageId: "msg_a" }],
    ["handoff.proposed", { messageId: "msg_a", ...HO, lang: "it" }],
    ["message.completed", { message: message("msg_a", "assistant", createdAt, { handoffProposed: true }) }],
    ["run.completed", { usage: null }],
  ];
  const reload = () => {
    for (const handle of mounted.splice(0)) handle.destroy();
    document.body.innerHTML = "";
    return tab();
  };

  // ahead: how far the server's clock is ahead of the device's. The earlier request was cancelled a minute ago (server time).
  for (const ahead of [0, 3 * MIN]) {
    it(`an earlier request cancelled a minute ago: a typed request's card has its buttons (server clock ${ahead / MIN} min ahead)`, async () => {
      server({
        ahead,
        conversation: conv({ handoffRequestedAt: iso(ahead - MIN), handoffEnded: "cancelled", handoffWaitingSince: null, handoffExpiresAt: null }),
        messages: [question],
        runs: [offerRun(iso(ahead))],
      });
      vi.stubGlobal("localStorage", memoryStorage(STORED));
      const w = tab();
      await until(() => w.$(".ga-msg-user"));
      w.type("Voglio parlare con un operatore");
      await until(() => w.$(".ga-msg-assistant .ga-propose, .ga-msg-assistant .ga-system"));
      await tick(50);
      expect(w.button(HO.yes)).toBeDefined();
    });
  }

  it("the device's clock 10 minutes ahead: the minutes waited are the server's, after Yes and after a reload", async () => {
    const ahead = -10 * MIN;
    const s = server({ ahead });
    const w = tab();
    await until(() => w.person()?.hidden === false);
    w.person()!.click();
    await until(() => w.button(HO.yes));
    w.button(HO.yes)!.click();
    await until(() => s.handoffs().length === 1 && !w.waitBar().hidden && s.follows.length === 1);
    expect(w.$(".ga-wait-text")!.textContent).toBe(IT.handoffWaiting);
    // The server says since when, by its clock.
    s.update({ handoffRequestedAt: iso(ahead - 1000), handoffWaitingSince: iso(ahead - 1000), handoffExpiresAt: iso(ahead + 179_000) });
    await tick(80);
    expect(w.$(".ga-wait-text")!.textContent).toBe(IT.handoffWaiting);
    // Two minutes later, by the server's clock: a reload says 2.
    s.state.conversation = conv({ handoffRequestedAt: iso(ahead - 2 * MIN - 5000), handoffWaitingSince: iso(ahead - 2 * MIN - 5000), handoffExpiresAt: iso(ahead + MIN) });
    const again = reload();
    await until(() => !again.waitBar().hidden);
    expect(again.$(".ga-wait-text")!.textContent).toBe(IT.handoffWaitingFor.replace("{n}", "2"));
  });

  it("handed back, asked again, the visitor asked the assistant meanwhile, then the end at the limit while no page showed it: the busy text after a reload", async () => {
    const op = message("msg_op", "assistant", iso(-8 * MIN), { content: "Buongiorno, controllo.", author: { name: "Maria" } });
    const q2 = message("msg_u2", "user", iso(-4 * MIN), { content: "Quali documenti servono?" });
    const a2 = message("msg_a2", "assistant", iso(-4 * MIN + 5000), { content: "Serve un documento d'identità." });
    // The server: the request's place in the queue is the hand-back (5 min ago); asked again 4.5 min ago; ended 1.5 min ago.
    const ended = { handoffRequestedAt: iso(-5 * MIN), handoffAskedAt: iso(-4.5 * MIN), handoffEndedAt: iso(-1.5 * MIN), handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null };
    server({ conversation: conv(ended), messages: [question, op, q2, a2] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => w.$$(".ga-msg-user").length === 2);
    await tick(80);
    expect(w.busy()).toHaveLength(1);
  });

  it("asked again after a hand-back by the assistant's offer, which ended at its limit: after a reload the busy text, the offer answered", async () => {
    const op = message("msg_op", "assistant", iso(-18 * MIN), { content: "Buongiorno, controllo.", author: { name: "Maria" } });
    const again = message("msg_u2", "user", iso(-6 * MIN), { content: "Voglio parlare con un operatore" });
    const offer = message("msg_a2", "assistant", iso(-6 * MIN + 1000), { handoffProposed: true });
    const ended = { handoffRequestedAt: iso(-15 * MIN), handoffAskedAt: iso(-5.5 * MIN), handoffEndedAt: iso(-2.5 * MIN), handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null };
    server({ conversation: conv(ended), messages: [question, op, again, offer] });
    // Another browser's answer, or none kept: the server alone says the offer was answered.
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => w.$$(".ga-msg-user").length === 2);
    await tick(80);
    expect({ busy: w.busy().length, card: !!w.card() }).toEqual({ busy: 1, card: false });
  });

  it("the conversation went on after the end at the limit: no busy text after a reload", async () => {
    const later = message("msg_u2", "user", iso(-MIN), { content: "Quali documenti servono?" });
    server({ conversation: conv({ handoffRequestedAt: iso(-10 * MIN), handoffAskedAt: iso(-10 * MIN), handoffEndedAt: iso(-7 * MIN), handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null }), messages: [question, later] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => w.$$(".ga-msg-user").length === 2);
    await tick(80);
    expect(w.busy()).toEqual([]);
  });

  it("an offer accepted whose request then ended at its limit is not offered again after a reload (the server's times)", async () => {
    const offer = message("msg_a", "assistant", iso(-5 * MIN), { handoffProposed: true });
    server({ conversation: conv({ handoffRequestedAt: iso(-4 * MIN), handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null }), messages: [question, offer] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => w.$(".ga-msg-assistant"));
    await tick(80);
    expect(w.card()).toBeNull();
  });

  it("the assistant's open offer closes when a person joins", async () => {
    const s = server({ conversation: conv(), messages: [question, message("msg_a", "assistant", iso(-MIN), { handoffProposed: true })] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => w.card() && s.follows.length === 1);
    s.update({ mode: "human", agentName: "Maria Rossi", handoffRequestedAt: null, handoffWaitingSince: null, handoffExpiresAt: null });
    await until(() => w.notices().includes(IT.agentJoined.replace("{name}", "Maria Rossi")));
    await tick(50);
    expect(w.card()).toBeNull();
  });

  it("the card has the focus and a person joins: the focus stays in the panel, on the input", async () => {
    const s = server({ conversation: conv(), messages: [question] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => w.person()?.hidden === false && s.follows.length === 1);
    w.person()!.click();
    await until(() => w.card() && w.root.activeElement === w.card());
    s.update({ mode: "human", agentName: "Maria Rossi", handoffRequestedAt: iso(-1000), handoffWaitingSince: null, handoffExpiresAt: null });
    await until(() => w.notices().includes(IT.agentJoined.replace("{name}", "Maria Rossi")));
    expect(w.card()).toBeNull();
    await until(() => w.root.activeElement === w.$(".ga-input"));
  });

  it("Yes pressed twice quickly sends one request", async () => {
    const s = server();
    const w = tab();
    await until(() => w.person()?.hidden === false);
    w.person()!.click();
    await until(() => w.button(HO.yes));
    const yes = w.button(HO.yes)!;
    yes.click();
    yes.click();
    await until(() => s.handoffs().length >= 1 && w.$(".ga-handoff"));
    await tick(80);
    expect(s.handoffs()).toHaveLength(1);
  });

  it("Yes with the keyboard: while it is sent the buttons wait with the focus on Yes; asked, the focus is on the input", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const s = server({
      route: (path, method) =>
        path === "/v1/conversations/conv_1/handoff" && method === "POST"
          ? held.then(() => json({ message: "Un operatore ti risponderà qui.", url: null, requestedAt: iso(-1000), expiresAt: iso(179_000) }))
          : undefined,
    });
    const w = tab();
    await until(() => w.person()?.hidden === false);
    w.person()!.click();
    await until(() => w.button(HO.yes));
    w.button(HO.yes)!.focus();
    w.button(HO.yes)!.click();
    // Waiting, not disabled (a browser takes the focus away from a disabled button): pressed again, nothing more is sent.
    await until(() => w.button(HO.yes)?.getAttribute("aria-disabled") === "true" && s.handoffs().length === 1);
    const waiting = w.button(HO.yes)!;
    expect([waiting.disabled, w.button(HO.no)!.getAttribute("aria-disabled"), w.button(HO.no)!.disabled]).toEqual([false, "true", false]);
    await until(() => w.root.activeElement === waiting);
    waiting.click();
    w.button(HO.no)!.click();
    release();
    await until(() => w.$(".ga-handoff"));
    await tick(50);
    expect(s.handoffs()).toHaveLength(1);
    expect(w.notices()).toEqual([IT.offerYes]);
    await until(() => w.root.activeElement === w.$(".ga-input"));
  });

  it("the server answers Yes just after the waiting card is drawn (before the next frame): the focus goes on to the input", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const s = server({
      conversation: conv(),
      messages: [question, message("msg_a", "assistant", iso(-MIN), { content: "Posso passarti a un operatore.", handoffProposed: true })],
      route: (path, method) =>
        path === "/v1/conversations/conv_1/handoff" && method === "POST"
          ? held.then(() => json({ message: "Un operatore ti risponderà qui.", url: null, requestedAt: iso(-1000), expiresAt: iso(179_000) }))
          : undefined,
    });
    const w = tab();
    await until(() => w.button(HO.yes));
    // Answered as soon as the waiting card is in the page: its focus must be back on Yes already, to be handed on.
    const watcher = new MutationObserver(() => {
      if (w.button(HO.yes)?.getAttribute("aria-disabled") !== "true") return;
      watcher.disconnect();
      release();
    });
    watcher.observe(w.root, { subtree: true, childList: true, attributes: true });
    w.button(HO.yes)!.focus();
    w.button(HO.yes)!.click();
    await until(() => w.$(".ga-handoff"));
    await tick(80);
    expect(s.handoffs()).toHaveLength(1);
    expect(w.root.activeElement).toBe(w.$(".ga-input"));
  });

  describe("Yes, and the request fails: nobody was asked", () => {
    const failed = (status: number) => json({ error: { code: status === 429 ? "rate_limited" : "internal", message: "no" } }, status);
    const answer: [string, Json][] = [
      ["run.started", {}],
      ["message.started", { messageId: "msg_b" }],
      ["message.completed", { message: message("msg_b", "assistant", OLD, { content: "Ecco la risposta." }) }],
      ["run.completed", { usage: null }],
    ];
    /** The request held until `release`, then failing with `status`. */
    function failing(status: number, messages: Json[]) {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const store = memoryStorage(STORED);
      vi.stubGlobal("localStorage", store);
      const s = server({
        conversation: conv(),
        runs: [answer],
        messages,
        route: (path, method) => (path === "/v1/conversations/conv_1/handoff" && method === "POST" ? held.then(() => failed(status)) : undefined),
      });
      return { s, store, release };
    }

    for (const status of [500, 429]) {
      it(`the assistant's offer, a question sent while Yes is sent (${status}): no line saying the visitor asked, nothing kept, the person button asks`, async () => {
        const { s, store, release } = failing(status, [question, message("msg_a", "assistant", iso(-MIN), { content: "Posso passarti a un operatore.", handoffProposed: true })]);
        const w = tab();
        await until(() => w.button(HO.yes));
        w.button(HO.yes)!.click();
        await until(() => s.handoffs().length === 1);
        w.type("Un'altra domanda");
        await until(() => s.sent.some((r) => r.path === "/v1/conversations/conv_1/runs"));
        release();
        await until(() => w.$(".ga-banner"));
        await tick(80);
        expect(w.notices()).not.toContain(IT.offerYes);
        expect(store.getItem("m-ai-a:wgt_1:offers")).toBeNull();
        // The offer went by with the question: the person button asks again, with its card.
        expect(w.card()).toBeNull();
        expect(w.person()!.getAttribute("aria-disabled")).toBeNull();
        w.person()!.click();
        await until(() => w.button(HO.yes));
        expect(s.handoffs()).toHaveLength(1);
      });
    }

    it("the person button's card, a question sent while Yes is sent: no line saying the visitor asked, also after a reload", async () => {
      const { s, release } = failing(500, [question]);
      let w = tab();
      await until(() => w.person()?.hidden === false && s.follows.length === 1);
      w.person()!.click();
      await until(() => w.button(HO.yes));
      w.button(HO.yes)!.click();
      await until(() => s.handoffs().length === 1);
      w.type("Un'altra domanda");
      await until(() => s.sent.some((r) => r.path === "/v1/conversations/conv_1/runs"));
      release();
      await until(() => w.$(".ga-banner"));
      await tick(80);
      expect(w.notices()).not.toContain(IT.offerYes);
      w = reload();
      await until(() => s.follows.length >= 2);
      await tick(80);
      expect(w.notices()).not.toContain(IT.offerYes);
      w.person()!.click();
      await until(() => w.button(HO.yes));
    });

    it("a control: taken instead of failing, the line says the visitor asked and is kept, also for a card a question closed", async () => {
      const store = memoryStorage(STORED);
      vi.stubGlobal("localStorage", store);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const s = server({
        conversation: conv(),
        runs: [answer],
        messages: [question, message("msg_a", "assistant", iso(-MIN), { handoffProposed: true })],
        route: (path, method) =>
          path === "/v1/conversations/conv_1/handoff" && method === "POST"
            ? held.then(() => json({ message: "Un operatore ti risponderà qui.", url: null, requestedAt: iso(-1000), expiresAt: iso(179_000) }))
            : undefined,
      });
      const w = tab();
      await until(() => w.button(HO.yes));
      w.button(HO.yes)!.click();
      await until(() => s.handoffs().length === 1);
      w.type("Un'altra domanda");
      await until(() => s.sent.some((r) => r.path === "/v1/conversations/conv_1/runs") && !w.card());
      release();
      await until(() => w.$(".ga-handoff"));
      await tick(80);
      expect(w.$(".ga-msg-assistant .ga-system")!.textContent).toBe(IT.offerYes);
      expect(store.getItem("m-ai-a:wgt_1:offers")).toBe(JSON.stringify(["ymsg_a"]));
    });

    it("nothing else meanwhile: the card's buttons again, the focus on Yes, nothing kept", async () => {
      const { s, store, release } = failing(500, [question, message("msg_a", "assistant", iso(-MIN), { content: "Posso passarti a un operatore.", handoffProposed: true })]);
      const w = tab();
      await until(() => w.button(HO.yes));
      w.button(HO.yes)!.focus();
      w.button(HO.yes)!.click();
      await until(() => s.handoffs().length === 1 && w.button(HO.yes)?.getAttribute("aria-disabled") === "true");
      release();
      await until(() => w.$(".ga-banner"));
      await tick(80);
      expect(w.button(HO.yes)!.getAttribute("aria-disabled")).toBeNull();
      expect(w.root.activeElement).toBe(w.button(HO.yes));
      expect(store.getItem("m-ai-a:wgt_1:offers")).toBeNull();
    });
  });

  it("the person button's card answered: one line of the answer, kept after a reload, as for the assistant's offer", async () => {
    const s = server({ conversation: conv(), messages: [question] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    let w = tab();
    await until(() => w.person()?.hidden === false && s.follows.length === 1);
    w.person()!.click();
    await until(() => w.button(HO.yes));
    w.button(HO.yes)!.click();
    await until(() => w.$(".ga-handoff"));
    expect(w.notices()).toEqual([IT.offerYes]);
    w = reload();
    await until(() => w.$(".ga-handoff"));
    expect(w.notices()).toEqual([IT.offerYes]);
  });

  it("the assistant's offer answered No: its line after a reload, not offered again", async () => {
    server({ conversation: conv(), messages: [question, message("msg_a", "assistant", iso(-MIN), { handoffProposed: true })] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    let w = tab();
    await until(() => w.card());
    w.button(HO.no)!.click();
    await until(() => !w.card());
    expect(w.$(".ga-msg-assistant .ga-system")!.textContent).toBe(IT.offerNo);
    w = reload();
    await until(() => w.$(".ga-msg-assistant .ga-system"));
    expect(w.card()).toBeNull();
    expect(w.$(".ga-msg-assistant .ga-system")!.textContent).toBe(IT.offerNo);
  });

  it("while the strip shows the wait, the header does not say it again; the strip says the assistant can still help (not while paused)", async () => {
    server({ conversation: conv({ handoffRequestedAt: iso(-MIN), handoffWaitingSince: iso(-MIN), handoffExpiresAt: iso(2 * MIN) }), messages: [question] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => !w.waitBar().hidden);
    expect(w.$(".ga-wait-more")!.textContent).toBe(IT.handoffMeanwhile);
    expect(w.$(".ga-wait-more")!.hidden).toBe(false);
    expect(w.$(".ga-subtitle")!.textContent).toBe("");
  });

  it("an offer whose event came before the end of the wait it followed: open once the wait ended", async () => {
    const s = server({
      conversation: conv({ handoffRequestedAt: iso(-MIN), handoffAskedAt: iso(-MIN), handoffWaitingSince: iso(-MIN), handoffExpiresAt: iso(2 * MIN) }),
      messages: [question],
      runs: [offerRun(iso(0))],
    });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => !w.waitBar().hidden && s.follows.length === 1);
    // The visitor cancels in another tab as the answer is written: the server offers, and its event comes first.
    w.type("Voglio parlare con un operatore");
    await until(() => w.$(".ga-msg-assistant .ga-system"));
    expect(w.button(HO.yes)).toBeUndefined();
    s.update({ handoffRequestedAt: iso(-MIN), handoffAskedAt: iso(-MIN), handoffEnded: "cancelled", handoffEndedAt: iso(0), handoffWaitingSince: null, handoffExpiresAt: null });
    await until(() => w.button(HO.yes));
  });

  // An answer that began with nobody waiting, whose offer comes after the visitor asked for a person meanwhile (in this
  // tab or another): its events after message.started wait for `later`. Its message began 30 s ago (server time).
  const asked = { handoffRequestedAt: iso(-10_000), handoffAskedAt: iso(-10_000) };
  const slowOffer = (later: Promise<void>): Route => (path) => {
    if (path !== "/v1/runs/run_1/events") return undefined;
    const frame = ([type, data]: [string, Json], i: number) => `id: ${i + 1}\nevent: ${type}\ndata: ${JSON.stringify({ seq: i + 1, runId: "run_1", ts: OLD, type, data })}\n\n`;
    const events = offerRun(iso(-30_000));
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(events.slice(0, 2).map(frame).join("")));
        void later.then(() => {
          c.enqueue(enc.encode(events.slice(2).map((e, i) => frame(e, i + 2)).join("")));
          c.close();
        });
      },
    });
    return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
  };

  for (const where of ["this tab", "another tab"])
    it(`an offer that comes while the visitor waits (asked in ${where} as the answer was written): no card, also once the wait ends and after a reload`, async () => {
      let go!: () => void;
      const later = new Promise<void>((r) => (go = r));
      const messages = [question];
      const s = server({ config: config({ confirm: false }), conversation: conv(), messages, route: slowOffer(later) });
      vi.stubGlobal("localStorage", memoryStorage(STORED));
      const w = tab();
      await until(() => w.$(".ga-msg-user") && s.follows.length === 1);
      w.type("Mi serve un certificato");
      await until(() => w.$(".ga-msg-assistant"));
      if (where === "this tab") {
        w.person()!.click();
        await until(() => s.handoffs().length === 1);
      }
      s.update({ ...asked, handoffWaitingSince: asked.handoffAskedAt, handoffExpiresAt: iso(170_000) });
      await until(() => !w.waitBar().hidden);
      go();
      await until(() => w.$$(".ga-msg-assistant .ga-system").length === 1);
      expect(w.button(HO.yes)).toBeUndefined();
      // The wait ends at its limit: the offer came after the request, so it stays closed.
      s.update({ ...asked, handoffEnded: "expired", handoffEndedAt: iso(0), handoffWaitingSince: null, handoffExpiresAt: null });
      await until(() => w.busy().length === 1);
      await tick(50);
      expect(w.button(HO.yes)).toBeUndefined();
      messages.push(message("msg_a", "assistant", iso(-30_000), { handoffProposed: true }));
      const again = reload();
      await until(() => again.$(".ga-msg-assistant .ga-system"));
      await tick(50);
      expect(again.button(HO.yes)).toBeUndefined();
    });

  it("an open offer closes without an answer when the visitor starts waiting in another tab", async () => {
    const s = server({ conversation: conv(), messages: [question, message("msg_a", "assistant", iso(-MIN), { handoffProposed: true })] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => w.button(HO.yes) && s.follows.length === 1);
    s.update({ ...asked, handoffWaitingSince: asked.handoffAskedAt, handoffExpiresAt: iso(170_000) });
    await until(() => !w.waitBar().hidden);
    expect(w.button(HO.yes)).toBeUndefined();
    // Not answered: its question stays as a line, no answer of the visitor's.
    expect(w.notices()).toEqual([HO.question]);
  });

  it("asked and cancelled in another tab as the answer was written: its offer, which came after, is not shown", async () => {
    let go!: () => void;
    const later = new Promise<void>((r) => (go = r));
    const s = server({ conversation: conv(), messages: [question], route: slowOffer(later) });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => w.$(".ga-msg-user") && s.follows.length === 1);
    w.type("Mi serve un certificato");
    await until(() => w.$(".ga-msg-assistant"));
    s.update({ ...asked, handoffWaitingSince: asked.handoffAskedAt, handoffExpiresAt: iso(170_000) });
    await until(() => !w.waitBar().hidden);
    s.update({ ...asked, handoffEnded: "cancelled", handoffEndedAt: iso(-5000), handoffWaitingSince: null, handoffExpiresAt: null });
    await until(() => w.waitBar().hidden);
    go();
    await until(() => w.$$(".ga-msg-assistant .ga-system").length === 1);
    await tick(50);
    expect(w.button(HO.yes)).toBeUndefined();
  });

  it("the person button while waiting: the focus goes to the cancel button", async () => {
    server({ conversation: conv({ handoffRequestedAt: iso(-MIN), handoffWaitingSince: iso(-MIN), handoffExpiresAt: iso(2 * MIN) }), messages: [question] });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => !w.waitBar().hidden);
    w.person()!.click();
    await until(() => w.root.activeElement === w.$(".ga-wait button"));
  });

  it("long contacts break only after . @ / and -; the handoff message's link has the contacts' name for that page", async () => {
    const page = "https://www.comune.sanmartinobuonalbergo.example.it/amministrazione-trasparente/uffici/contatti";
    const email = "ufficio.relazioni.pubblico@comune.sanmartinobuonalbergo.example.it";
    const s = server({
      config: config({ url: page, email }),
      conversation: conv({ handoffRequestedAt: iso(-179_000), handoffWaitingSince: iso(-179_000), handoffExpiresAt: iso(1000) }),
      messages: [question],
      route: (path, method) => (path === "/v1/conversations/conv_1/handoff" && method === "POST" ? json({ message: "Un operatore ti risponderà qui.", url: page, requestedAt: iso(0), expiresAt: iso(MIN) }) : undefined),
    });
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    const w = tab();
    await until(() => s.follows.length === 1);
    s.update({ handoffRequestedAt: iso(-180_000), handoffEnded: "expired", handoffWaitingSince: null, handoffExpiresAt: null });
    await until(() => w.busy().length === 1);
    const details = [...w.busy()[0]!.querySelectorAll(".ga-link-detail")];
    expect(details.map((d) => d.textContent)).toEqual(["www.comune.sanmartinobuonalbergo.example.it", "+39 06 1234 5678", email]);
    // A line may break only after a dot, @, / or -.
    expect(details[2]!.innerHTML).toBe(email.replace(/[.@/-]/g, "$&<wbr>"));
    w.person()!.click();
    await until(() => w.button(HO.yes));
    w.button(HO.yes)!.click();
    await until(() => w.$(".ga-handoff:not(.ga-busy) a"));
    // One link, one name: as at the limit, not its site's name nor its address.
    const a = w.$<HTMLAnchorElement>(".ga-handoff:not(.ga-busy) a")!;
    expect(a.getAttribute("href")).toBe(page);
    expect(a.firstChild!.textContent).toBe(IT.contactPage);
    expect(a.textContent).not.toContain("www.");
  });
});

describe("the model's offer answered (1.0.47)", () => {
  it("Yes: the visitor's answer in a row after the whole message (its author line, copy and rating), also after a reload; read out with the wait", async () => {
    const said = "Per questa pratica posso metterti in contatto con l'ufficio.";
    const message = { id: "msg_a", conversationId: "conv_1", role: "assistant", content: said, citations: [], status: "complete", feedback: null, createdAt: iso(-1000), handoffProposed: true };
    const asked = { id: "msg_u1", conversationId: "conv_1", role: "user", content: "Orari dell'anagrafe", citations: [], status: "complete", feedback: null, createdAt: iso(-2000) };
    const s = server({
      // What a reload loads.
      messages: [asked, message],
      runs: [[
        ["message.started", { messageId: "msg_a" }],
        ["message.delta", { messageId: "msg_a", text: said }],
        ["handoff.proposed", { messageId: "msg_a", ...HO, lang: "it" }],
        ["message.completed", { message }],
        ["run.completed", { usage: null }],
      ]],
    });
    let w = tab();
    await until(() => w.$(".ga-suggestion"));
    listen(w);
    w.$<HTMLButtonElement>(".ga-suggestion")!.click();
    await until(() => w.button(HO.yes));
    w.button(HO.yes)!.click();
    await until(() => s.handoffs().length === 1 && !w.card());
    expect(w.$(".ga-msg-assistant .ga-system")!.textContent).toBe(IT.offerYes);
    // Not between the words and their author line: last, after copy and rating.
    const order = () => [...w.$(".ga-msg-assistant")!.children].map((c) => c.className).slice(-3);
    expect(order()).toEqual(["ga-meta", "ga-actions", "ga-system"]);
    // The request's message, then that the visitor waits, in one announcement.
    await until(() => w.said.some((x) => x.includes("Un operatore ti risponderà qui.")));
    await tick(80);
    expect(w.said.filter((x) => x.includes("Un operatore ti risponderà qui."))).toEqual([`Un operatore ti risponderà qui. ${IT.handoffWaiting}. `]);
    s.state.conversation = conv({ handoffRequestedAt: iso(0), handoffWaitingSince: iso(0), handoffExpiresAt: iso(179_000) });
    for (const handle of mounted.splice(0)) handle.destroy();
    document.body.replaceChildren();
    w = tab();
    await until(() => w.$(".ga-msg-assistant .ga-system"));
    expect(w.$(".ga-msg-assistant .ga-system")!.textContent).toBe(IT.offerYes);
    expect(order()).toEqual(["ga-meta", "ga-actions", "ga-system"]);
  });
});

describe("two tabs of one browser, and the pointer that answers (1.0.47)", () => {
  const STORED = { "m-ai-a:wgt_1:conversation": "conv_1" };
  const message = (id: string, role: string, createdAt: string, more: Json = {}): Json => ({ id, conversationId: "conv_1", role, content: "", citations: [], status: "complete", feedback: null, createdAt, ...more });
  const question = message("msg_u", "user", OLD, { content: "Mi serve un certificato" });
  // The card alone (a typed request's): gone by, it leaves its question as a line.
  const offer = message("msg_a", "assistant", iso(-60_000), { handoffProposed: true });
  const taken = () => json({ message: "Un operatore ti risponderà qui.", url: null, requestedAt: iso(-1000), expiresAt: iso(179_000) });
  const waitingNow = () => ({ handoffRequestedAt: iso(-1000), handoffAskedAt: iso(-1000), handoffWaitingSince: iso(-1000), handoffExpiresAt: iso(179_000) });
  /** What the browser tells the other tabs when one keeps an answer (here every tab hears it: harmless for the one that wrote). */
  const KEY = "m-ai-a:wgt_1:offers";
  const answersKept = () => window.dispatchEvent(Object.assign(new Event("storage"), { key: KEY }));
  const line = (w: Tab) => w.$(".ga-msg-assistant .ga-system")?.textContent ?? null;
  /** Two tabs on one conversation with the assistant's offer open; each request for a person answers as `requests` says, in turn. */
  async function twoTabs(requests: (() => Promise<Response>)[]) {
    vi.stubGlobal("localStorage", memoryStorage(STORED));
    let n = 0;
    const s = server({
      conversation: conv(),
      messages: [question, offer],
      route: (path, method) => (path === "/v1/conversations/conv_1/handoff" && method === "POST" ? requests[n++]!() : undefined),
    });
    const a = tab();
    const b = tab();
    await until(() => a.button(HO.yes) && b.button(HO.yes) && s.follows.length >= 2);
    // Two tabs in one document here: no focus in either (happy-dom's ShadowRoot.activeElement throws when it is in the
    // other one's shadow root, where a browser says null). The e2e test runs two real pages.
    for (const w of [a, b])
      try {
        (w.root.activeElement as HTMLElement | null)?.blur();
      } catch {
        /* the focus is in the other one */
      }
    return { s, a, b };
  }
  /** A request held until `release`. */
  const held = () => {
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    return { done, release };
  };

  it("Yes taken in tab A, whose wait reached tab B before A kept the answer: B shows A's line, without a reload", async () => {
    const h = held();
    const { s, a, b } = await twoTabs([() => h.done.then(taken)]);
    a.button(HO.yes)!.click();
    await until(() => s.handoffs().length === 1);
    s.update(waitingNow());
    await until(() => !b.card());
    // B saw the wait before the answer: the offer went by.
    expect(line(b)).toBe(HO.question);
    h.release();
    await until(() => a.$(".ga-handoff"));
    answersKept();
    await tick(80);
    expect({ a: line(a), b: line(b) }).toEqual({ a: IT.offerYes, b: IT.offerYes });
  });

  it("Yes taken in tab A before its wait reached tab B: both show the line", async () => {
    const { s, a, b } = await twoTabs([async () => taken()]);
    a.button(HO.yes)!.click();
    await until(() => a.$(".ga-handoff"));
    answersKept();
    s.update(waitingNow());
    await until(() => !b.card());
    await tick(80);
    expect({ a: line(a), b: line(b) }).toEqual({ a: IT.offerYes, b: IT.offerYes });
  });

  it("No in tab A closes the same offer in tab B with A's line", async () => {
    const { a, b } = await twoTabs([]);
    a.button(HO.no)!.click();
    await until(() => !a.card());
    answersKept();
    await until(() => !b.card());
    expect({ a: line(a), b: line(b) }).toEqual({ a: IT.offerNo, b: IT.offerNo });
  });

  it("the offer gone by because a wait started elsewhere (nothing kept for it): another answer kept leaves its question line", async () => {
    const { s, a, b } = await twoTabs([]);
    s.update(waitingNow());
    await until(() => !a.card() && !b.card());
    localStorage.setItem("m-ai-a:wgt_1:offers", JSON.stringify(["nmsg_old"]));
    answersKept();
    await tick(80);
    expect({ a: line(a), b: line(b) }).toEqual({ a: HO.question, b: HO.question });
  });

  for (const status of [500, 429]) {
    it(`Yes in tab A fails (${status}) after tab B's Yes was taken: A waits as B asked, with B's line and no failure to retry`, async () => {
      const h = held();
      const failed = json({ error: { code: status === 429 ? "rate_limited" : "internal", message: "no" } }, status);
      const { s, a, b } = await twoTabs([() => h.done.then(() => failed), async () => taken()]);
      a.button(HO.yes)!.click();
      await until(() => s.handoffs().length === 1);
      b.button(HO.yes)!.click();
      await until(() => b.$(".ga-handoff"));
      answersKept();
      s.update(waitingNow());
      await until(() => !a.waitBar().hidden);
      // Not even for a moment: an alert put in and taken out is still read out.
      let alerted = false;
      new MutationObserver((records) => (alerted ||= records.some((r) => [...r.addedNodes].some((n) => (n as Element).classList?.contains("ga-banner"))))).observe(a.root, { childList: true, subtree: true });
      h.release();
      await tick(150);
      expect({ aLine: line(a), bLine: line(b), aWaiting: !a.waitBar().hidden, alerted, aPerson: a.person()!.getAttribute("aria-label") }).toEqual({
        aLine: IT.offerYes,
        bLine: IT.offerYes,
        aWaiting: true,
        alerted: false,
        aPerson: IT.handoffRequested,
      });
    });
  }

  it("a control: Yes fails in one tab while nothing waits: the failure shows", async () => {
    const failed = json({ error: { code: "internal", message: "no" } }, 500);
    const { a } = await twoTabs([async () => failed]);
    a.button(HO.yes)!.click();
    await until(() => a.$(".ga-banner"));
    expect(a.$(".ga-banner")!.textContent).toContain(IT.handoffFailed);
  });

  it("Yes fails at once in tab A, then tab B's Yes is taken: A's failure goes once the visitor waits", async () => {
    const failed = json({ error: { code: "internal", message: "no" } }, 500);
    const { s, a, b } = await twoTabs([async () => failed, async () => taken()]);
    a.button(HO.yes)!.click();
    await until(() => a.$(".ga-banner"));
    b.button(HO.yes)!.click();
    await until(() => b.$(".ga-handoff"));
    answersKept();
    s.update(waitingNow());
    await until(() => !a.waitBar().hidden);
    await tick(80);
    expect({ aBanner: a.$(".ga-banner")?.textContent ?? null, aLine: line(a), aPerson: a.person()!.getAttribute("aria-label") }).toEqual({
      aBanner: null,
      aLine: IT.offerYes,
      aPerson: IT.handoffRequested,
    });
  });

  it("No in tab B while tab A's Yes is on its way, then A's is taken: both show Yes, as a reload would", async () => {
    const h = held();
    const { s, a, b } = await twoTabs([() => h.done.then(taken)]);
    a.button(HO.yes)!.click();
    await until(() => s.handoffs().length === 1);
    b.button(HO.no)!.click();
    await until(() => !b.card());
    answersKept();
    await until(() => !a.card());
    // Meanwhile A shows B's answer, until its own is taken.
    expect(line(a)).toBe(IT.offerNo);
    h.release();
    await until(() => a.$(".ga-handoff"));
    answersKept();
    await tick(80);
    expect({ a: line(a), b: line(b), kept: localStorage.getItem(KEY) }).toEqual({ a: IT.offerYes, b: IT.offerYes, kept: JSON.stringify(["ymsg_a"]) });
  });

  describe("one tab, and answers kept by another", () => {
    const keptElsewhere = (answers: string[]) => {
      localStorage.setItem(KEY, JSON.stringify(answers));
      answersKept();
    };
    async function one() {
      vi.stubGlobal("localStorage", memoryStorage(STORED));
      server({ conversation: conv(), messages: [question, offer] });
      const w = tab();
      await until(() => w.button(HO.yes));
      return w;
    }

    it("the card has the focus and another tab answers it: its line, nothing read out, the focus on the input", async () => {
      const w = await one();
      listen(w);
      w.button(HO.yes)!.focus();
      keptElsewhere(["ymsg_a"]);
      await until(() => !w.card());
      await tick(150);
      expect({ line: line(w), said: w.said.filter(Boolean), focus: w.root.activeElement }).toEqual({ line: IT.offerYes, said: [], focus: w.$(".ga-input") });
    });

    it("answered here, then its answer leaves what is kept (newer answers, or none): the line stays", async () => {
      const w = await one();
      w.button(HO.no)!.click();
      await until(() => !w.card());
      keptElsewhere(Array.from({ length: 20 }, (_, i) => `ymsg_x${i}`));
      await tick(50);
      expect(line(w)).toBe(IT.offerNo);
      localStorage.removeItem(KEY);
      answersKept();
      await tick(50);
      expect(line(w)).toBe(IT.offerNo);
    });

    it("another message's answer kept elsewhere leaves the open card open", async () => {
      const w = await one();
      keptElsewhere(["nmsg_other"]);
      await tick(50);
      expect(!!w.button(HO.yes)).toBe(true);
    });

    // A «No» never replaces a «Sì» that was taken: a person was asked.
    async function waitingAfterYes() {
      vi.stubGlobal("localStorage", memoryStorage(STORED));
      const s = server({ conversation: conv(), messages: [question, offer] });
      const w = tab();
      await until(() => w.button(HO.yes) && s.follows.length === 1);
      return { s, w };
    }

    it("this tab's Yes was taken, then another tab keeps No for the same offer: the line stays Yes, and Yes is kept again", async () => {
      const { w } = await waitingAfterYes();
      w.button(HO.yes)!.click();
      await until(() => w.$(".ga-handoff") && !w.waitBar().hidden);
      keptElsewhere(["nmsg_a"]);
      await tick(80);
      expect({ waiting: !w.waitBar().hidden, line: line(w), kept: localStorage.getItem(KEY) }).toEqual({ waiting: true, line: IT.offerYes, kept: JSON.stringify(["ymsg_a"]) });
    });

    it("No pressed here just after another tab kept its taken Yes (its event not here yet): Yes stays kept and shows", async () => {
      const { s, w } = await waitingAfterYes();
      localStorage.setItem(KEY, JSON.stringify(["ymsg_a"]));
      w.button(HO.no)!.click();
      answersKept();
      s.update(waitingNow());
      await until(() => !w.waitBar().hidden);
      await tick(80);
      expect({ kept: localStorage.getItem(KEY), line: line(w) }).toEqual({ kept: JSON.stringify(["ymsg_a"]), line: IT.offerYes });
    });
  });

  // The focus once the card goes: the input after a mouse, the conversation after a finger or a pen (no keyboard opens).
  for (const [pointerType, where] of [["mouse", ".ga-input"], ["touch", ".ga-body"], ["pen", ".ga-body"]] as const) {
    it(`the person button's card answered Yes with a ${pointerType}: the focus goes to ${where === ".ga-input" ? "the input" : "the conversation"}`, async () => {
      const press = (el: Element) => {
        el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, pointerType }));
        el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, composed: true, pointerType }));
        (el as HTMLElement).click();
      };
      const s = server({ conversation: conv(), messages: [question] });
      vi.stubGlobal("localStorage", memoryStorage(STORED));
      const w = tab();
      await until(() => w.person()?.hidden === false && s.follows.length === 1);
      press(w.person()!);
      await until(() => w.button(HO.yes));
      press(w.button(HO.yes)!);
      await until(() => w.$(".ga-handoff"));
      await tick(80);
      expect(w.root.activeElement).toBe(w.$(where));
    });
  }
});
