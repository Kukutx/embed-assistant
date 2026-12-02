// @vitest-environment happy-dom
// The chat UI mounted as the loader mounts it, against a scripted API (no server).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/app.js";

const PAGE = "https://www.comune.example.it/servizi/anagrafe?pratica=123&token=abc";
const OLD = "2025-11-20T10:39:00.000Z";

type Json = Record<string, unknown>;

function config(theme: Json = {}): Json {
  return {
    widgetId: "wgt_1",
    assistant: { name: "Assistente del Comune", greeting: "Buongiorno", suggestions: ["Orari dell'anagrafe"], placeholder: null, disclaimer: "Risposte automatiche." },
    theme: {
      accentColor: "#0066cc",
      mode: "light",
      position: "bottom-right",
      radius: 16,
      links: [
        { label: "Segnala un disservizio", url: "/segnalazione_disservizio", description: null, icon: "alert" },
        { label: "Paga online", url: "https://checkout.pagopa.example/", description: null },
      ],
      ...theme,
    },
    defaultLocale: "it",
    features: { feedback: true, sources: true, history: true },
    protocolVersion: "1",
  };
}

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: "", headers: new Headers(), json: async () => body, blob: async () => new Blob() }) as unknown as Response;

function sse(events: [string, Json][]): Response {
  const enc = new TextEncoder();
  const text = events.map(([type, data], i) => `id: ${i + 1}\nevent: ${type}\ndata: ${JSON.stringify({ seq: i + 1, runId: "run_1", ts: OLD, type, data })}\n\n`).join("");
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(text));
      c.close();
    },
  });
  return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
}

const ANSWER = "### Orari\n\nL'anagrafe è aperta dal lunedì al venerdì [1].";

/** A test's own answer to a request (undefined: the default route). */
type Route = (path: string, method: string) => Response | Promise<Response> | undefined;

/** Routes the widget's requests; records the bodies it sent. */
function api(theme: Json = {}, route?: Route) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const method = init?.method ?? "GET";
    sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const own = route?.(path, method);
    if (own) return own;
    if (path.endsWith("/config")) return json(config(theme));
    if (path === "/v1/sessions") return json({ token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "s", kind: "anonymous", name: null } });
    if (path === "/v1/conversations" && method === "POST") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD });
    if (path === "/v1/conversations/conv_1/runs") {
      const { content } = JSON.parse(String(init!.body)) as { content: string };
      return json({
        run: { id: "run_1", conversationId: "conv_1", status: "running", createdAt: OLD },
        userMessage: { id: "msg_u", conversationId: "conv_1", role: "user", content, citations: [], status: "complete", feedback: null, createdAt: new Date().toISOString() },
      });
    }
    if (path === "/v1/runs/run_1/events") {
      const message = { id: "msg_a", conversationId: "conv_1", role: "assistant", content: ANSWER, citations: [{ index: 1, documentId: "d1", title: "Orari", url: "https://www.comune.example.it/orari", snippet: "" }], status: "complete", feedback: null, createdAt: OLD };
      return sse([
        ["message.started", { messageId: "msg_a" }],
        ["message.delta", { messageId: "msg_a", text: ANSWER }],
        ["message.completed", { message }],
        ["run.completed", { usage: null }],
      ]);
    }
    if (path === "/v1/messages/msg_a/feedback") return json(undefined, 204);
    return json({ error: { code: "not_found", message: "no" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return sent;
}

async function until(test: () => unknown, ms = 3000) {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function mount(preset: string | undefined, theme: Json = {}, route?: Route) {
  const sent = api(theme, route);
  const host = document.createElement("div");
  host.setAttribute("data-embed-assistant", "");
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: "open" });
  const events: [string, unknown][] = [];
  const handle = window.__embedAssistantMount!({
    options: { widgetId: "wgt_1", apiBase: "https://api.example", locale: "it", preset, launcher: false, open: false, pageContext: true },
    root,
    host,
    launcher: null,
    emit: (e, d) => void events.push([e, d]),
    initial: { context: {}, identify: null },
    tools: new Map(),
  });
  const $ = <T extends Element = HTMLElement>(s: string) => root.querySelector<T>(s);
  const $$ = (s: string) => [...root.querySelectorAll<HTMLElement>(s)];
  return { host, root, handle, events, sent, $, $$ };
}

async function ask(w: ReturnType<typeof mount>) {
  w.handle.open();
  await until(() => w.$(".ea-suggestion"));
  w.$<HTMLButtonElement>(".ea-suggestion")!.click();
  await until(() => w.$(".ea-msg-assistant .ea-actions"));
}

const clock = (iso: string, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("it", opts).format(new Date(iso));

beforeEach(() => {
  try {
    window.localStorage.clear();
  } catch {
    /* no storage in this environment: the widget keeps state in memory */
  }
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(PAGE);
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("variants", () => {
  it("institutional: sections, text feedback, name and time over messages", async () => {
    const w = mount("institutional");
    await ask(w);
    expect(w.host.getAttribute("data-ea-feedback")).toBe("text");
    // Feedback as text, updated in place.
    const rate = w.$(".ea-rate")!;
    expect(rate.textContent).toContain("La risposta è stata utile?");
    const yes = w.$$(".ea-rate-btn").find((b) => b.textContent === "Sì")!;
    yes.focus();
    yes.click();
    expect(yes.getAttribute("aria-pressed")).toBe("true");
    expect(rate.textContent).toContain("Grazie per la valutazione.");
    await until(() => w.events.some(([e]) => e === "feedback"));
    expect(w.events.find(([e]) => e === "feedback")![1]).toEqual({ conversationId: "conv_1", messageId: "msg_a", rating: "up" });
    expect(w.root.activeElement).toBe(yes);
    // Meta line: "Tu · 11:39" today, with the date on other days.
    const [user, bot] = w.$$(".ea-meta");
    expect(user!.querySelector("b")!.textContent).toBe("Tu");
    expect(user!.querySelector("time")!.textContent).toBe(clock(user!.querySelector("time")!.getAttribute("datetime")!, { hour: "2-digit", minute: "2-digit" }));
    expect(bot!.querySelector("b")!.textContent).toBe("Assistente del Comune");
    expect(bot!.querySelector("time")!.getAttribute("datetime")).toBe(OLD);
    expect(bot!.querySelector("time")!.textContent).toBe(clock(OLD, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }));
  });

  it("institutional start screen: section headings and link rows", async () => {
    const w = mount("institutional");
    w.handle.open();
    await until(() => w.$(".ea-links"));
    expect(w.$$(".ea-section-title").map((e) => e.textContent)).toEqual(["Domande frequenti", "Servizi online"]);
    expect(w.$$(".ea-section-title").every((e) => e.tagName === "H3")).toBe(true);
  });

  it("default: icons, no meta line, speaker names for screen readers", async () => {
    const w = mount(undefined);
    await ask(w);
    expect(w.$$(".ea-section-title")).toHaveLength(0);
    expect(w.$(".ea-rate")).toBeNull();
    expect(w.$$(".ea-actions .ea-icon-btn[aria-pressed]")).toHaveLength(2);
    expect(w.$(".ea-meta")).toBeNull();
    expect(w.$$(".ea-msg .ea-sr").map((e) => e.textContent)).toEqual(["Tu:", "Assistente del Comune:"]);
  });

  it("saved theme settings win over a preset that says otherwise", async () => {
    const w = mount("institutional", { feedbackStyle: "icons", messageMeta: "none", sections: false });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(w.$$(".ea-section-title")).toHaveLength(0);
    await ask(w);
    expect(w.$(".ea-rate")).toBeNull();
    expect(w.$$(".ea-actions .ea-icon-btn[aria-pressed]")).toHaveLength(2);
    expect(w.$(".ea-meta")).toBeNull();
  });

  it("theme settings override the preset", async () => {
    const w = mount(undefined, { feedbackStyle: "text", messageMeta: "name-time", sections: true, suggestionsTitle: "Le domande più richieste", subtitle: "Comune di Esempio" });
    await ask(w);
    expect(w.$(".ea-rate")).not.toBeNull();
    expect(w.$$(".ea-meta")).toHaveLength(2);
    expect(w.$(".ea-subtitle")!.textContent).toBe("Comune di Esempio");
    w.$$<HTMLButtonElement>("[role=menuitem]").find((b) => b.textContent === "Nuova conversazione" || b.textContent?.includes("Nuova"))!.click();
    await until(() => w.$(".ea-section-title"));
    expect(w.$(".ea-section-title")!.textContent).toBe("Le domande più richieste");
    expect(w.events.some(([e]) => e === "reset")).toBe(true);
  });
});

describe("answers", () => {
  it("map headings under the panel title and send the page without its query string", async () => {
    const w = mount(undefined);
    await ask(w);
    expect(w.$(".ea-header h2")!.textContent).toBe("Assistente del Comune");
    expect(w.$(".ea-msg-assistant .ea-content h3")!.textContent).toBe("Orari");
    const run = w.sent.find((r) => r.path.endsWith("/runs"))!;
    expect((run.body as { context: { url: string } }).context.url).toBe("https://www.comune.example.it/servizi/anagrafe");
  });

  it("personal data the server masked shows in the widget's language", async () => {
    const masked = "Il mio codice fiscale è [tax id], la mia email [email]";
    const w = mount(undefined, {}, (path) =>
      path === "/v1/conversations/conv_1/runs"
        ? json({
            run: { id: "run_1", conversationId: "conv_1", status: "running", createdAt: OLD },
            userMessage: { id: "msg_u", conversationId: "conv_1", role: "user", content: masked, citations: [], status: "complete", feedback: null, createdAt: OLD },
          })
        : undefined,
    );
    await ask(w);
    expect(w.$(".ea-msg-user .ea-bubble")!.textContent).toBe("Il mio codice fiscale è [dato oscurato], la mia email [dato oscurato]");
  });
});

describe("links", () => {
  it("same site in this tab with a chevron, other sites in a new tab, announced", async () => {
    const w = mount(undefined);
    w.handle.open();
    await until(() => w.$(".ea-links"));
    const [own, other] = w.$$(".ea-link-card") as HTMLAnchorElement[];
    expect(own!.getAttribute("href")).toBe("https://www.comune.example.it/segnalazione_disservizio");
    expect(own!.hasAttribute("target")).toBe(false);
    expect(own!.querySelector("svg.ea-dir")).not.toBeNull();
    expect(other!.target).toBe("_blank");
    expect(other!.rel).toBe("noopener noreferrer");
    expect(other!.querySelector(".ea-sr")!.textContent).toBe(" (si apre in una nuova scheda)");
    // A leading icon: the configured one, else the generic link icon.
    expect(own!.firstElementChild!.tagName.toLowerCase()).toBe("svg");
    expect(other!.firstElementChild!.tagName.toLowerCase()).toBe("svg");
  });
});

/** The config with the help center tabs (Home, Messages, Help). */
const helpConfig = () => json({ ...config(), features: { feedback: true, sources: true, history: true, helpCenter: true } });
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

describe("focus", () => {
  it("a desktop open focuses the input", async () => {
    const w = mount(undefined);
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    await tick();
    expect(w.root.activeElement).toBe(w.$(".ea-input"));
  });

  it("with the help center, a desktop open focuses Home's search box, not the hidden input", async () => {
    const w = mount(undefined, {}, (path) => (path.endsWith("/config") ? helpConfig() : undefined));
    w.handle.open();
    await until(() => w.$(".ea-ask"));
    await tick();
    expect(w.root.activeElement).toBe(w.$(".ea-search-input"));
  });

  it("identify() empties the chat and leaves focus where it is", async () => {
    const w = mount(undefined);
    await ask(w);
    const close = w.$<HTMLButtonElement>("[data-role=close]")!;
    close.focus();
    w.handle.identify(() => "user-token");
    expect(w.$(".ea-msg")).toBeNull();
    expect(w.root.activeElement).toBe(close);
  });
});

describe("views", () => {
  it("a message the person did not get comes back in the box, with the send button on", async () => {
    const w = mount(undefined, {}, (path, method) => {
      // A person took over: the question goes to them, and that fails.
      if (path === "/v1/conversations/conv_1/runs") return json({ error: { code: "conflict", message: "human mode", details: { mode: "human" } } }, 409);
      if (path === "/v1/conversations/conv_1" && method === "GET") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, mode: "human", agentName: "Maria Rossi" });
      if (path === "/v1/conversations/conv_1/messages" && method === "POST") return json({ error: { code: "internal_error", message: "x" } }, 500);
      return undefined;
    });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-banner"));
    expect(w.$<HTMLTextAreaElement>(".ea-input")!.value).toBe("Orari dell'anagrafe");
    expect(w.$<HTMLButtonElement>(".ea-send")!.disabled).toBe(false);
  });

  it("Help tab: an older load that fails late shows no error in the newer view", async () => {
    let calls = 0;
    let fail = () => {};
    const w = mount(undefined, {}, (path) => {
      if (path.endsWith("/config")) return helpConfig();
      if (path === "/v1/help/collections") {
        if (++calls === 1) return new Promise<Response>((r) => (fail = () => r(json({ error: { code: "internal_error", message: "x" } }, 500))));
        return json({ items: [{ id: "col_1", name: "Anagrafe", articleCount: 1 }] });
      }
      if (path === "/v1/help/articles") return json({ items: [{ id: "art_1", collectionId: "col_1", title: "Carta d'identità", url: null, date: null, snippet: "" }], nextCursor: null });
      return undefined;
    });
    w.handle.open();
    await until(() => w.$(".ea-ask"));
    w.$$(".ea-tab")[2]!.click();
    await until(() => calls === 1);
    // The help center opened again from the page: a new state, a new load.
    w.handle.showHelp();
    await until(() => w.$(".ea-help-row"));
    fail();
    await tick();
    expect(w.$(".ea-banner")).toBeNull();
    expect(w.$(".ea-help-row")!.textContent).toContain("Carta d'identità");
  });

  it("the conversation list loads with the centred dots of the other views", async () => {
    const w = mount(undefined, {}, (path, method) => (path === "/v1/conversations" && method === "GET" ? new Promise<Response>(() => {}) : undefined));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$$("[role=menuitem]")[1]!.click();
    await until(() => w.$(".ea-body .ea-dots"));
    expect(w.$(".ea-body > .ea-status")!.classList.contains("ea-loading")).toBe(true);
  });
});
