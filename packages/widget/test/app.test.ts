// @vitest-environment happy-dom
// The chat UI mounted as the loader mounts it, against a scripted API (no server).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/app.js";
import { languageFile } from "./language-files.js";
import { IDENTIFY_GRACE_MS } from "../src/client.js";
import { personPlaceholder } from "../src/composer.js";
import { I } from "../src/dom.js";
import { STRINGS, type Locale } from "../src/i18n/index.js";
import { STYLES } from "../src/styles.js";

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
type Route = (path: string, method: string, body?: unknown, init?: RequestInit) => Response | Promise<Response> | undefined;

/** Routes the widget's requests; records the bodies it sent. A request already stopped is not sent (as in browsers). */
function api(theme: Json = {}, route?: Route) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const path = new URL(url).pathname;
    const method = init?.method ?? "GET";
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method, path, body });
    const own = route?.(path, method, body, init) ?? languageFile(path);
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

/** Every widget mounted by the running test: removed after it, so none of them sends anything during the next tests. */
const mounted: { destroy(): void }[] = [];

/** `opts`: embed options over the defaults; `withLauncher`: a launcher button, as the loader adds one. */
function mount(preset: string | undefined, theme: Json = {}, route?: Route, opts: Json & { withLauncher?: boolean; prefetched?: [string, unknown] } = {}) {
  const sent = api(theme, route);
  const host = document.createElement("div");
  host.setAttribute("data-embed-assistant", "");
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: "open" });
  const events: [string, unknown][] = [];
  const { withLauncher, prefetched, ...own } = opts;
  const handle = window.__embedAssistantMount!({
    options: { widgetId: "wgt_1", apiBase: "https://api.example", locale: "it", preset, launcher: false, open: false, pageContext: true, ...own } as never,
    root,
    host,
    launcher: withLauncher ? root.appendChild(Object.assign(document.createElement("button"), { className: "ea-launcher" })) : null,
    emit: (e, d) => void events.push([e, d]),
    initial: { context: {}, identify: null },
    tools: new Map(),
    strings: prefetched,
  });
  const $ = <T extends Element = HTMLElement>(s: string) => root.querySelector<T>(s);
  const $$ = (s: string) => [...root.querySelectorAll<HTMLElement>(s)];
  mounted.push(handle);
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
  for (const handle of mounted.splice(0)) handle.destroy();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("header icon", () => {
  it("shows the image from the config, and the built-in icon on the coloured tile when it cannot be loaded", async () => {
    const w = mount(undefined, { icon: "chat", iconUrl: "https://api.example/v1/widgets/wgt_1/logo?v=abc" });
    w.handle.open();
    await until(() => w.$(".ea-avatar img"));
    const avatar = w.$(".ea-avatar")!;
    expect(avatar.classList.contains("ea-avatar-img")).toBe(true);
    w.$(".ea-avatar img")!.dispatchEvent(new Event("error"));
    expect(avatar.classList.contains("ea-avatar-img")).toBe(false);
    expect(avatar.querySelector("img")).toBeNull();
    expect(avatar.querySelector("svg")!.getAttribute("width")).toBe("18");
  });
});

describe("variants", () => {
  it("institutional: sections, text feedback, name and time under messages", async () => {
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
    // Meta line under each message: "Tu · 11:39" today, with the date on other days.
    const [user, bot] = w.$$(".ea-meta");
    expect(user!.previousElementSibling!.className).toBe("ea-bubble");
    expect(user!.querySelector("b")!.textContent).toBe("Tu");
    expect(user!.querySelector("time")!.textContent).toBe(clock(user!.querySelector("time")!.getAttribute("datetime")!, { hour: "2-digit", minute: "2-digit" }));
    expect(bot!.querySelector("b")!.textContent).toBe("Assistente del Comune");
    expect(bot!.previousElementSibling!.className).toBe("ea-content"); // the answer's line is under it, as in every preset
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

  it("default: icons, only the answer's line under it, speaker names read out first", async () => {
    const w = mount(undefined);
    await ask(w);
    expect(w.$$(".ea-section-title")).toHaveLength(0);
    expect(w.$(".ea-rate")).toBeNull();
    expect(w.$$(".ea-actions .ea-icon-btn[aria-pressed]")).toHaveLength(2);
    // Under each message: the visitor's time only, the assistant's name, tag and time.
    expect(w.$$(".ea-meta").map((e) => e.previousElementSibling!.className)).toEqual(["ea-bubble", "ea-content"]);
    expect(w.$(".ea-msg-user .ea-meta b")).toBeNull();
    expect(w.$(".ea-msg-user .ea-meta time")).not.toBeNull();
    expect(w.$$(".ea-msg > .ea-sr").map((e) => e.textContent)).toEqual(["Tu:", "Assistente del Comune:"]);
  });

  it("saved theme settings win over a preset that says otherwise", async () => {
    const w = mount("institutional", { feedbackStyle: "icons", messageMeta: "none", sections: false });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(w.$$(".ea-section-title")).toHaveLength(0);
    await ask(w);
    expect(w.$(".ea-rate")).toBeNull();
    expect(w.$$(".ea-actions .ea-icon-btn[aria-pressed]")).toHaveLength(2);
    expect(w.$$(".ea-meta").map((e) => e.previousElementSibling!.className)).toEqual(["ea-bubble", "ea-content"]); // under each message
    expect(w.$(".ea-msg-user .ea-meta b")).toBeNull(); // the visitor's time only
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

  it("the input names the person answering in full, or the team when the name is long", async () => {
    const t = STRINGS.it;
    expect(personPlaceholder(t, "Maria Rossi")).toBe("Scrivi a Maria Rossi…");
    expect(personPlaceholder(t, " Operatore ")).toBe("Scrivi a Operatore…");
    expect(personPlaceholder(t, "Ufficio  Tributi")).toBe("Scrivi a Ufficio Tributi…");
    expect(personPlaceholder(t, "x".repeat(20))).toBe(`Scrivi a ${"x".repeat(20)}…`);
    expect(personPlaceholder(t, "Ufficio Relazioni con il Pubblico")).toBe("Scrivi all'operatore…");
    expect(personPlaceholder(STRINGS.en, "Support team")).toBe("Message Support team…");
    expect(personPlaceholder(STRINGS.en, "Customer Relations Office")).toBe("Write to the support team…");

    const w = mount(undefined, {}, (path, method) => {
      if (path === "/v1/conversations/conv_1/runs") return json({ error: { code: "conflict", message: "human mode", details: { mode: "human" } } }, 409);
      if (path === "/v1/conversations/conv_1" && method === "GET") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, mode: "human", agentName: "Ufficio Relazioni con il Pubblico" });
      return undefined;
    });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    const input = w.$<HTMLTextAreaElement>(".ea-input")!;
    await until(() => input.placeholder === "Scrivi all'operatore…");
    expect(input.getAttribute("aria-label")).toBe("Scrivi all'operatore…");
    expect(w.$(".ea-subtitle")!.textContent).toBe("Ti risponde Ufficio Relazioni con il Pubblico");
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

/** A widget for signed-in users only; sessions are answered as the server answers them. */
const signedIn =
  (extra: Json = {}): Route =>
  (path, method, body) => {
    if (path.endsWith("/config")) return json({ ...config(), access: "signed-in", signInUrl: "https://www.comune.example.it/area-personale", signInMessage: null, ...extra });
    if (path === "/v1/sessions" && method === "POST") {
      if (!(body as { userToken?: string }).userToken) return json({ error: { code: "sign_in_required", message: "sign in" } }, 403);
      return json({ token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject: { id: "user:1", kind: "user", name: "Maria" } });
    }
    return undefined;
  };
const sessions = (w: ReturnType<typeof mount>) => w.sent.filter((r) => r.path === "/v1/sessions");

it("a widget removed stops listening to the page", () => {
  const add = vi.spyOn(globalThis, "addEventListener");
  const w = mount(undefined);
  const signal = (add.mock.calls.find(([t]) => t === "pagehide")?.[2] as AddEventListenerOptions).signal!;
  expect(signal.aborted).toBe(false);
  w.handle.destroy();
  expect(signal.aborted).toBe(true);
});

describe("signed-in users only", () => {
  it("anonymous visitors see the sign-in screen, with no input and no session request", async () => {
    const w = mount(undefined, {}, signedIn());
    w.handle.open();
    await until(() => w.$(".ea-signin"));
    expect(w.$(".ea-signin-text")!.textContent).toBe("Per usare l'assistente accedi al sito.");
    const button = w.$<HTMLAnchorElement>(".ea-signin-btn")!;
    expect(button.textContent).toBe("Accedi");
    expect(button.getAttribute("href")).toBe("https://www.comune.example.it/area-personale");
    expect(button.hasAttribute("target")).toBe(false);
    expect(button.getAttribute("aria-describedby")).toBe("ea-signin-text");
    expect(w.$(".ea-footer")!.hidden).toBe(true);
    expect(w.$("[aria-haspopup=menu]")!.hidden).toBe(true);
    expect(w.$("[data-role=back]")!.hidden).toBe(true);
    expect(w.$(".ea-header h2")!.textContent).toBe("Assistente del Comune");
    await tick();
    expect(w.root.activeElement).toBe(button);
    // A question from the page asks nothing either.
    w.handle.ask("Orari dell'anagrafe");
    await tick(100);
    expect(w.$(".ea-signin")).not.toBeNull();
    // Only the settings and the interface texts (a file next to the chat UI), nothing of the API.
    expect(w.sent.filter((r) => r.method !== "GET" || (r.path !== "/v1/widgets/wgt_1/config" && !r.path.startsWith("/widget/i18n/")))).toEqual([]);
  });

  it("without a sign-in page: only the text, in the site's own words", async () => {
    const w = mount(undefined, {}, signedIn({ signInUrl: null, signInMessage: "Il servizio è riservato a chi ha effettuato l'accesso con SPID o CIE." }));
    w.handle.open();
    await until(() => w.$(".ea-signin"));
    expect(w.$(".ea-signin-text")!.textContent).toBe("Il servizio è riservato a chi ha effettuato l'accesso con SPID o CIE.");
    expect(w.$(".ea-signin a")).toBeNull();
    expect(sessions(w)).toEqual([]);
  });

  it("identify() opens the chat; signing out brings the sign-in screen back", async () => {
    const w = mount(undefined, {}, signedIn());
    w.handle.open();
    await until(() => w.$(".ea-signin"));
    w.handle.identify(() => "user-token");
    await until(() => w.$(".ea-suggestion"));
    expect(w.$(".ea-signin")).toBeNull();
    expect(w.$(".ea-footer")!.hidden).toBe(false);
    expect(sessions(w)).toHaveLength(1);
    expect(sessions(w)[0]!.body).toMatchObject({ widgetId: "wgt_1", userToken: "user-token" });
    expect(sessions(w)[0]!.body).not.toHaveProperty("anonymousId");
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-msg-assistant .ea-actions"));

    w.handle.identify(null);
    await until(() => w.$(".ea-signin"));
    expect(w.$(".ea-msg")).toBeNull();
    expect(w.$(".ea-footer")!.hidden).toBe(true);
    expect(sessions(w)).toHaveLength(1);
  });

  it("a page whose user is signed out (the token function returns null) stays on the sign-in screen", async () => {
    const w = mount(undefined, {}, signedIn());
    w.handle.identify(() => null);
    w.handle.open();
    await until(() => w.$(".ea-signin"));
    expect(sessions(w)).toEqual([]);
  });

  it("a refusal from the server, after the settings changed, shows the sign-in screen and keeps the question", async () => {
    const w = mount(undefined, {}, (path) => (path === "/v1/sessions" ? json({ error: { code: "sign_in_required", message: "sign in" } }, 403) : undefined));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-signin"));
    expect(w.$(".ea-msg")).toBeNull();
    expect(w.$<HTMLTextAreaElement>(".ea-input")!.value).toBe("Orari dell'anagrafe");
    expect(sessions(w)).toHaveLength(1);
    expect(w.events.some(([e]) => e === "error")).toBe(false);
  });

  const refused = () => json({ error: { code: "sign_in_required", message: "sign in" } }, 403);

  it("an answer's stream refused after the settings changed: the sign-in screen, no error, no retry", async () => {
    const w = mount(undefined, {}, (path) => (path === "/v1/runs/run_1/events" ? refused() : undefined));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-signin"));
    await tick(100);
    expect(w.sent.filter((r) => r.path === "/v1/runs/run_1/events")).toHaveLength(1);
    expect(w.$(".ea-banner")).toBeNull();
    expect(w.$<HTMLTextAreaElement>(".ea-input")!.value).toBe("Orari dell'anagrafe");
    expect(w.events.some(([e]) => e === "error")).toBe(false);
  });

  it("focus on the input moves to the sign-in screen that hides it, not back to the page", async () => {
    const w = mount(undefined, {}, (path) => (path === "/v1/sessions" ? refused() : undefined));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    const input = w.$<HTMLTextAreaElement>(".ea-input")!;
    input.focus();
    input.value = "Orari?";
    input.dispatchEvent(new Event("input"));
    w.$<HTMLButtonElement>(".ea-send")!.click();
    await until(() => w.$(".ea-signin"));
    expect(w.root.activeElement).toBe(w.$(".ea-signin-text"));
  });

  it("any other view refused for the same reason shows the sign-in screen, not an error", async () => {
    const w = mount(undefined, {}, (path, method) => (path === "/v1/conversations" && method === "GET" ? refused() : undefined));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$$("[role=menuitem]")[1]!.click();
    await until(() => w.$(".ea-signin"));
    await tick(100);
    expect(w.$(".ea-signin")).not.toBeNull();
    expect(w.$(".ea-banner")).toBeNull();
  });
});

/** A Storage in memory, so a test can set what an earlier page kept. */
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

/** A conversation's event stream (a person joining, their replies). */
function conversationEvents(events: [string, Json][]): Response {
  const text = events.map(([type, data], i) => `id: ${i + 1}\ndata: ${JSON.stringify({ id: i + 1, conversationId: "conv_1", ts: OLD, type, data })}\n\n`).join("");
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });
  return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
}

const IT = STRINGS.it;
/** The pointer moving onto an element (the event bubbles, as in browsers). */
const hover = (e: Element) => e.dispatchEvent(new Event("pointerover", { bubbles: true }));
const itNumber = (n: number) => new Intl.NumberFormat("it").format(n);

describe("language and direction", () => {
  afterEach(() => {
    document.documentElement.lang = "";
    document.documentElement.dir = "";
  });

  /** The widget's own labels on Home (section headings, privacy link) and the chat's description read out (AI assistant). */
  const labels = (w: ReturnType<typeof mount>) => ({
    sections: w.$$(".ea-section-title").map((e) => e.textContent),
    privacy: w.$(".ea-disclaimer a")!.textContent,
    ai: w.$("#ea-ai")!.textContent,
  });
  const labelsIn = (lang: string) => {
    const t = STRINGS[lang.toLowerCase().split(/[-_]/)[0] as Locale] ?? STRINGS.en;
    return { sections: [t.faqTitle, t.servicesTitle], privacy: expect.stringContaining(t.privacy), ai: t.aiAssistant };
  };
  const PRIVACY = { privacyUrl: "https://comune.example.it/privacy" };
  const lastRun = (w: ReturnType<typeof mount>) => w.sent.filter((r) => r.path === "/v1/conversations/conv_1/runs").at(-1)!;

  it("the widget's default language comes before the page's (the console's texts are in it): labels, session, questions", async () => {
    document.documentElement.lang = "en";
    const w = mount("institutional", PRIVACY, undefined, { locale: undefined });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(labels(w)).toEqual(labelsIn("it"));
    await ask(w);
    expect(sessions(w).at(-1)!.body).toMatchObject({ locale: "it" });
    expect(lastRun(w).body).toMatchObject({ context: { locale: "it" } });
  });

  it("data-locale comes before the widget's default and the page's language", async () => {
    document.documentElement.lang = "en";
    const w = mount("institutional", PRIVACY, undefined, { locale: "de" });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(labels(w)).toEqual(labelsIn("de"));
    await ask(w);
    expect(lastRun(w).body).toMatchObject({ context: { locale: "de" } });
  });

  it("no default language on the widget: the page's language, then the browser's", async () => {
    const noDefault: Route = (path) => (path.endsWith("/config") ? json({ ...config(PRIVACY), defaultLocale: null }) : undefined);
    document.documentElement.lang = "de-DE";
    const w = mount("institutional", PRIVACY, noDefault, { locale: undefined });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(labels(w)).toEqual(labelsIn("de"));
    await ask(w);
    expect(lastRun(w).body).toMatchObject({ context: { locale: "de-DE" } });
    w.handle.destroy();
    document.documentElement.lang = "";
    const b = mount("institutional", PRIVACY, noDefault, { locale: undefined });
    b.handle.open();
    await until(() => b.$(".ea-suggestion"));
    expect(labels(b)).toEqual(labelsIn(navigator.language));
  });

  it("a right-to-left language turns the panel, even when its texts fall back to another language", async () => {
    const w = mount(undefined, {}, undefined, { locale: "ar" });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(w.$(".ea-panel")!.dir).toBe("rtl");
    expect(sessions(w)).toEqual([]);
  });

  it("the page's own texts for a language the widget does not ship: the AI notice keeps the language of its texts", async () => {
    const w = mount(undefined, {}, undefined, { locale: "ar", strings: { newChat: "محادثة جديدة" } });
    await ask(w);
    expect(w.$(".ea-panel")!.lang).toBe("ar");
    // Read with the voice of the language they are written in, not as Arabic.
    expect(w.$("#ea-ai")!.textContent).toBe(IT.aiAssistant);
    expect(w.$("#ea-ai")!.lang).toBe("it");
    const tag = w.$(".ea-msg-assistant .ea-meta .ea-ai")!;
    expect(tag.textContent).toBe(IT.aiTag + IT.aiAssistant);
    expect(tag.lang).toBe("it");
    // A shipped language: the same as the panel.
    const b = mount(undefined, {}, undefined, { locale: "de" });
    await ask(b);
    expect([b.$(".ea-panel")!.lang, b.$("#ea-ai")!.lang, b.$(".ea-msg-assistant .ea-ai")!.lang]).toEqual(["de", "de", "de"]);
  });

  it("with no language named anywhere, the page's own direction", async () => {
    document.documentElement.dir = "rtl";
    const w = mount(undefined, {}, undefined, { locale: undefined });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(w.$(".ea-panel")!.dir).toBe("rtl");
  });
});

describe("texts in more than one language (1.0.43)", () => {
  afterEach(() => {
    document.documentElement.lang = "";
  });
  /** Main texts in Italian, an English version of the assistant's and the widget's texts. */
  const VERSIONS = {
    mainLocale: "it",
    texts: {
      en: {
        name: "Town assistant",
        greeting: "Good morning",
        suggestions: ["Registry office hours"],
        links: [{ label: "Report a problem", url: "/report", description: null }],
      },
    },
    languages: { it: { name: "Italiano" }, en: { name: "English" } },
  };
  const versions =
    (extra: Json = {}): Route =>
    (path) =>
      path.endsWith("/config") ? json({ ...config(), ...VERSIONS, ...extra }) : undefined;
  const radios = (w: ReturnType<typeof mount>) => w.$$("[role=menuitemradio]");
  const menu = (w: ReturnType<typeof mount>) => w.$<HTMLButtonElement>("[aria-haspopup=menu]")!;
  const greeting = (w: ReturnType<typeof mount>) => w.$(".ea-welcome h2")?.textContent;
  const placeholder = (w: ReturnType<typeof mount>) => w.$<HTMLTextAreaElement>(".ea-input")!.placeholder;
  const lastRun = (w: ReturnType<typeof mount>) => w.sent.filter((r) => r.path === "/v1/conversations/conv_1/runs").at(-1)!;
  const languageFiles = (w: ReturnType<typeof mount>) => w.sent.filter((r) => r.path.startsWith("/widget/i18n/")).map((r) => r.path);

  it("no choice without versions: the menu has no languages", async () => {
    document.documentElement.lang = "en";
    // A server of 1.0.43 (the main language alone) and an older one (no language fields).
    for (const route of [versions({ texts: {}, languages: { it: { name: "Italiano" } } }), undefined]) {
      const w = mount(undefined, {}, route, { locale: undefined });
      w.handle.open();
      await until(() => w.$(".ea-suggestion"));
      menu(w).click();
      expect(w.$$("[role=menuitem]").length).toBeGreaterThan(0);
      expect(radios(w)).toEqual([]);
      expect(w.$(".ea-menu-group")!.hidden).toBe(true);
      // The widget's language first, as before: the main texts and the interface in it.
      expect(greeting(w)).toBe("Buongiorno");
      expect(placeholder(w)).toBe(IT.placeholder);
      w.handle.destroy();
    }
  });

  it("an English page gets the English version and interface; the menu names each language in its own words", async () => {
    document.documentElement.lang = "en";
    const w = mount(undefined, {}, versions(), { locale: undefined });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(greeting(w)).toBe("Good morning");
    expect(w.$$(".ea-suggestion").map((e) => e.textContent)).toEqual(["Registry office hours"]);
    expect(w.$$(".ea-link-card b").map((e) => e.textContent)).toEqual(["Report a problem"]);
    expect(w.$(".ea-header h2")!.textContent).toBe("Town assistant");
    expect(placeholder(w)).toBe(STRINGS.en.placeholder);
    expect(w.$(".ea-panel")!.lang).toBe("en");
    // The disclaimer has no English version: the main one.
    expect(w.$(".ea-disclaimer")!.textContent).toContain("Risposte automatiche.");
    menu(w).click();
    expect(w.$("[role=group]")!.getAttribute("aria-label")).toBe("Language");
    expect(w.$(".ea-menu-label")!.textContent).toBe("Language");
    expect(radios(w).map((b) => [b.textContent, b.lang, b.getAttribute("aria-checked")])).toEqual([
      ["Italiano", "it", "false"],
      ["English", "en", "true"],
    ]);
  });

  it("the page's own wording for its data-locale: once the visitor chooses another language, the panel names that one", async () => {
    const w = mount(undefined, {}, versions(), { locale: "en", strings: { newChat: "Start over" } });
    w.handle.open();
    await until(() => greeting(w) === "Good morning");
    expect(w.$(".ea-panel")!.lang).toBe("en");
    menu(w).click();
    radios(w)[0]!.click();
    await until(() => greeting(w) === "Buongiorno");
    expect(w.$(".ea-panel")!.lang).toBe("it");
  });

  it("choosing Italiano switches the interface and the texts, is kept for the next page, and goes with every question", async () => {
    document.documentElement.lang = "en";
    const w = mount(undefined, {}, versions(), { locale: undefined });
    w.handle.open();
    await until(() => greeting(w) === "Good morning");
    menu(w).click();
    radios(w)[0]!.click();
    await until(() => greeting(w) === "Buongiorno");
    expect(placeholder(w)).toBe(IT.placeholder);
    expect(w.$(".ea-panel")!.lang).toBe("it");
    expect(w.$$(".ea-suggestion").map((e) => e.textContent)).toEqual(["Orari dell'anagrafe"]);
    expect(menu(w).getAttribute("aria-expanded")).toBe("false");
    expect(w.root.activeElement).toBe(menu(w));
    expect(window.localStorage.getItem("embed-assistant:wgt_1:lang")).toBe("it");
    menu(w).click();
    expect(radios(w).map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    // The visitor's choice goes with the question, over the page's own language.
    w.handle.setContext({ locale: "en-GB" });
    await ask(w);
    expect(lastRun(w).body).toMatchObject({ context: { locale: "it" } });
    expect(w.sent.filter((r) => r.path === "/v1/sessions").at(-1)!.body).toMatchObject({ locale: "it" });
    // The next page.
    w.handle.destroy();
    const again = mount(undefined, {}, versions(), { locale: undefined });
    again.handle.open();
    await until(() => again.$(".ea-suggestion"));
    expect(greeting(again)).toBe("Buongiorno");
  });

  it("the next visitor gets the page's language again, not the previous visitor's choice", async () => {
    document.documentElement.lang = "en";
    const w = mount(undefined, {}, versions(), { locale: undefined });
    w.handle.identify(() => "user-token");
    w.handle.open();
    await until(() => greeting(w) === "Good morning");
    menu(w).click();
    radios(w)[0]!.click();
    await until(() => greeting(w) === "Buongiorno");
    // Signed out: someone else may use the widget now, without a reload.
    w.handle.identify(null);
    await until(() => greeting(w) === "Good morning");
    expect(placeholder(w)).toBe(STRINGS.en.placeholder);
    expect(w.$(".ea-panel")!.lang).toBe("en");
    expect(window.localStorage.getItem("embed-assistant:wgt_1:lang")).toBeNull();
  });

  it("a conversation on screen stays as it is when the language changes", async () => {
    const w = mount(undefined, {}, versions(), { locale: "it" });
    await ask(w);
    const before = w.$$(".ea-msg").map((m) => m.textContent);
    menu(w).click();
    radios(w)[1]!.click();
    await until(() => placeholder(w) === STRINGS.en.placeholder);
    expect(w.$$(".ea-msg").map((m) => m.textContent)).toEqual(before);
    expect(w.$(".ea-panel")!.lang).toBe("en");
  });

  it("a choice kept from before that is no longer offered is ignored", async () => {
    window.localStorage.setItem("embed-assistant:wgt_1:lang", "fr");
    document.documentElement.lang = "en";
    const w = mount(undefined, {}, versions(), { locale: undefined });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(greeting(w)).toBe("Good morning");
    expect(languageFiles(w)).not.toContain("/widget/i18n/fr.json");
  });

  it("the languages by keyboard, with the rest of the menu", async () => {
    const w = mount(undefined, {}, versions(), { locale: "it" });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    menu(w).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(w.root.activeElement).toBe(radios(w)[1]);
    w.$(".ea-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(w.root.activeElement).toBe(radios(w)[0]);
    w.$(".ea-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(w.root.activeElement!.getAttribute("role")).toBe("menuitem");
    w.$(".ea-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(w.root.activeElement).toBe(radios(w)[1]);
    (w.root.activeElement as HTMLButtonElement).click();
    await until(() => greeting(w) === "Good morning");
  });

  it("the texts the loader fetched beside the chat UI are used at once, and not fetched again", async () => {
    const w = mount(undefined, {}, undefined, { locale: "de", prefetched: ["de", STRINGS.de] });
    w.handle.open();
    // Before the settings arrive.
    expect(placeholder(w)).toBe(STRINGS.de.placeholder);
    await until(() => w.$(".ea-suggestion"));
    expect(w.$(".ea-panel")!.lang).toBe("de");
    expect(languageFiles(w)).toEqual([]);
  });

  it("a language file that cannot be read: the interface in English, the texts of the language chosen", async () => {
    const w = mount(undefined, {}, (path) => (path === "/widget/i18n/it.json" ? json({ error: { code: "not_found", message: "no" } }, 404) : undefined), {
      locale: "it",
    });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(placeholder(w)).toBe(STRINGS.en.placeholder);
    expect(w.$(".ea-panel")!.lang).toBe("en");
    expect(greeting(w)).toBe("Buongiorno");
    expect(languageFiles(w)).toEqual(["/widget/i18n/it.json"]);
  });

  it("the acknowledgement of the privacy notice in the language chosen; the main texts' language's where the widget does not speak the visitor's", async () => {
    const ack = { version: "v1", url: "https://www.comune.example.it/privacy", texts: { it: "Ho letto l'[informativa]" }, reaskDays: null };
    document.documentElement.lang = "en";
    // English has no text of its own here, but the widget speaks it: its built-in text.
    const w = mount(undefined, {}, versions({ privacyAck: ack }), { locale: undefined });
    w.handle.open();
    await until(() => w.$(".ea-ack-text")?.textContent);
    expect(w.$(".ea-ack-text")!.textContent).toBe(STRINGS.en.privacyAckText.replace(/[[\]]/g, ""));
    menu(w).click();
    radios(w)[0]!.click();
    await until(() => w.$(".ea-ack-text")!.textContent === "Ho letto l'informativa");
    // A widget on "auto" whose main texts are Italian (the installation's language), on a page in a language it does not ship.
    const auto: Route = (path) => (path.endsWith("/config") ? json({ ...config(), defaultLocale: null, mainLocale: "it", privacyAck: ack }) : undefined);
    const b = mount(undefined, {}, auto, { locale: "ar" });
    b.handle.open();
    await until(() => b.$(".ea-ack-text")?.textContent);
    expect(b.$(".ea-ack-text")!.textContent).toBe("Ho letto l'informativa");
  });

  it("the notice the server asked for again follows a language change, with the version and days the server asked for", async () => {
    const IT_NOTICE = "https://www.comune.example.it/privacy";
    const EN_NOTICE = "https://www.comune.example.it/en/privacy";
    const ack = { version: "v1", url: IT_NOTICE, texts: { it: "Ho letto l'[informativa]" }, reaskDays: null };
    const run = async (serverVersion: string) => {
      window.localStorage.clear();
      // Acknowledged 40 days ago; the server asks again after 30 days now (set after this page read the config).
      window.localStorage.setItem("embed-assistant:wgt_1:privacyAck", `v1,${Date.now() - 40 * 86_400_000}`);
      document.documentElement.lang = "en";
      const told: string[] = [];
      const route: Route = (path, method, body) => {
        if (path.endsWith("/config")) return json({ ...config({ privacyUrl: IT_NOTICE }), ...VERSIONS, texts: { en: { ...VERSIONS.texts.en, privacyUrl: EN_NOTICE } }, privacyAck: ack });
        if (path === "/v1/conversations/conv_1/privacy-ack") {
          told.push((body as { version: string }).version);
          if (told.length === 1 || told.at(-1) !== serverVersion) {
            const markdown = `I have read the [privacy notice](${EN_NOTICE})`;
            const details = { version: serverVersion, text: "I have read the privacy notice", markdown, links: [{ label: "privacy notice", url: EN_NOTICE }], url: EN_NOTICE, reaskDays: 30 };
            return json({ error: { code: "privacy_ack_required", message: "ack", details } }, 428);
          }
          return json({ required: true, version: serverVersion, acknowledgedAt: OLD });
        }
        return undefined;
      };
      const w = mount(undefined, {}, route, { locale: undefined });
      w.handle.open();
      await until(() => w.$(".ea-suggestion"));
      w.$<HTMLButtonElement>(".ea-suggestion")!.click();
      // The server's notice, in the language of the session (English).
      await until(() => w.$(".ea-ack-text")?.textContent === "I have read the privacy notice");
      expect(w.$<HTMLAnchorElement>(".ea-ack-text a")!.href).toBe(EN_NOTICE);
      menu(w).click();
      radios(w)[0]!.click(); // Italiano
      await until(() => placeholder(w) === IT.placeholder);
      return { w, told };
    };

    // The same version as the config's: its Italian text and address, and the server's version and days.
    const { w, told } = await run("v1");
    expect(w.$(".ea-ack-text")!.textContent).toBe("Ho letto l'informativa");
    expect(w.$<HTMLAnchorElement>(".ea-ack-text a")!.href).toBe(IT_NOTICE);
    w.$<HTMLButtonElement>(".ea-ack-btn")!.click();
    expect(window.localStorage.getItem("embed-assistant:wgt_1:privacyAck")).toMatch(/^v1,/);
    // The question, back in the box, goes with the version the server asked for.
    w.$<HTMLButtonElement>(".ea-send")!.click();
    await until(() => told.length === 2);
    expect(told).toEqual(["v1", "v1"]);
    w.handle.destroy();

    // A newer version than the config's: only the server's notice has its texts, so it stays.
    const newer = await run("v2");
    expect(newer.w.$(".ea-ack-text")!.textContent).toBe("I have read the privacy notice");
    expect(newer.w.$<HTMLAnchorElement>(".ea-ack-text a")!.href).toBe(EN_NOTICE);
    newer.w.$<HTMLButtonElement>(".ea-ack-btn")!.click();
    expect(window.localStorage.getItem("embed-assistant:wgt_1:privacyAck")).toMatch(/^v2,/);
  });

  it("a notice the server asks for again while the visitor changes language shows in the language chosen", async () => {
    const IT_NOTICE = "https://www.comune.example.it/privacy";
    const EN_NOTICE = "https://www.comune.example.it/en/privacy";
    /** The visitor switches to Italiano while the server is asked; its notice comes in English, of the config's version. */
    const run = async (texts: Record<string, string>, itFile: boolean) => {
      for (const m of mounted.splice(0)) m.destroy();
      window.localStorage.clear();
      window.localStorage.setItem("embed-assistant:wgt_1:privacyAck", `v1,${Date.now() - 40 * 86_400_000}`);
      document.documentElement.lang = "en";
      const ack = { version: "v1", url: IT_NOTICE, texts, reaskDays: null };
      let refuse: (() => void) | undefined;
      const route: Route = (path) => {
        if (path === "/widget/i18n/it.json" && !itFile) return json({ error: { code: "not_found", message: "no" } }, 404);
        if (path.endsWith("/config")) return json({ ...config({ privacyUrl: IT_NOTICE }), ...VERSIONS, texts: { en: { ...VERSIONS.texts.en, privacyUrl: EN_NOTICE } }, privacyAck: ack });
        if (path === "/v1/conversations/conv_1/privacy-ack") {
          const details = { version: "v1", text: "I have read the privacy notice", markdown: `I have read the [privacy notice](${EN_NOTICE})`, links: [{ label: "privacy notice", url: EN_NOTICE }], url: EN_NOTICE, reaskDays: 30 };
          return new Promise<Response>((r) => (refuse = () => r(json({ error: { code: "privacy_ack_required", message: "ack", details } }, 428))));
        }
        return undefined;
      };
      const w = mount(undefined, {}, route, { locale: undefined });
      w.handle.open();
      await until(() => w.$(".ea-suggestion"));
      w.$<HTMLButtonElement>(".ea-suggestion")!.click();
      await until(() => refuse);
      menu(w).click();
      radios(w)[0]!.click(); // Italiano
      await until(() => w.host.lang === "it");
      expect(placeholder(w)).toBe(itFile ? IT.placeholder : STRINGS.en.placeholder);
      refuse!();
      await until(() => w.$<HTMLElement>(".ea-ack") && !w.$<HTMLElement>(".ea-ack")!.hidden);
      return w;
    };

    // The widget's own Italian text.
    const w = await run({ it: "Ho letto l'[informativa]" }, true);
    expect(w.$(".ea-ack-text")!.textContent).toBe("Ho letto l'informativa");
    expect(w.$<HTMLAnchorElement>(".ea-ack-text a")!.href).toBe(IT_NOTICE);
    // Acknowledged: the version and days the server asked for.
    w.$<HTMLButtonElement>(".ea-ack-btn")!.click();
    expect(window.localStorage.getItem("embed-assistant:wgt_1:privacyAck")).toMatch(/^v1,/);
    // No text of its own: the built-in one, in Italian now that the widget speaks it.
    const builtIn = await run({}, true);
    expect(builtIn.$(".ea-ack-text")!.textContent).toBe(STRINGS.it.privacyAckText.replace(/[[\]]/g, ""));
    expect(builtIn.$<HTMLAnchorElement>(".ea-ack-text a")!.href).toBe(IT_NOTICE);
    // Its own Italian text, also when the Italian interface could not be read.
    const noFile = await run({ it: "Ho letto l'[informativa]" }, false);
    expect(noFile.$(".ea-ack-text")!.textContent).toBe("Ho letto l'informativa");
    expect(noFile.$<HTMLAnchorElement>(".ea-ack-text a")!.href).toBe(IT_NOTICE);
  });

  it("a notice the server asks for again keeps the server's wording where the widget cannot show the visitor's language", async () => {
    const NOTICE = "https://www.comune.example.it/privacy";
    // No text of the widget's own: the built-in one, which the widget cannot show in Italian without its file.
    const ack = { version: "v1", url: NOTICE, texts: {}, reaskDays: null };
    window.localStorage.setItem("embed-assistant:wgt_1:privacyAck", `v1,${Date.now() - 40 * 86_400_000}`);
    const route: Route = (path) => {
      if (path === "/widget/i18n/it.json") return json({ error: { code: "not_found", message: "no" } }, 404);
      if (path.endsWith("/config")) return json({ ...config({ privacyUrl: NOTICE }), privacyAck: ack });
      if (path === "/v1/conversations/conv_1/privacy-ack") {
        // The session is Italian: the server's notice of the config's version, in Italian, asked again after 30 days.
        const details = { version: "v1", text: "Ho letto l'informativa privacy", markdown: `Ho letto l'[informativa privacy](${NOTICE})`, links: [{ label: "informativa privacy", url: NOTICE }], url: NOTICE, reaskDays: 30 };
        return json({ error: { code: "privacy_ack_required", message: "ack", details } }, 428);
      }
      return undefined;
    };
    const w = mount(undefined, {}, route, { locale: "it" });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(placeholder(w)).toBe(STRINGS.en.placeholder);
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$<HTMLElement>(".ea-ack") && !w.$<HTMLElement>(".ea-ack")!.hidden);
    expect(w.$(".ea-ack-text")!.textContent).toBe("Ho letto l'informativa privacy");
    expect(w.$<HTMLAnchorElement>(".ea-ack-text a")!.href).toBe(NOTICE);
    w.$<HTMLButtonElement>(".ea-ack-btn")!.click();
    expect(window.localStorage.getItem("embed-assistant:wgt_1:privacyAck")).toMatch(/^v1,/);
  });

  it("the sign-in screen in the version's words, else the main ones", async () => {
    document.documentElement.lang = "en";
    const signIn = { access: "signed-in", signInMessage: "Accedi al portale per usare l'assistente.", signInUrl: "https://www.comune.example.it/login" };
    const en = { ...VERSIONS.texts.en, signInMessage: "Sign in to the portal to use the assistant." };
    const w = mount(undefined, {}, versions({ ...signIn, texts: { en } }), { locale: undefined });
    w.handle.open();
    await until(() => w.$(".ea-signin-text"));
    expect(w.$(".ea-signin-text")!.textContent).toBe("Sign in to the portal to use the assistant.");
    expect(w.$<HTMLAnchorElement>(".ea-signin-btn")!.href).toBe("https://www.comune.example.it/login");
    expect(w.$(".ea-signin-btn")!.textContent).toBe(STRINGS.en.signIn);
  });

  it("the sign-in screen, the conversation list, the help center and an article are drawn again in the language chosen; the focus stays", async () => {
    document.documentElement.lang = "en";
    /** Chooses a language in the menu (0: Italiano, 1: English); the focus is back on the menu button, and stays there. */
    const pick = async (w: ReturnType<typeof mount>, done: () => boolean, which = 0) => {
      menu(w).click();
      radios(w)[which]!.click();
      await until(done);
      expect(w.root.activeElement).toBe(menu(w));
    };
    // The sign-in screen: the message, the button and the sign-in page of the language chosen.
    const signIn = { access: "signed-in", signInMessage: "Accedi al portale per usare l'assistente.", signInUrl: "https://www.comune.example.it/login" };
    const en = { ...VERSIONS.texts.en, signInMessage: "Sign in to the portal to use the assistant.", signInUrl: "https://www.comune.example.it/en/login" };
    const s = mount(undefined, {}, versions({ ...signIn, texts: { en } }), { locale: undefined });
    s.handle.open();
    await until(() => s.$(".ea-signin-text")?.textContent === en.signInMessage);
    expect(s.$<HTMLAnchorElement>(".ea-signin-btn")!.href).toBe(en.signInUrl);
    await pick(s, () => s.$(".ea-signin-text")!.textContent === signIn.signInMessage);
    expect(s.$<HTMLAnchorElement>(".ea-signin-btn")!.href).toBe(signIn.signInUrl);
    expect(s.$(".ea-signin-btn")!.textContent).toBe(IT.signIn);
    s.handle.destroy();
    // The choice is kept for the next page: each part starts in English again.
    window.localStorage.clear();

    // The conversation list.
    const conversation = { id: "conv_9", title: "Orari", createdAt: OLD, updatedAt: OLD };
    const list: Route = (path, method) => (path === "/v1/conversations" && method === "GET" ? json({ items: [conversation], nextCursor: null }) : versions()(path, method));
    const h = mount(undefined, {}, list, { locale: undefined });
    h.handle.open();
    await until(() => h.$(".ea-suggestion"));
    h.$$("[role=menuitem]")[1]!.click(); // History
    const deleteLabel = () => h.$(".ea-history-item .ea-icon-btn")?.getAttribute("aria-label");
    await until(() => deleteLabel() === STRINGS.en.deleteConversation);
    await pick(h, () => deleteLabel() === IT.deleteConversation);
    await tick();
    expect(h.root.activeElement).toBe(menu(h));
    expect(h.$(".ea-header h2")!.textContent).toBe(IT.history);
    h.handle.destroy();
    window.localStorage.clear();

    // The help center: the Help tab, then an article.
    const article = { id: "art_1", collectionId: "col_1", title: "Carta d'identità", content: "Si richiede allo sportello.", url: null, date: null };
    const help: Route = (path, method) => {
      if (path.endsWith("/config")) return json({ ...config(), ...VERSIONS, features: { feedback: true, sources: true, history: true, helpCenter: true } });
      if (path === "/v1/help/collections") return json({ items: [{ id: "col_1", name: "Anagrafe", articleCount: 1 }] });
      if (path === "/v1/help/articles") return json({ items: [{ ...article, snippet: "" }], nextCursor: null });
      if (path === "/v1/help/articles/art_1") return json(article);
      return versions()(path, method);
    };
    const c = mount(undefined, {}, help, { locale: undefined });
    c.handle.open();
    await until(() => c.$(".ea-ask"));
    c.$$(".ea-tab")[2]!.click();
    await until(() => c.$(".ea-help-row"));
    expect(c.$<HTMLInputElement>(".ea-search-input")!.placeholder).toBe(STRINGS.en.searchHelp);
    await pick(c, () => c.$<HTMLInputElement>(".ea-search-input")!.placeholder === IT.searchHelp);
    await until(() => c.$(".ea-help-row"));
    c.$<HTMLButtonElement>(".ea-help-row")!.click();
    await until(() => c.$(".ea-article-ask"));
    expect(c.$(".ea-article-ask span")!.textContent).toBe(IT.stillNeedHelp);
    await pick(c, () => c.$(".ea-article-ask span")?.textContent === STRINGS.en.stillNeedHelp, 1);
    expect(c.$(".ea-article h2")!.textContent).toBe(article.title);
    await tick();
    expect(c.root.activeElement).toBe(menu(c));
  });

  it("a conversation list asked for before a language change and answered after it neither brings back a conversation deleted meanwhile nor an error", async () => {
    document.documentElement.lang = "en";
    for (const late of ["the list as it was", "an error"]) {
      const conversations = [
        { id: "conv_8", title: "Tari", createdAt: OLD, updatedAt: OLD },
        { id: "conv_9", title: "Orari", createdAt: OLD, updatedAt: OLD },
      ];
      let answer!: () => void;
      let lists = 0;
      const route: Route = (path, method) => {
        if (path === "/v1/conversations" && method === "GET") {
          const page = json({ items: [...conversations], nextCursor: null });
          // The first list comes late, with what was there when it was asked for, or fails late.
          if (++lists > 1) return page;
          return new Promise<Response>((r) => (answer = () => r(late === "an error" ? json({ error: { code: "internal_error", message: "x" } }, 500) : page)));
        }
        if (path === "/v1/conversations/conv_9" && method === "DELETE") {
          conversations.pop();
          return json(undefined, 204);
        }
        return versions()(path, method);
      };
      const w = mount(undefined, {}, route, { locale: undefined });
      w.handle.open();
      await until(() => w.$(".ea-suggestion"));
      w.$$("[role=menuitem]")[1]!.click(); // History
      await until(() => lists === 1);
      // Italiano: the list is asked for again, comes first, and a conversation is deleted from it.
      menu(w).click();
      radios(w)[0]!.click();
      const titles = () => w.$$(".ea-history-open span").map((e) => e.textContent);
      await until(() => titles().length === 2);
      w.$$(".ea-history-item .ea-icon-btn")[1]!.click();
      await until(() => titles().length === 1);
      answer();
      await tick();
      expect(titles(), late).toEqual(["Tari"]);
      expect(w.$(".ea-banner"), late).toBeNull();
      w.handle.destroy();
      window.localStorage.clear();
    }
  });
});

describe("footer notice", () => {
  it("not set in the console: the widget's own notice, in the visitor's language", async () => {
    const w = mount(undefined, {}, (path) => (path.endsWith("/config") ? json({ ...config(), assistant: { ...(config().assistant as Json), disclaimer: null } }) : undefined));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(w.$(".ea-disclaimer")!.textContent).toBe(IT.disclaimerDefault);
  });
});

describe("the longest question", () => {
  it("a counter near the limit; a longer text is cut and the visitor told", async () => {
    const w = mount(undefined);
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    const input = w.$<HTMLTextAreaElement>(".ea-input")!;
    expect(input.getAttribute("maxlength")).toBe("4000");
    input.value = "a".repeat(3700);
    input.dispatchEvent(new Event("input"));
    expect(w.$(".ea-count")!.hidden).toBe(false);
    expect(w.$(".ea-count")!.textContent).toBe(`${itNumber(3700)} / ${itNumber(4000)}`);
    // Text put in without typing (dictation) is held to the limit too.
    input.value = "b".repeat(5000);
    input.dispatchEvent(new Event("input"));
    expect(input.value).toHaveLength(4000);
    expect(w.$(".ea-banner-text")!.textContent).toBe(IT.textCut.replace("{n}", itNumber(4000)));
    input.value = "short";
    input.dispatchEvent(new Event("input"));
    expect(w.$(".ea-count")!.hidden).toBe(true);
  });
});

describe("answers made of passages only", () => {
  const cited = [{ index: 1, documentId: "d1", title: "Orari", url: "https://www.comune.example.it/orari", snippet: "" }];
  const answer = async (content: string, citations: unknown[]) => {
    const message = { id: "msg_a", conversationId: "conv_1", role: "assistant", content, citations, status: "complete", feedback: null, createdAt: OLD, mode: "quotes_budget" };
    const w = mount(undefined, {}, (path) =>
      path === "/v1/runs/run_1/events" ? sse([["message.started", { messageId: "msg_a" }], ["message.completed", { message }], ["run.completed", { usage: null }]]) : undefined,
    );
    await ask(w);
    return w;
  };

  it("say so under the answer", async () => {
    const w = await answer("«Testo della fonte.» [1]", cited);
    expect(w.$(".ea-msg-assistant .ea-note")!.textContent).toBe(IT.quotesOnly);
  });

  it("but the answer that found no passage to quote does not", async () => {
    const w = await answer("Non ho trovato nulla nelle fonti su questa domanda.", []);
    expect(w.$(".ea-msg-assistant .ea-content")!.textContent).toContain("Non ho trovato nulla");
    expect(w.$(".ea-msg-assistant .ea-note")).toBeNull();
  });
});

describe("a user token the server refuses (signed-in users only)", () => {
  it("the sign-in screen, and the reason in the console; also with servers before 1.0.42 (401)", async () => {
    for (const refusal of [
      json({ error: { code: "sign_in_required", message: "refused", details: { reason: "token_expired" } } }, 403),
      json({ error: { code: "unauthorized", message: "invalid user token" } }, 401),
    ]) {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const w = mount(undefined, {}, (path, method, body) =>
        path === "/v1/sessions" && (body as { userToken?: string }).userToken ? refusal : signedIn()(path, method, body),
      );
      w.handle.identify(() => "bad-token");
      w.handle.open();
      await until(() => w.$(".ea-signin"));
      expect(warn.mock.calls.some(([m]) => String(m).includes("user token was refused"))).toBe(true);
      expect(w.$(".ea-banner")).toBeNull();
      warn.mockRestore();
      document.body.innerHTML = "";
    }
  });
});

describe("stored attachments that cannot be fetched", () => {
  it("an image says it is not available; a file says it cannot be downloaded", async () => {
    vi.stubGlobal("localStorage", memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1" }));
    const question = {
      id: "msg_u",
      conversationId: "conv_1",
      role: "user",
      content: "Guarda",
      citations: [],
      status: "complete",
      feedback: null,
      createdAt: OLD,
      attachments: [
        { id: "att_img", mediaType: "image/png", name: "foto.png", size: 10 },
        { id: "att_pdf", mediaType: "application/pdf", name: "modulo.pdf", size: 2048 },
      ],
    };
    const w = mount(undefined, {}, (path) => {
      if (path === "/v1/conversations/conv_1/messages") return json({ items: [question], nextCursor: null });
      if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD });
      if (path.startsWith("/v1/conversations/conv_1/attachments/")) return json({ error: { code: "not_found", message: "gone" } }, 404);
      return undefined;
    });
    w.handle.open();
    await until(() => w.$(".ea-image-missing"));
    expect(w.$(".ea-image-missing")!.textContent).toBe(IT.imageUnavailable);
    w.$<HTMLButtonElement>(".ea-file")!.click();
    await until(() => w.$(".ea-banner"));
    expect(w.$(".ea-banner-text")!.textContent).toBe(IT.fileUnavailable);
  });
});

describe("a person taking over a conversation nobody asked a person for", () => {
  /** One frame of a conversation's event stream. */
  const frame = (id: number, type: string, data: Json) => `id: ${id}\ndata: ${JSON.stringify({ id, conversationId: "conv_1", ts: OLD, type, data })}\n\n`;
  const takeover = (id: number) =>
    frame(id, "conversation.updated", { conversation: { id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, handoffRequestedAt: OLD, handoffEnded: null, mode: "human", agentName: "Maria Rossi" } });
  const reply = { id: "msg_h", conversationId: "conv_1", role: "assistant", content: "Buongiorno, sono Maria.", citations: [], status: "complete", feedback: null, createdAt: OLD, author: { type: "human", name: "Maria Rossi" } };
  const joined = IT.handoffWith.replace("{name}", "Maria Rossi");

  /**
   * A stored conversation without a request for a person. Each follow of its events gets a stream that starts at
   * event 7 (plus what `replay` gives that follow) and stays open until the widget stops following it.
   */
  function unasked(replay: (n: number) => string = () => "") {
    vi.stubGlobal("localStorage", memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1" }));
    const follows: { from: string | undefined; signal: AbortSignal; push(frames: string): void }[] = [];
    const route: Route = (path, _method, _body, init) => {
      if (path === "/v1/conversations/conv_1/events") {
        const enc = new TextEncoder();
        let push!: (frames: string) => void;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            push = (frames) => c.enqueue(enc.encode(frames));
            push(`: ready\nid: ${(init!.headers as Record<string, string>)["last-event-id"] ?? 7}\n\n${replay(follows.length)}`);
            // As fetch does: the body ends when the request is aborted.
            init!.signal!.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
          },
        });
        follows.push({ from: (init!.headers as Record<string, string>)["last-event-id"], signal: init!.signal!, push });
        return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
      }
      if (path === "/v1/conversations/conv_1/messages")
        return json({ items: [{ id: "msg_u", conversationId: "conv_1", role: "user", content: "Orari?", citations: [], status: "complete", feedback: null, createdAt: OLD }], nextCursor: null });
      if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, handoffRequestedAt: null, mode: "assistant", agentName: null });
      return undefined;
    };
    return { follows, route };
  }
  const tick = () => new Promise((r) => setTimeout(r, 30));

  it("shows at once while the chat is open: the header, the notice and the person's reply", async () => {
    const { follows, route } = unasked();
    const w = mount(undefined, {}, route);
    await tick();
    expect(follows).toHaveLength(0); // the chat never opened: nothing followed
    w.handle.open();
    await until(() => w.$(".ea-msg-user") && follows.length === 1);
    expect(follows[0]!.from).toBeUndefined(); // new events only
    expect(w.$(".ea-subtitle")!.hidden).toBe(true);
    // The team takes it over in the inbox and writes.
    follows[0]!.push(takeover(8) + frame(9, "message.created", { message: reply }));
    await until(() => w.$(".ea-subtitle")!.textContent === joined);
    await until(() => w.$$(".ea-msg-assistant").some((m) => m.textContent!.includes("Buongiorno, sono Maria.")));
    expect(w.$$(".ea-system").map((n) => n.textContent)).toContain(IT.agentJoined.replace("{name}", "Maria Rossi"));
    expect(w.$<HTMLTextAreaElement>(".ea-input")!.placeholder).toBe(personPlaceholder(IT, "Maria Rossi"));
  });

  it("closing the chat stops following; opening it again picks up what came meanwhile", async () => {
    // The second follow: the take-over made while the chat was closed.
    const { follows, route } = unasked((n) => (n === 1 ? takeover(8) : ""));
    const w = mount(undefined, {}, route);
    w.handle.open();
    await until(() => w.$(".ea-msg-user") && follows.length === 1);
    await tick();
    w.handle.close();
    expect(follows[0]!.signal.aborted).toBe(true);
    w.handle.open();
    await until(() => follows.length === 2);
    expect(follows[1]!.from).toBe("7");
    await until(() => w.$(".ea-subtitle")!.textContent === joined);
    // A person answers now: followed with the chat closed too (the badge for their replies).
    w.handle.close();
    expect(follows[1]!.signal.aborted).toBe(false);
  });

  it("a hidden page stops following; shown again, it picks up where it stopped", async () => {
    const { follows, route } = unasked((n) => (n === 1 ? takeover(8) : ""));
    const w = mount(undefined, {}, route);
    w.handle.open();
    await until(() => w.$(".ea-msg-user") && follows.length === 1);
    await tick();
    const hidden = (on: boolean) => {
      Object.defineProperty(document, "hidden", { value: on, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    try {
      hidden(true);
      expect(follows[0]!.signal.aborted).toBe(true);
      hidden(false);
      await until(() => follows.length === 2);
      expect(follows[1]!.from).toBe("7");
      await until(() => w.$(".ea-subtitle")!.textContent === joined);
    } finally {
      delete (document as { hidden?: boolean }).hidden;
    }
  });

  it("a conversation started in the open chat is followed from its first question", async () => {
    let follows = 0;
    const w = mount(undefined, {}, (path) => (path === "/v1/conversations/conv_1/events" ? (follows++, new Promise<Response>(() => {})) : undefined));
    await ask(w);
    await until(() => follows === 1);
  });

  it("a conversation whose load failed is followed once the visitor asks in it", async () => {
    const { follows, route } = unasked();
    const w = mount(undefined, {}, (path, method, body, init) =>
      path === "/v1/conversations/conv_1/messages" ? json({ error: { code: "internal_error", message: "x" } }, 500) : route(path, method, body, init),
    );
    w.handle.open();
    await until(() => w.$(".ea-banner"));
    expect(follows).toHaveLength(0);
    const input = w.$<HTMLTextAreaElement>(".ea-input")!;
    input.value = "Orari?";
    input.dispatchEvent(new Event("input"));
    w.$<HTMLButtonElement>(".ea-send")!.click();
    await until(() => follows.length === 1);
  });

  /** Whether the widget, removed while `path` was under way, follows the conversation once it is answered. */
  async function removedDuring(stored: boolean, path: string, method: string, act: (w: ReturnType<typeof mount>) => Promise<void>) {
    const { route } = unasked();
    if (!stored) vi.stubGlobal("localStorage", memoryStorage());
    let answer: (() => void) | undefined;
    const w = mount(undefined, {}, (p, m, body, init) =>
      p === path && m === method ? new Promise<Response>((r) => (answer = () => r((route(p, m, body, init) ?? json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD })) as Response))) : route(p, m, body, init),
    );
    await act(w);
    await until(() => answer);
    w.handle.destroy();
    answer!();
    await tick();
    await tick();
    return w.sent.some((r) => r.path === "/v1/conversations/conv_1/events");
  }

  it("removed while the conversation loads: never followed", async () => {
    expect(await removedDuring(true, "/v1/conversations/conv_1/messages", "GET", async (w) => w.handle.open())).toBe(false);
  });

  it("removed while the conversation is created: never followed", async () => {
    const followed = await removedDuring(false, "/v1/conversations", "POST", async (w) => {
      w.handle.open();
      await until(() => w.$(".ea-suggestion"));
      w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    });
    expect(followed).toBe(false);
  });

  /** The settings of a widget paused with the notice (1.0.45), else as `route` answers. */
  const pausedTo =
    (route: Route): Route =>
    (path, method, body, init) =>
      path.endsWith("/config") ? json({ ...config(), paused: { mode: "notice" } }) : route(path, method, body, init);

  it("paused meanwhile: the paused screen, until a person takes the conversation over (1.0.45)", async () => {
    const { follows, route } = unasked();
    const w = mount(undefined, {}, pausedTo(route));
    w.handle.open();
    await until(() => w.$("#ea-paused-text") && follows.length === 1);
    expect(w.$(".ea-footer")!.hidden).toBe(true);
    // The team still answers in the Inbox while the widget is paused: their conversation goes on.
    follows[0]!.push(takeover(8) + frame(9, "message.created", { message: reply }));
    await until(() => w.$$(".ea-msg-assistant").some((m) => m.textContent!.includes("Buongiorno, sono Maria.")));
    expect(w.$("#ea-paused-text")).toBeNull();
    expect(w.$(".ea-footer")!.hidden).toBe(false);
  });

  it("paused, with a conversation a person already handles: the chat, not the paused screen (1.0.45)", async () => {
    const { route } = unasked();
    const w = mount(
      undefined,
      {},
      pausedTo((path, method, body, init) =>
        path === "/v1/conversations/conv_1"
          ? json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, handoffRequestedAt: null, mode: "human", agentName: "Maria Rossi" })
          : route(path, method, body, init),
      ),
    );
    w.handle.open();
    await until(() => w.$(".ea-msg-user"));
    await tick();
    expect(w.$("#ea-paused-text")).toBeNull();
    expect(w.$(".ea-footer")!.hidden).toBe(false);
    expect(w.$(".ea-subtitle")!.textContent).toBe(joined);
    // Opened again a day later, nothing new meanwhile (the request kept in the browser has expired): still theirs.
    w.handle.close();
    const now = Date.now.bind(Date);
    const later = vi.spyOn(Date, "now").mockImplementation(() => now() + 25 * 3600_000);
    try {
      w.handle.open();
      await tick();
      await tick();
      expect(w.$("#ea-paused-text")).toBeNull();
      expect(w.$(".ea-footer")!.hidden).toBe(false);
    } finally {
      later.mockRestore();
    }
  });
});

describe("replies from a person while the panel is closed", () => {
  it("a badge on the launcher, read out and kept for the next pages; gone once the chat opens", async () => {
    const store = memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1", "embed-assistant:wgt_1:handoff": JSON.stringify({ c: "conv_1", e: "4", t: Date.now() }) });
    vi.stubGlobal("localStorage", store);
    const reply = { id: "msg_h", conversationId: "conv_1", role: "assistant", content: "Buongiorno", citations: [], status: "complete", feedback: null, createdAt: OLD, author: { type: "human", name: "Maria" } };
    let follows = 0;
    const w = mount(
      undefined,
      {},
      (path) => {
        if (path === "/v1/conversations/conv_1/events")
          // The same reply twice (a replay): counted once. Then the stream stays open.
          return follows++ ? new Promise<Response>(() => {}) : conversationEvents([["message.created", { message: reply }], ["message.created", { message: reply }]]);
        if (path === "/v1/conversations/conv_1/messages") return json({ items: [reply], nextCursor: null });
        if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, handoffRequestedAt: OLD, mode: "human", agentName: "Maria" });
        return undefined;
      },
      { withLauncher: true },
    );
    await until(() => w.$(".ea-launcher .ea-badge"));
    expect(w.$(".ea-launcher .ea-badge")!.textContent).toBe("1");
    expect(w.$(".ea-launcher")!.getAttribute("aria-describedby")).toBe("ea-unread");
    await until(() => w.$("#ea-unread")!.textContent === IT.personUnread);
    expect(JSON.parse(store.getItem("embed-assistant:wgt_1:handoff")!)).toMatchObject({ c: "conv_1", e: "2", u: 1 });
    w.handle.open();
    expect(w.$(".ea-launcher .ea-badge")).toBeNull();
    expect(w.$(".ea-launcher")!.hasAttribute("aria-describedby")).toBe(false);
    expect(JSON.parse(store.getItem("embed-assistant:wgt_1:handoff")!)).not.toHaveProperty("u");
    await until(() => w.$(".ea-msg-assistant"));
  });

  it("a request for another conversation is not followed, and is forgotten", async () => {
    const store = memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_2", "embed-assistant:wgt_1:handoff": JSON.stringify({ c: "conv_1", t: Date.now() }) });
    vi.stubGlobal("localStorage", store);
    const w = mount(undefined, {}, undefined, { withLauncher: true });
    await tick(100);
    expect(store.getItem("embed-assistant:wgt_1:handoff")).toBeNull();
    expect(w.sent.some((r) => r.path.endsWith("/events"))).toBe(false);
  });
});

describe("the AI notice", () => {
  const stored = (items: Json[]) => (path: string) => {
    if (path === "/v1/conversations/conv_1/messages") return json({ items, nextCursor: null });
    if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD });
    return undefined;
  };
  const message = (m: Json) => ({ conversationId: "conv_1", citations: [], status: "complete", feedback: null, createdAt: OLD, ...m });

  it("no AI tag in the header, where a person may be answering; the chat is read out as an AI assistant", async () => {
    const w = mount(undefined, {}, (path) => (path.endsWith("/config") ? helpConfig() : path === "/v1/help/collections" ? json({ items: [] }) : undefined));
    w.handle.open();
    await until(() => w.$(".ea-ask"));
    expect(w.$(".ea-header .ea-ai")).toBeNull();
    expect(w.$(".ea-title-sub")!.hidden).toBe(true); // no subtitle: nothing under the name
    const desc = w.$("#ea-ai")!;
    expect(desc.className).toBe("ea-sr");
    expect(desc.closest(".ea-header")).not.toBeNull();
    expect(desc.textContent).toBe(IT.aiAssistant);
    expect(w.$(".ea-panel")!.getAttribute("aria-describedby")).toBe(desc.id);
  });

  it("a long name wraps; cut at two lines, it is shown whole on hover", async () => {
    const name = "Assistente virtuale del Comune di San Giovanni in Persiceto";
    const w = mount(undefined, {}, (path) =>
      path.endsWith("/config") ? json({ ...config({ subtitle: "Digital City" }), assistant: { ...(config().assistant as Json), name } }) : undefined,
    );
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    const title = w.$(".ea-title h2")!;
    expect(title.textContent).toBe(name);
    expect([...w.$(".ea-title-sub")!.children].map((e) => e.className)).toEqual(["ea-subtitle"]);
    expect(w.$(".ea-title-sub")!.hidden).toBe(false);
    const lines = (scroll: number) => Object.defineProperties(title, { scrollHeight: { value: scroll, configurable: true }, clientHeight: { value: 40, configurable: true } });
    lines(60); // a third line cut off
    hover(title);
    expect(title.title).toBe(name);
    lines(40);
    hover(title);
    expect(title.title).toBe("");
  });

  it("a name cut with an ellipsis (the subtitle, the name under a message) is shown whole on hover, only then", async () => {
    vi.stubGlobal("localStorage", memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1" }));
    const team = "Ufficio Relazioni con il Pubblico";
    const w = mount(
      undefined,
      { subtitle: team },
      stored([message({ id: "msg_u", role: "user", content: "Orari?" }), message({ id: "msg_p", role: "assistant", content: "Confermo.", author: { type: "human", name: team } })]),
    );
    w.handle.open();
    await until(() => w.$(".ea-msg-assistant .ea-meta b"));
    for (const e of [w.$(".ea-subtitle")!, w.$(".ea-msg-assistant .ea-meta b")!]) {
      expect(e.textContent).toBe(team);
      const width = (scroll: number) => Object.defineProperties(e, { scrollWidth: { value: scroll, configurable: true }, clientWidth: { value: 120, configurable: true } });
      width(120); // it fits: no tooltip
      hover(e);
      expect(e.title).toBe("");
      width(260); // cut with "…"
      hover(e);
      expect(e.title).toBe(team);
    }
    // The name under a message is not read out there (it is read before the message), so neither is its tooltip.
    expect(w.$(".ea-msg-assistant .ea-meta b")!.getAttribute("aria-hidden")).toBe("true");
  });

  it.each([undefined, "institutional", "minimal", "rounded"])("under every message (%s preset): the assistant's name, tag and time, its meaning read out; a person's dot, name and time, never the tag", async (preset) => {
    vi.stubGlobal("localStorage", memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1" }));
    const w = mount(
      preset,
      {},
      stored([
        message({ id: "msg_u", role: "user", content: "Orari?" }),
        message({ id: "msg_a", role: "assistant", content: "Dal lunedì al venerdì." }),
        message({ id: "msg_p", role: "assistant", content: "Confermo.", author: { type: "human", name: "Marco" } }),
      ]),
    );
    w.handle.open();
    await until(() => w.$$(".ea-msg-assistant").length === 2);
    const [bot, person] = w.$$(".ea-msg-assistant");
    // "Assistente del Comune · IA · 11:39" directly under the answer, nothing above it but the name read out.
    expect(bot!.querySelectorAll(".ea-meta")).toHaveLength(1);
    const line = bot!.querySelector(".ea-content + .ea-meta")!;
    expect(line.querySelector("b")!.textContent).toBe("Assistente del Comune");
    expect(line.querySelector("b + .ea-ai [aria-hidden=true]")!.textContent).toBe(IT.aiTag);
    expect(line.querySelector(".ea-ai .ea-sr")!.textContent).toBe(IT.aiAssistant);
    expect(line.querySelector("time")!.getAttribute("datetime")).toBe(OLD);
    expect(line.querySelector("b")!.getAttribute("aria-hidden")).toBe("true"); // already read out before the answer
    expect(bot!.firstElementChild!.className).toBe("ea-sr");
    expect(bot!.firstElementChild!.textContent).toBe("Assistente del Comune:");
    // A person on the team: "● Marco · 11:39" under the reply, never the tag; their name read out first.
    expect(person!.querySelectorAll(".ea-meta")).toHaveLength(1);
    const theirs = person!.querySelector(".ea-content + .ea-meta")!;
    expect([...theirs.children].map((e) => e.className || e.tagName)).toEqual(["ea-author-dot", "B", "SPAN", "TIME"]);
    expect(theirs.querySelector("b")!.textContent).toBe("Marco");
    expect(theirs.querySelector("b")!.getAttribute("aria-hidden")).toBe("true");
    expect(person!.querySelector(".ea-ai")).toBeNull();
    expect(person!.firstElementChild!.textContent).toBe("Marco:");
    // The visitor: their line under their bubble too.
    expect(w.$(".ea-msg-user .ea-bubble + .ea-meta time")).not.toBeNull();
    // The "·" between name and time is not read out.
    const dots = w.$$(".ea-meta > span:not([class])");
    expect(dots.length).toBeGreaterThan(1);
    for (const dot of dots) expect([dot.textContent, dot.getAttribute("aria-hidden")]).toEqual(["·", "true"]);
  });

  it("the line under an answer is there from its start and stays the same while the answer is written", async () => {
    let push: ((type: string, data: Json) => void) | undefined;
    const w = mount(undefined, {}, (path) => {
      if (path !== "/v1/runs/run_1/events") return undefined;
      let seq = 0;
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start: (c) =>
          void (push = (type, data) => c.enqueue(enc.encode(`id: ${++seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, runId: "run_1", ts: OLD, type, data })}\n\n`))),
      });
      return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
    });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => push);
    push!("message.started", { messageId: "msg_a" });
    const line = () => w.$(".ea-msg-assistant .ea-content + .ea-meta");
    await until(line); // before any text
    const first = line()!.textContent;
    for (const text of ["L'anagrafe ", "è aperta ", "dalle 9."]) {
      push!("message.delta", { messageId: "msg_a", text });
      await until(() => w.$(".ea-msg-assistant .ea-content")!.textContent!.includes(text.trim()));
      expect(line()!.textContent).toBe(first);
      expect(w.$$(".ea-msg-assistant .ea-meta")).toHaveLength(1);
    }
  });

  it("an answer made of passages only says so after a reload too", async () => {
    vi.stubGlobal("localStorage", memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1" }));
    const cited = [{ index: 1, documentId: "d1", title: "Orari", url: null, snippet: "" }];
    const w = mount(undefined, {}, stored([message({ id: "msg_u", role: "user", content: "Orari?" }), message({ id: "msg_a", role: "assistant", content: "«Testo.» [1]", citations: cited, mode: "quotes_fallback" })]));
    w.handle.open();
    await until(() => w.$(".ea-msg-assistant .ea-note"));
    expect(w.$(".ea-msg-assistant .ea-note")!.textContent).toBe(IT.quotesOnly);
  });

  it("a request for a person with no answer text shows its notice only: no empty box, no copy or rating", async () => {
    const empty = message({ id: "msg_a", role: "assistant", content: "" });
    const w = mount(undefined, {}, (path) => {
      if (path === "/v1/runs/run_1/events")
        return sse([
          ["message.started", { messageId: "msg_a" }],
          ["handoff.requested", { message: "Un operatore ti risponderà qui.", url: null }],
          ["message.completed", { message: empty }],
          ["run.completed", { usage: null }],
        ]);
      if (path === "/v1/conversations/conv_1/events") return conversationEvents([]);
      return undefined;
    });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-msg-assistant .ea-handoff") && !w.$(".ea-msg-assistant .ea-dots"));
    const answer = w.$(".ea-msg-assistant")!;
    expect([...answer.children].map((e) => e.className)).toEqual(["ea-handoff"]);
    expect(answer.querySelector(".ea-actions, .ea-content, .ea-rate")).toBeNull();
  });

  it("an answer that repeats the handoff message shows it once, with nothing to rate when that is all it says", async () => {
    const said = "Ho inoltrato la tua richiesta a un operatore. Ti risponderemo il prima possibile.";
    const answerTo = async (content: string, url: string | null) => {
      const w = mount(undefined, {}, (path) => {
        if (path === "/v1/runs/run_1/events")
          return sse([
            ["message.started", { messageId: "msg_a" }],
            ["tool.started", { callId: "c1", name: "handoff_to_human", title: "Contacting the team" }],
            ["tool.completed", { callId: "c1", name: "handoff_to_human", isError: false }],
            ["handoff.requested", { message: said, url }],
            ["message.delta", { messageId: "msg_a", text: content }],
            ["message.completed", { message: message({ id: "msg_a", role: "assistant", content }) }],
            ["run.completed", { usage: null }],
          ]);
        if (path === "/v1/conversations/conv_1/events") return conversationEvents([]);
        return undefined;
      });
      w.handle.open();
      await until(() => w.$(".ea-suggestion"));
      w.$<HTMLButtonElement>(".ea-suggestion")!.click();
      await until(() => w.$(".ea-msg-assistant .ea-meta") && !w.$(".ea-msg-assistant .ea-dots"));
      const answer = w.$(".ea-msg-assistant")!;
      w.handle.destroy();
      return answer;
    };
    const text = (e: Element) => e.textContent!.replace(/\s+/g, " ");
    const times = (e: Element, s: string) => text(e).split(s).length - 1;

    // Only the message, in other punctuation and case: once, in the answer; no box, no rating.
    let answer = await answerTo("ho inoltrato la tua richiesta a un operatore: ti risponderemo il prima possibile!", null);
    expect(times(answer, "inoltrato")).toBe(1);
    expect(answer.querySelector(".ea-handoff, .ea-actions")).toBeNull();
    // With a link: the box keeps the link only.
    answer = await answerTo(said, "https://example.com/contact");
    expect(times(answer, "inoltrato")).toBe(1);
    expect(answer.querySelector(".ea-handoff a")!.getAttribute("href")).toBe("https://example.com/contact");
    expect([...answer.querySelector(".ea-handoff")!.children].map((e) => e.tagName)).toEqual(["A"]);
    expect(answer.querySelector(".ea-actions")).toBeNull();
    // More than the message: shown once, and the answer can be rated.
    answer = await answerTo(`Certo. ${said} Nel frattempo puoi scrivere a info@example.com.`, null);
    expect(times(answer, "inoltrato")).toBe(1);
    expect(answer.querySelector(".ea-handoff")).toBeNull();
    expect(answer.querySelector(".ea-actions")).not.toBeNull();
    // Another text: the box shows the message, as before.
    answer = await answerTo("Va bene, ti metto in contatto con una persona.", null);
    expect(answer.querySelector(".ea-handoff")!.textContent).toBe(said);
    expect(answer.querySelector(".ea-actions")).not.toBeNull();
  });
});

describe("review fixes", () => {
  it("with the help center tabs, an answer still being written after a reload shows in the chat with its history", async () => {
    vi.stubGlobal("localStorage", memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1" }));
    const question = { id: "msg_u", conversationId: "conv_1", role: "user", content: "Orari?", citations: [], status: "complete", feedback: null, createdAt: OLD };
    const writing = { ...question, id: "msg_a", role: "assistant", content: "", status: "streaming", runId: "run_1" };
    const w = mount(undefined, {}, (path) => {
      if (path.endsWith("/config")) return helpConfig();
      if (path === "/v1/conversations/conv_1/messages") return json({ items: [question, writing], nextCursor: null });
      if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, activeRunId: "run_1" });
      return undefined;
    });
    w.handle.open();
    await until(() => w.$(".ea-msg-assistant .ea-actions"));
    expect(w.$$(".ea-msg").map((m) => m.className)).toEqual(["ea-msg ea-msg-user", "ea-msg ea-msg-assistant"]);
    expect(w.$(".ea-msg-assistant .ea-content")!.textContent).toContain("L'anagrafe è aperta");
    expect(w.$(".ea-footer")!.hidden).toBe(false);
    expect(w.$("[data-role=back]")!.hidden).toBe(false); // back to Home and its tabs
  });

  it("the AI tag cannot be renamed or blanked by the page's own texts; other texts can", async () => {
    const w = mount(undefined, {}, undefined, { strings: { aiTag: "Staff", aiAssistant: "​", newChat: "Ricomincia" } });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    expect(w.$("#ea-ai")!.textContent).toBe(IT.aiAssistant);
    expect(w.$$(".ea-menu-item span").map((s) => s.textContent)).toContain("Ricomincia");
    // The tag under an answer too.
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-msg-assistant .ea-actions"));
    expect(w.$(".ea-msg-assistant .ea-meta .ea-ai [aria-hidden]")!.textContent).toBe(IT.aiTag);
    expect(w.$(".ea-msg-assistant .ea-meta .ea-ai .ea-sr")!.textContent).toBe(IT.aiAssistant);
  });

  it("signing out after a refused token (open widget) leaves nothing to the next visitor", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const key = (k: string) => `embed-assistant:wgt_1:${k}`;
    const w = mount(undefined, {}, (path, _m, body) =>
      path === "/v1/sessions" && (body as { userToken?: string }).userToken ? json({ error: { code: "unauthorized", message: "invalid user token" } }, 401) : undefined,
    );
    w.handle.identify(() => "bad-token");
    await ask(w);
    const anon = store.getItem(key("anon"));
    expect(store.getItem(key("conversation"))).toBe("conv_1");
    w.handle.identify(null);
    expect(store.getItem(key("conversation"))).toBeNull();
    expect(store.getItem(key("session"))).toBeNull();
    expect(store.getItem(key("anon"))).not.toBe(anon);
    expect(w.$(".ea-msg")).toBeNull();
    warn.mockRestore();
  });
});

describe("one browser, several people, and requests kept for the next pages", () => {
  const key = (k: string) => `embed-assistant:wgt_1:${k}`;
  const question = { id: "msg_u", conversationId: "conv_1", role: "user", content: "Orari?", citations: [], status: "complete", feedback: null, createdAt: OLD };
  const session = (body: unknown) => {
    const b = body as { userToken?: string; anonymousId?: string };
    const subject = b.userToken ? { id: `user:${b.userToken}`, kind: "user", name: "Maria" } : { id: `anon:${b.anonymousId}`, kind: "anonymous", name: null };
    return json({ token: "tok", expiresAt: new Date(Date.now() + 3600_000).toISOString(), subject });
  };
  /** A stream that stays open after `text` (the position, events). */
  const open = (text: string) =>
    ({ ok: true, status: 200, headers: new Headers(), body: new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode(text)) }) }) as unknown as Response;
  const events = (w: ReturnType<typeof mount>) => w.sent.filter((r) => r.path === "/v1/conversations/conv_1/events");
  /** Where a conversation's stream starts (no event yet), as the server sends it first. */
  const POSITION = ": ready\nid: 4\n\n";

  it("the next visitor, on a page that identifies nobody, gets nothing of a signed-in user who left without signing out; their question asked meanwhile goes", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    let created = 0;
    const people: Route = (path, method, body) => {
      if (path === "/v1/sessions" && method === "POST") return session(body);
      if (path === "/v1/conversations/conv_1/messages") return json({ items: [question], nextCursor: null });
      if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD });
      if (path === "/v1/conversations" && method === "POST" && created++) return json({ id: "conv_2", title: null, createdAt: OLD, updatedAt: OLD });
      if (path === "/v1/conversations/conv_2/runs")
        return json({ run: { id: "run_1", conversationId: "conv_2", status: "running", createdAt: OLD }, userMessage: { ...question, conversationId: "conv_2", content: (body as { content: string }).content } });
      return undefined;
    };
    const first = mount(undefined, {}, people);
    first.handle.identify(() => "maria");
    await ask(first);
    expect(store.getItem(key("conversation"))).toBe("conv_1");
    // Maria's page is gone (a new page load): her widget sends nothing more.
    first.handle.destroy();
    document.body.innerHTML = "";
    const next = mount(undefined, {}, people);
    next.handle.open();
    await until(() => next.$(".ea-input"));
    await tick(1000);
    expect(next.sent.some((r) => r.path === "/v1/sessions")).toBe(false); // still waiting for a late identify()
    const input = next.$<HTMLTextAreaElement>(".ea-input")!;
    input.value = "Orari?";
    input.dispatchEvent(new Event("input"));
    next.$<HTMLButtonElement>(".ea-send")!.click();
    // No identify() comes: the question goes as an anonymous visitor's, into a new conversation.
    await until(() => next.$(".ea-msg-assistant .ea-actions"), IDENTIFY_GRACE_MS + 5000);
    expect(next.sent.filter((r) => r.path.startsWith("/v1/conversations/conv_1")).map((r) => r.path)).toEqual([]);
    expect(next.root.querySelectorAll(".ea-msg-user").length).toBe(1);
    expect(store.getItem(key("conversation"))).toBe("conv_2");
    const started = next.sent.filter((r) => r.path === "/v1/sessions");
    expect(started).toHaveLength(1);
    expect(started[0]!.body).toMatchObject({ anonymousId: store.getItem(key("anon")) });
  }, 15_000);

  it("a page that signs the user in a moment after it loaded shows their conversation, also when it opens at once", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    const people: Route = (path, method, body) => {
      if (path === "/v1/sessions" && method === "POST") return session(body);
      if (path === "/v1/conversations/conv_1/messages") return json({ items: [question], nextCursor: null });
      if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD });
      return undefined;
    };
    const first = mount(undefined, {}, people);
    first.handle.identify(() => "maria");
    await ask(first);
    first.handle.destroy(); // a new page load
    document.body.innerHTML = "";
    const next = mount(undefined, {}, people);
    next.handle.open(); // data-open, inline
    await tick(300);
    next.handle.identify(() => "maria");
    await until(() => next.$(".ea-msg-user"));
    expect(next.$(".ea-msg-user")!.textContent).toContain("Orari?");
    expect(next.sent.filter((r) => r.path === "/v1/sessions").map((r) => r.body)).toEqual([expect.objectContaining({ userToken: "maria" })]);
    expect(store.getItem(key("conversation"))).toBe("conv_1");
  });

  it("another user signs in on a page with a request kept: no badge from it, ever", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    let started = (_: Response) => {};
    const route: Route = (path, method, body) => {
      if (path === "/v1/sessions" && method === "POST" && (body as { userToken?: string }).userToken === "luca") return new Promise<Response>((r) => (started = r));
      if (path === "/v1/sessions" && method === "POST") return session(body);
      return path === "/v1/conversations/conv_1/events" ? open(POSITION) : undefined;
    };
    const first = mount(undefined, {}, route);
    first.handle.identify(() => "maria");
    await ask(first);
    first.handle.destroy(); // a new page load
    document.body.innerHTML = "";
    store.setItem(key("handoff"), JSON.stringify({ c: "conv_1", u: 2, t: Date.now() }));
    const w = mount(undefined, {}, route, { withLauncher: true });
    w.handle.identify(() => "luca");
    await until(() => w.sent.some((r) => r.path === "/v1/sessions"));
    await tick(100);
    expect(w.$(".ea-launcher .ea-badge")).toBeNull(); // the session does not say whose it is yet
    started(session({ userToken: "luca" }));
    await tick(150);
    expect(w.$(".ea-launcher .ea-badge")).toBeNull();
    expect(store.getItem(key("handoff"))).toBeNull();
    expect(events(w)).toEqual([]);
  });

  it("signed-in users only: a request kept from an earlier page waits for identify(), then its badge and following go on", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    const route = (path: string, method: string, body?: unknown) =>
      path === "/v1/sessions" && method === "POST" && (body as { userToken?: string }).userToken
        ? session(body)
        : path === "/v1/conversations/conv_1/events"
          ? open(POSITION)
          : signedIn()(path, method, body);
    // An earlier page of the same user: signed in; a request for a person, one reply not read yet.
    const earlier = mount(undefined, {}, route);
    earlier.handle.identify(() => "maria");
    earlier.handle.open();
    await until(() => earlier.$(".ea-suggestion"));
    earlier.handle.destroy(); // a new page load
    document.body.innerHTML = "";
    store.setItem(key("conversation"), "conv_1");
    store.setItem(key("handoff"), JSON.stringify({ c: "conv_1", u: 1, t: Date.now() }));
    // This page signs the user in a moment after it loaded.
    const w = mount(undefined, {}, route, { withLauncher: true });
    await tick(150);
    expect(events(w)).toEqual([]);
    expect(store.getItem(key("handoff"))).not.toBeNull();
    w.handle.identify(() => "maria");
    await until(() => events(w).length === 1);
    await until(() => w.$(".ea-launcher .ea-badge"));
    expect(JSON.parse(store.getItem(key("handoff"))!)).toMatchObject({ c: "conv_1", u: 1 });
  });

  it("a request kept from an earlier page is forgotten when the server says its conversation is gone or not this visitor's; not for a sign-in", async () => {
    const refusals: [Response, boolean][] = [
      [json({ error: { code: "not_found", message: "no" } }, 404), false],
      [json({ error: { code: "forbidden", message: "no" } }, 403), false],
      [json({ error: { code: "sign_in_required", message: "sign in" } }, 403), true],
    ];
    for (const [refusal, keptAfter] of refusals) {
      const store = memoryStorage({ [key("conversation")]: "conv_1", [key("handoff")]: JSON.stringify({ c: "conv_1", t: Date.now() }) });
      vi.stubGlobal("localStorage", store);
      const w = mount(undefined, {}, (path) => (path === "/v1/conversations/conv_1/events" ? refusal : undefined), { withLauncher: true });
      await until(() => events(w).length === 1);
      await tick(50);
      expect(store.getItem(key("handoff")) !== null, refusal.status + String(keptAfter)).toBe(keptAfter);
      document.body.innerHTML = "";
    }
  });

  it("identify() again for the same user (a new token function, e.g. a refreshed token): the chat and the request for a person stay", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    const w = mount(undefined, {}, (path, method, body) => (path === "/v1/sessions" && method === "POST" ? session(body) : undefined));
    w.handle.identify(() => "maria");
    await ask(w);
    store.setItem(key("handoff"), JSON.stringify({ c: "conv_1", t: Date.now() }));
    w.handle.identify(() => "maria");
    await until(() => sessions(w).length === 2); // checked at once: the same user
    await tick(100);
    expect(store.getItem(key("conversation"))).toBe("conv_1");
    expect(store.getItem(key("handoff"))).not.toBeNull();
    expect(w.root.querySelectorAll(".ea-msg").length).toBe(2);
  });

  it("another user identified with a new token function while an answer is written: nothing of the first one stays", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    const started = JSON.stringify({ seq: 1, runId: "run_1", ts: OLD, type: "message.started", data: { messageId: "msg_a" } });
    const w = mount(undefined, {}, (path, method, body) => {
      if (path === "/v1/sessions" && method === "POST") return session(body);
      return path === "/v1/runs/run_1/events" ? open("id: 1\nevent: message.started\ndata: " + started + "\n\n") : undefined;
    });
    w.handle.identify(() => "maria");
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.sent.some((r) => r.path === "/v1/runs/run_1/events"));
    store.setItem(key("handoff"), JSON.stringify({ c: "conv_1", t: Date.now() }));
    w.handle.identify(() => "luca");
    await until(() => !w.$(".ea-msg"));
    expect(sessions(w).at(-1)!.body).toMatchObject({ userToken: "luca" });
    expect(store.getItem(key("conversation"))).toBeNull();
    expect(store.getItem(key("handoff"))).toBeNull();
  });

  it("another user identified while the first one's question is being sent: it does not go on as theirs", async () => {
    const store = memoryStorage();
    vi.stubGlobal("localStorage", store);
    let created = (_: Response) => {};
    const w = mount(undefined, {}, (path, method, body) => {
      if (path === "/v1/sessions" && method === "POST") return session(body);
      return path === "/v1/conversations/conv_1/runs" ? new Promise<Response>((r) => (created = r)) : undefined;
    });
    w.handle.identify(() => "maria");
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.sent.some((r) => r.path === "/v1/conversations/conv_1/runs"));
    w.handle.identify(() => "luca");
    await until(() => !w.$(".ea-msg"));
    created(json({ run: { id: "run_1", conversationId: "conv_1", status: "running", createdAt: OLD }, userMessage: { ...question, content: "Q" } }));
    await until(() => w.sent.some((r) => r.path === "/v1/runs/run_1/cancel")); // the first user's run is stopped
    expect(w.$(".ea-msg")).toBeNull();
    expect(w.sent.filter((r) => r.path === "/v1/conversations" && r.method === "POST")).toHaveLength(1);
  });

  it("page views do not keep a request alive: its day counts from the last message or change", async () => {
    const t = Date.now() - 23 * 3600_000;
    const store = memoryStorage({ [key("conversation")]: "conv_1", [key("handoff")]: JSON.stringify({ c: "conv_1", e: "3", u: 2, t }) });
    vi.stubGlobal("localStorage", store);
    const w = mount(undefined, {}, (path) => (path === "/v1/conversations/conv_1/events" ? open(POSITION) : undefined), { withLauncher: true });
    await until(() => w.$(".ea-launcher .ea-badge"));
    await until(() => JSON.parse(store.getItem(key("handoff"))!).e === "4");
    expect(JSON.parse(store.getItem(key("handoff"))!)).toEqual({ c: "conv_1", e: "4", u: 2, t });
  });

  it("a request kept from an earlier page: the badge and following go on after a network error at load", async () => {
    const store = memoryStorage({ [key("conversation")]: "conv_1", [key("handoff")]: JSON.stringify({ c: "conv_1", u: 2, t: Date.now() }) });
    vi.stubGlobal("localStorage", store);
    let tries = 0;
    const w = mount(
      undefined,
      {},
      (path, method) => {
        if (path === "/v1/sessions" && method === "POST" && !tries++) return Promise.reject(new TypeError("Failed to fetch"));
        return path === "/v1/conversations/conv_1/events" ? open(POSITION) : undefined;
      },
      { withLauncher: true },
    );
    await until(() => w.$(".ea-launcher .ea-badge")?.textContent === "2", 5000);
    expect(events(w)).toHaveLength(1);
    expect(store.getItem(key("handoff"))).not.toBeNull();
  });

  it("a request kept from an earlier page stays when the server refuses the page itself (origin), not the conversation", async () => {
    const store = memoryStorage({ [key("conversation")]: "conv_1", [key("handoff")]: JSON.stringify({ c: "conv_1", u: 1, t: Date.now() }) });
    vi.stubGlobal("localStorage", store);
    const w = mount(undefined, {}, (path, method) => (path === "/v1/sessions" && method === "POST" ? json({ error: { code: "origin_not_allowed", message: "no" } }, 403) : undefined), {
      withLauncher: true,
    });
    await until(() => w.sent.some((r) => r.path === "/v1/sessions"));
    await tick(300);
    expect(store.getItem(key("handoff"))).not.toBeNull();
  });

  it("a reply from the team while the panel is closed keeps the request for another day", async () => {
    const t = Date.now() - 23 * 3600_000;
    const store = memoryStorage({ [key("conversation")]: "conv_1", [key("handoff")]: JSON.stringify({ c: "conv_1", e: "4", u: 2, t }) });
    vi.stubGlobal("localStorage", store);
    const reply = { id: "msg_h", conversationId: "conv_1", role: "assistant", content: "Buongiorno", citations: [], status: "complete", feedback: null, createdAt: OLD, author: { type: "human", name: "Maria" } };
    const event = `id: 5
data: ${JSON.stringify({ id: 5, conversationId: "conv_1", ts: OLD, type: "message.created", data: { message: reply } })}

`;
    const w = mount(undefined, {}, (path) => (path === "/v1/conversations/conv_1/events" ? open(event) : undefined), { withLauncher: true });
    await until(() => w.$(".ea-launcher .ea-badge")?.textContent === "3");
    await until(() => JSON.parse(store.getItem(key("handoff"))!).e === "5");
    expect(JSON.parse(store.getItem(key("handoff"))!).t).toBeGreaterThan(Date.now() - 60_000);
  });
});

/**
 * The font size that wins for `selector` (same specificity: the last rule in the sheet), with the media
 * queries `active` says apply. A small cascade: the test DOM does not compute styles.
 */
function winningFontSize(css: string, selector: string, active: (media: string) => boolean): string | null {
  let size: string | null = null;
  const re = /@media([^{]+)\{((?:[^{}]*\{[^{}]*\})*)\s*\}|([^{}@]+)\{([^{}]*)\}/g;
  const apply = (sel: string, body: string) => {
    if (!sel.split(",").some((s) => s.trim() === selector)) return;
    for (const d of body.split(";")) {
      const [prop, ...rest] = d.split(":");
      const value = rest.join(":").trim();
      if (prop?.trim() === "font-size") size = value;
      else if (prop?.trim() === "font") size = value === "inherit" ? "inherit" : (/(\S+)\//.exec(value)?.[1] ?? value);
    }
  };
  for (const m of css.matchAll(re)) {
    if (m[3] !== undefined) apply(m[3], m[4]!);
    else if (active(m[1]!)) for (const r of m[2]!.matchAll(/([^{}]+)\{([^{}]*)\}/g)) apply(r[1]!, r[2]!);
  }
  return size;
}

describe("phones", () => {
  it("the question box and the help search are at least 16px on touch and small screens (no zoom); desktop keeps the theme size", () => {
    const phone = (media: string) => /pointer:\s*coarse|max-width:\s*640px/.test(media);
    for (const field of [".ea-input", ".ea-search-input"]) {
      expect(winningFontSize(STYLES, field, phone), field).toBe("max(16px,1em)");
      expect(winningFontSize(STYLES, field, () => false), field).toBe("inherit");
    }
    // The bug this guards against: the same rule before the one that resets the font loses.
    const rule = /@media \(pointer:coarse\)[^{]*\{[^}]*\}\}/.exec(STYLES)![0];
    expect(winningFontSize(rule + STYLES.replace(rule, ""), ".ea-input", phone)).toBe("inherit");
  });
});

describe("a paused widget (1.0.45)", () => {
  /** The settings say paused (`mode`), or not (null), as `state.paused` says when they are read. */
  const pausedConfig =
    (state: { paused: string | null }, theme: Json = {}): Route =>
    (path) =>
      path.endsWith("/config") ? json({ ...config(theme), paused: state.paused && { mode: state.paused } }) : undefined;
  const refusedAsk = (path: string, method: string) =>
    (path === "/v1/conversations" || path.endsWith("/runs")) && method === "POST" ? json({ error: { code: "widget_paused", message: "paused" } }, 403) : undefined;
  /** Requests other than the settings and the interface texts. */
  const apiCalls = (w: ReturnType<typeof mount>) => w.sent.filter((r) => r.method !== "GET" || (r.path !== "/v1/widgets/wgt_1/config" && !r.path.startsWith("/widget/i18n/")));

  it("opens on the paused screen: the text, the widget's notice and links, nothing to ask, nothing asked", async () => {
    const w = mount(undefined, {}, pausedConfig({ paused: "notice" }, { notice: "Servizio sospeso per manutenzione fino alle 18." }));
    w.handle.open();
    await until(() => w.$(".ea-paused"));
    expect(w.$("#ea-paused-text")!.textContent).toBe(IT.paused);
    expect(w.$(".ea-paused .ea-notice-text")!.textContent).toBe("Servizio sospeso per manutenzione fino alle 18.");
    expect(w.$$(".ea-paused .ea-link-card b").map((b) => b.textContent)).toEqual(["Segnala un disservizio", "Paga online"]);
    expect(w.$(".ea-paused .ea-section-title")!.textContent).toBe(IT.servicesTitle);
    expect(w.$(".ea-footer")!.hidden).toBe(true);
    expect(w.$("[data-role=back]")!.hidden).toBe(true);
    expect(w.$(".ea-suggestion")).toBeNull();
    // A question from the page asks nothing either.
    w.handle.ask("Orari dell'anagrafe");
    await tick(100);
    expect(w.$(".ea-paused")).not.toBeNull();
    expect(apiCalls(w)).toEqual([]);
    expect(w.events.some(([e]) => e === "error")).toBe(false);
  });

  it("without a notice or links: only the text, in the middle; the same with the chat hidden (opened from the page)", async () => {
    const w = mount(undefined, {}, pausedConfig({ paused: "hide" }, { links: [] }));
    w.handle.open();
    await until(() => w.$("#ea-paused-text"));
    expect(w.$(".ea-paused")).toBeNull();
    expect(w.$(".ea-body > .ea-signin")).not.toBeNull();
    expect(w.$(".ea-footer")!.hidden).toBe(true);
  });

  it("a desktop open focuses the paused text, before the notice's links, also when the settings are already read", async () => {
    const w = mount(undefined, {}, pausedConfig({ paused: "notice" }));
    w.handle.open();
    await until(() => w.$(".ea-paused .ea-link-card"));
    await tick();
    expect(w.root.activeElement).toBe(w.$("#ea-paused-text"));
    // Opened again: the settings are there at once, so the screen is drawn before the focus moves.
    w.handle.close();
    w.handle.open();
    await tick(50);
    expect(w.root.activeElement).toBe(w.$("#ea-paused-text"));
    // Said at the opening by the panel itself: nothing announced on top.
    expect(w.$(".ea-sr[aria-live=polite]")!.textContent).toBe("");
  });

  it("refused while the visitor types: the focus moves from the input to the paused text, which is announced", async () => {
    const w = mount(undefined, {}, (path, method) => pausedConfig({ paused: null })(path, method) ?? refusedAsk(path, method));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    const input = w.$<HTMLTextAreaElement>(".ea-input")!;
    input.focus();
    input.value = "Orari?";
    input.dispatchEvent(new Event("input"));
    w.$<HTMLButtonElement>(".ea-send")!.click();
    await until(() => w.$("#ea-paused-text"));
    expect(w.root.activeElement).toBe(w.$("#ea-paused-text"));
    await until(() => w.$(".ea-sr[aria-live=polite]")!.textContent === IT.paused);
  });

  it("a question the server refuses shows the paused screen and keeps the question; resumed, the next open shows the chat", async () => {
    const state = { paused: null as string | null, refuse: true };
    const w = mount(undefined, {}, (path, method) => pausedConfig(state)(path, method) ?? (state.refuse ? refusedAsk(path, method) : undefined));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$("#ea-paused-text"));
    expect(w.$("#ea-paused-text")!.textContent).toBe(IT.paused);
    expect(w.$(".ea-msg")).toBeNull();
    expect(w.$<HTMLTextAreaElement>(".ea-input")!.value).toBe("Orari dell'anagrafe");
    expect(w.$(".ea-footer")!.hidden).toBe(true);
    expect(w.events.some(([e]) => e === "error")).toBe(false);
    // Closed and opened again within the minute the settings are cached for: still the paused screen, nothing read.
    const reads = w.sent.filter((r) => r.path.endsWith("/config")).length;
    w.handle.close();
    w.handle.open();
    await tick(100);
    expect(w.$("#ea-paused-text")).not.toBeNull();
    expect(w.sent.filter((r) => r.path.endsWith("/config")).length).toBe(reads);
    // Resumed: a minute later the settings are read again at the next open, and the chat is back with the question.
    w.handle.close();
    state.refuse = false;
    const now = Date.now.bind(Date);
    const later = vi.spyOn(Date, "now").mockImplementation(() => now() + 61_000);
    w.handle.open();
    await until(() => !w.$("#ea-paused-text"));
    later.mockRestore();
    expect(w.sent.filter((r) => r.path.endsWith("/config")).length).toBe(reads + 1);
    expect(w.$(".ea-footer")!.hidden).toBe(false);
    expect(w.$<HTMLTextAreaElement>(".ea-input")!.value).toBe("Orari dell'anagrafe");
    w.$<HTMLButtonElement>(".ea-send")!.click();
    await until(() => w.$(".ea-msg-assistant .ea-actions"));
  });

  it("resumed: a desktop open a minute later shows the chat with the focus in the input box, not left on the page", async () => {
    const state = { paused: "notice" as string | null };
    let slow = false;
    const w = mount(undefined, {}, (path, method) => {
      const own = pausedConfig(state)(path, method);
      // Read again over the network: it arrives after the panel has opened.
      return own && slow ? new Promise<Response>((r) => setTimeout(() => r(own as Response), 80)) : own;
    });
    w.handle.open();
    await until(() => w.$(".ea-paused .ea-link-card"));
    await tick();
    expect(w.root.activeElement).toBe(w.$("#ea-paused-text"));
    w.handle.close();
    state.paused = null;
    slow = true;
    const now = Date.now.bind(Date);
    const later = vi.spyOn(Date, "now").mockImplementation(() => now() + 61_000);
    w.handle.open();
    await tick(30);
    // Opened on the paused screen kept from before, its text focused, until the settings arrive.
    expect(w.root.activeElement).toBe(w.$("#ea-paused-text"));
    await until(() => !w.$("#ea-paused-text"));
    later.mockRestore();
    await tick();
    expect(w.$(".ea-footer")!.hidden).toBe(false);
    expect(w.root.activeElement).toBe(w.$(".ea-input"));
  });

  /** The answer's events: text, a step asked for, then stopped by the pause. */
  const STOPPED_BY_PAUSE: [string, Json][] = [
    ["message.started", { messageId: "msg_a" }],
    ["message.delta", { messageId: "msg_a", text: "Controllo l'ordine." }],
    ["tool.input_required", { callId: "c1", name: "cancel_order", title: "Annullo l'ordine", kind: "confirmation", input: {}, timeoutMs: 120000 }],
    ["run.cancelled", { reason: "widget_paused", message: IT.paused }],
  ];

  it("an answer the pause stopped after it began stays, stopped, the pause's notice and links under it; the next question shows the paused screen", async () => {
    let asked = 0;
    const w = mount(undefined, { notice: "Uffici chiusi fino alle 18." }, (path) => {
      if (path === "/v1/runs/run_1/events") return sse(STOPPED_BY_PAUSE);
      // The next question is refused: the widget is paused.
      if (path === "/v1/conversations/conv_1/runs" && ++asked > 1) return json({ error: { code: "widget_paused", message: "paused" } }, 403);
      return undefined;
    });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-msg-assistant .ea-paused-under"));
    // What the paused screen says, under the answer: not an error, nothing above the input box.
    const under = w.$(".ea-msg-assistant .ea-paused-under")!;
    expect(under.querySelector(".ea-signin-text")!.textContent).toBe(IT.paused);
    expect(under.querySelector(".ea-notice-text")!.textContent).toBe("Uffici chiusi fino alle 18.");
    expect([...under.querySelectorAll(".ea-link-card b")].map((b) => b.textContent)).toEqual(["Segnala un disservizio", "Paga online"]);
    expect(w.$(".ea-banner")).toBeNull();
    expect(w.$("[role=alert]")).toBeNull();
    await until(() => w.$(".ea-sr[aria-live=polite]")!.textContent === IT.paused);
    expect(w.$("#ea-paused-text")).toBeNull();
    expect(w.$$(".ea-msg-user").map((m) => m.querySelector(".ea-bubble")!.textContent)).toEqual(["Orari dell'anagrafe"]);
    const answer = w.$(".ea-msg-assistant")!;
    expect(answer.querySelector(".ea-content")!.textContent).toBe("Controllo l'ordine.");
    expect(answer.querySelector(".ea-note")!.textContent).toBe(IT.stopped);
    // The action it asked to confirm was not done: a cross, no spinner, and nothing left to approve.
    const step = answer.querySelector(".ea-tool")!;
    expect(step.textContent).toBe("Annullo l'ordine");
    expect(step.querySelector(".ea-spin")).toBeNull();
    expect(step.querySelector("path")!.getAttribute("d")).toBe(/ d="([^"]+)"/.exec(I.x)![1]);
    expect(answer.querySelector(".ea-confirm")).toBeNull();
    expect(w.$<HTMLTextAreaElement>(".ea-input")!.value).toBe("");
    expect(w.events.some(([e]) => e === "error")).toBe(false);
    // Asked again: refused, the paused screen with the question in the box.
    const input = w.$<HTMLTextAreaElement>(".ea-input")!;
    input.value = "Ci siete?";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    w.$<HTMLButtonElement>(".ea-send")!.click();
    await until(() => w.$("#ea-paused-text"));
    expect(input.value).toBe("Ci siete?");
  });

  it("a stopped answer keeps the pause in mind: opened again within the minute, the paused screen, nothing asked", async () => {
    const w = mount(undefined, {}, (path) => (path === "/v1/runs/run_1/events" ? sse(STOPPED_BY_PAUSE) : undefined));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-paused-under"));
    const reads = w.sent.filter((r) => r.path.endsWith("/config")).length;
    w.handle.close();
    w.handle.open();
    await until(() => w.$("#ea-paused-text"));
    expect(w.$(".ea-footer")!.hidden).toBe(true);
    expect(w.sent.filter((r) => r.path.endsWith("/config")).length).toBe(reads);
  });

  it("resumed: a question the server takes ends the pause the stopped answer left, its notice goes and the next open shows the chat", async () => {
    let streams = 0;
    const w = mount(undefined, {}, (path) => {
      if (path !== "/v1/runs/run_1/events") return undefined;
      // The first answer is stopped by the pause; after the resume the next one is answered.
      if (++streams === 1) return sse(STOPPED_BY_PAUSE);
      const answer = { id: "msg_b", conversationId: "conv_1", role: "assistant", content: "Sì, siamo qui.", citations: [], status: "complete", feedback: null, createdAt: OLD };
      return sse([["message.started", { messageId: "msg_b" }], ["message.delta", { messageId: "msg_b", text: "Sì, siamo qui." }], ["message.completed", { message: answer }], ["run.completed", { usage: null }]]);
    });
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => w.$(".ea-paused-under"));
    const input = w.$<HTMLTextAreaElement>(".ea-input")!;
    input.value = "Ci siete?";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    w.$<HTMLButtonElement>(".ea-send")!.click();
    await until(() => w.$$(".ea-msg-assistant .ea-actions").length === 1);
    await tick();
    expect(w.$(".ea-paused-under")).toBeNull();
    w.handle.close();
    w.handle.open();
    await tick(100);
    expect(w.$("#ea-paused-text")).toBeNull();
    expect(w.$(".ea-footer")!.hidden).toBe(false);
    expect(w.$$(".ea-msg-assistant .ea-content").map((c) => c.textContent)).toEqual(["Controllo l'ordine.", "Sì, siamo qui."]);
  });

  /** The answer's events, sent by the test with `push` once the stream is open. */
  const liveRun = () => {
    const live: { push?: (type: string, data: Json) => void } = {};
    const route: Route = (path) => {
      if (path === "/v1/runs/run_1/tool-results") return json(undefined, 204);
      if (path !== "/v1/runs/run_1/events") return undefined;
      let seq = 0;
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start: (c) =>
          void (live.push = (type, data) => c.enqueue(enc.encode(`id: ${++seq}
event: ${type}
data: ${JSON.stringify({ seq, runId: "run_1", ts: OLD, type, data })}

`))),
      });
      return { ok: true, status: 200, headers: new Headers(), body } as unknown as Response;
    };
    return { live, route };
  };
  /** Asks; the answer asks the visitor to confirm an action, with no text: returns the Allow button. */
  const askedToConfirm = async (w: ReturnType<typeof mount>, live: { push?: (type: string, data: Json) => void }) => {
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => live.push);
    live.push!("message.started", { messageId: "msg_a" });
    live.push!("tool.input_required", { callId: "c1", name: "cancel_order", title: "Annullo l'ordine", kind: "confirmation", input: {}, timeoutMs: 120000 });
    await until(() => w.$(".ea-confirm .ea-btn-primary"));
    return w.$<HTMLButtonElement>(".ea-confirm .ea-btn-primary")!;
  };

  it("a decision that took the approval card away left the focus on the page: the paused screen takes it", async () => {
    const { live, route } = liveRun();
    const w = mount(undefined, {}, route);
    const allow = await askedToConfirm(w, live);
    allow.focus();
    // As Chromium does, the removal of the focused button is told as a focusout first, while it is still there.
    const wrap = allow.closest<HTMLElement>(".ea-msg")!;
    const replace = wrap.replaceChildren.bind(wrap);
    wrap.replaceChildren = (...nodes) => {
      if (allow.isConnected && w.root.activeElement === allow) allow.dispatchEvent(new FocusEvent("focusout", { bubbles: true, composed: true }));
      replace(...nodes);
    };
    allow.click();
    await until(() => !w.$(".ea-confirm"));
    await tick();
    expect(w.root.activeElement).toBeNull();
    // The pause stops the answer before the action: nothing was shown, so the paused screen.
    live.push!("run.cancelled", { reason: "widget_paused", message: IT.paused });
    await until(() => w.$("#ea-paused-text"));
    expect(w.root.activeElement).toBe(w.$("#ea-paused-text"));
  });

  it("the paused screen leaves the focus where the visitor put it on the page", async () => {
    const { live, route } = liveRun();
    const w = mount(undefined, {}, route);
    const allow = await askedToConfirm(w, live);
    allow.focus();
    // The visitor goes on in the page; the card goes when the pause stops the answer.
    const page = document.body.appendChild(document.createElement("button"));
    page.focus();
    await tick();
    live.push!("run.cancelled", { reason: "widget_paused", message: IT.paused });
    await until(() => w.$("#ea-paused-text"));
    await tick();
    expect(document.activeElement).toBe(page);
    page.remove();
  });

  it("an answer the pause stops while the panel is closed is not read out", async () => {
    const { live, route } = liveRun();
    const w = mount(undefined, {}, route);
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(".ea-suggestion")!.click();
    await until(() => live.push);
    live.push!("message.started", { messageId: "msg_a" });
    live.push!("message.delta", { messageId: "msg_a", text: "Controllo l'ordine." });
    await until(() => w.$(".ea-msg-assistant .ea-content")?.textContent === "Controllo l'ordine.");
    w.handle.close();
    live.push!("run.cancelled", { reason: "widget_paused", message: IT.paused });
    await until(() => w.$(".ea-msg-assistant .ea-paused-under"));
    await tick(100);
    expect(w.$(".ea-sr[aria-live=polite]")!.textContent).not.toBe(IT.paused);
  });

  it("a request for a person goes on: the chat, not the paused screen, and the hidden button shows again for it", async () => {
    vi.stubGlobal("localStorage", memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1", "embed-assistant:wgt_1:handoff": JSON.stringify({ c: "conv_1", t: Date.now() }) }));
    const reply = { id: "msg_h", conversationId: "conv_1", role: "assistant", content: "Buongiorno, sono Maria.", citations: [], status: "complete", feedback: null, createdAt: OLD, author: { type: "human", name: "Maria" } };
    const w = mount(
      undefined,
      {},
      (path, method) => {
        const own = pausedConfig({ paused: "hide" })(path, method);
        if (own) return own;
        if (path === "/v1/conversations/conv_1/events") return new Promise<Response>(() => {});
        if (path === "/v1/conversations/conv_1/messages") return json({ items: [reply], nextCursor: null });
        if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, handoffRequestedAt: OLD, mode: "human", agentName: "Maria" });
        return undefined;
      },
      { withLauncher: true },
    );
    // As the loader leaves it for a widget paused with the chat hidden.
    w.$(".ea-launcher")!.hidden = true;
    await until(() => !w.$(".ea-launcher")!.hidden);
    w.handle.open();
    await until(() => w.$(".ea-msg-assistant"));
    expect(w.$("#ea-paused-text")).toBeNull();
    expect(w.$(".ea-footer")!.hidden).toBe(false);
  });

  it("settings still cached as running: the help center refused says the assistant is paused", async () => {
    const w = mount(undefined, {}, (path) =>
      path.endsWith("/config") ? helpConfig() : path === "/v1/help/collections" ? json({ error: { code: "widget_paused", message: "paused" } }, 403) : undefined,
    );
    w.handle.showHelp();
    await until(() => w.$(".ea-banner"));
    expect(w.$(".ea-banner-text")!.textContent).toBe(IT.paused);
  });

  it("settings still cached as running: asking for a person with no conversation yet shows the paused screen", async () => {
    const w = mount(undefined, {}, (path, method) =>
      path.endsWith("/config")
        ? json({ ...config(), handoff: { enabled: true, url: null, label: null } })
        : path === "/v1/conversations" && method === "POST"
          ? json({ error: { code: "widget_paused", message: "paused" } }, 403)
          : undefined,
    );
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    w.$<HTMLButtonElement>(`button[aria-label="${IT.talkToHuman}"]`)!.click();
    await until(() => w.$("#ea-paused-text"));
    expect(w.$(".ea-banner")).toBeNull();
    expect(w.$(".ea-footer")!.hidden).toBe(true);
  });

  it("waiting for a person: a refused question is a banner, the conversation stays", async () => {
    vi.stubGlobal("localStorage", memoryStorage({ "embed-assistant:wgt_1:conversation": "conv_1", "embed-assistant:wgt_1:handoff": JSON.stringify({ c: "conv_1", t: Date.now() }) }));
    const mine = { id: "msg_u", conversationId: "conv_1", role: "user", content: "Orari?", citations: [], status: "complete", feedback: null, createdAt: OLD };
    const w = mount(undefined, {}, (path, method) => {
      const own = pausedConfig({ paused: "notice" })(path, method) ?? refusedAsk(path, method);
      if (own) return own;
      if (path === "/v1/conversations/conv_1/events") return new Promise<Response>(() => {});
      if (path === "/v1/conversations/conv_1/messages") return json({ items: [mine], nextCursor: null });
      if (path === "/v1/conversations/conv_1") return json({ id: "conv_1", title: null, createdAt: OLD, updatedAt: OLD, handoffRequestedAt: OLD, mode: "assistant", agentName: null });
      return undefined;
    });
    w.handle.open();
    await until(() => w.$(".ea-msg-user"));
    const input = w.$<HTMLTextAreaElement>(".ea-input")!;
    input.value = "Ci siete?";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    w.$<HTMLButtonElement>(".ea-send")!.click();
    await until(() => w.$(".ea-banner"));
    expect(w.$(".ea-banner-text")!.textContent).toBe(IT.paused);
    expect(w.$("#ea-paused-text")).toBeNull();
    expect(w.$$(".ea-msg-user").map((m) => m.textContent)).toEqual([expect.stringContaining("Orari?")]);
    expect(input.value).toBe("Ci siete?");
  });
});

describe("answers only as quotes (1.0.43)", () => {
  /** Italian main texts and an English version, each with the notice the server sends for it. */
  const LANGS = {
    mainLocale: "it",
    texts: { en: { greeting: "Good morning", suggestions: ["Registry office hours"] } },
    languages: { it: { name: "Italiano", quotesNotice: "Risposte con i passaggi delle fonti." }, en: { name: "English", quotesNotice: "Answers are passages from the sources." } },
  };
  const NOTICE_IT = LANGS.languages.it.quotesNotice;
  const SITE_NOTICE = "Uffici chiusi il 24 dicembre.";
  /** While answers are only quotes the server sends only suggestions ready for quotes, each flagged. */
  const READY = { assistant: { ...(config().assistant as Json), suggestionsQuotesReady: [true] } };
  /** The config with `extra`; answers with `mode` (`""`: none) and the event's `answerMode` (absent: an older server). */
  const withConfig =
    (extra: Json, mode?: string, answerMode?: string | null): Route =>
    (path) => {
      if (path.endsWith("/config")) return json({ ...config({ notice: SITE_NOTICE }), ...extra });
      if (path !== "/v1/runs/run_1/events" || mode === undefined) return undefined;
      const message = { id: "msg_a", conversationId: "conv_1", role: "assistant", content: "Testo [1]", citations: [{ index: 1, documentId: "d1", title: "Orari", url: null, snippet: "" }], status: "complete", feedback: null, createdAt: OLD, mode: mode || null };
      return sse([["message.started", { messageId: "msg_a" }], ["message.completed", { message, ...(answerMode === undefined ? {} : { answerMode }) }], ["run.completed", { usage: null }]]);
    };
  const notes = (w: ReturnType<typeof mount>) => w.$$(".ea-welcome [role=note]").map((e) => e.textContent);
  const newChat = (w: ReturnType<typeof mount>) => {
    w.$<HTMLButtonElement>("[aria-haspopup=menu]")!.click();
    w.$$("[role=menuitem]")[0]!.click();
  };

  it("says so first on the start screen, in the language shown, and not while a model answers", async () => {
    const w = mount(undefined, {}, withConfig({ ...LANGS, ...READY, answerMode: "quotes" }));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    // Before the site's own announcement.
    expect(notes(w)).toEqual([NOTICE_IT, SITE_NOTICE]);
    w.$<HTMLButtonElement>("[aria-haspopup=menu]")!.click();
    w.$$("[role=menuitemradio]").find((b) => b.lang === "en")!.click();
    await until(() => w.$(".ea-welcome h2")?.textContent === "Good morning");
    expect(notes(w)[0]).toBe(LANGS.languages.en.quotesNotice);
    w.handle.destroy();
    // A model answers, or an older server (no answerMode, no notice): only the site's announcement.
    for (const extra of [LANGS, {}]) {
      const m = mount(undefined, {}, withConfig(extra));
      m.handle.open();
      await until(() => m.$(".ea-suggestion"));
      expect(notes(m)).toEqual([SITE_NOTICE]);
      m.handle.destroy();
    }
  });

  it("follows the latest answer: one given as quotes brings the notice to the next start screen, one written by a model takes it away", async () => {
    const w = mount(undefined, {}, withConfig(LANGS, "quotes_fallback"));
    await ask(w);
    newChat(w);
    await until(() => w.$(".ea-welcome"));
    expect(notes(w)).toEqual([NOTICE_IT, SITE_NOTICE]);
    w.handle.destroy();
    const m = mount(undefined, {}, withConfig({ ...LANGS, ...READY, answerMode: "quotes" }, ""));
    await ask(m);
    newChat(m);
    await until(() => m.$(".ea-welcome"));
    expect(notes(m)).toEqual([SITE_NOTICE]);
  });

  it("follows how the server says each answer was written; an answer for which no model was asked (a refusal) changes nothing", async () => {
    const QUOTES = { ...LANGS, ...READY, answerMode: "quotes" };
    const cases: [Json, string | null, (string | null)[]][] = [
      // A refusal by a guardrail while answers are quotes, then while a model answers.
      [QUOTES, null, [NOTICE_IT, SITE_NOTICE]],
      [LANGS, null, [SITE_NOTICE]],
      // A request for a person answered while only quotes answer: the message has no mode of its own.
      [LANGS, "quotes", [NOTICE_IT, SITE_NOTICE]],
      [QUOTES, "model", [SITE_NOTICE]],
    ];
    for (const [extra, answerMode, expected] of cases) {
      const w = mount(undefined, {}, withConfig(extra, "", answerMode));
      await ask(w);
      newChat(w);
      await until(() => w.$(".ea-welcome"));
      expect(notes(w), String(answerMode)).toEqual(expected);
      w.handle.destroy();
    }
  });

  it("then shows only the suggestions ready for quotes, by each language's flags; none when the server sends no flags", async () => {
    const assistant = { ...(config().assistant as Json), suggestions: ["Orari dell'anagrafe", "Costo della carta", "Cambio di residenza"], suggestionsQuotesReady: [true, false, true] };
    const texts = { en: { greeting: "Good morning", suggestions: ["Registry office hours", "Card fee"], suggestionsQuotesReady: [false, true] } };
    const shown = (x: ReturnType<typeof mount>) => x.$$(".ea-suggestion").map((b) => b.textContent);
    const w = mount(undefined, {}, withConfig({ ...LANGS, assistant, texts }, "quotes_fallback"));
    w.handle.open();
    await until(() => w.$(".ea-suggestion"));
    // A model answers: every one.
    expect(shown(w)).toEqual(assistant.suggestions);
    await ask(w);
    newChat(w);
    await until(() => w.$(".ea-welcome"));
    expect(shown(w)).toEqual(["Orari dell'anagrafe", "Cambio di residenza"]);
    w.$<HTMLButtonElement>("[aria-haspopup=menu]")!.click();
    w.$$("[role=menuitemradio]").find((b) => b.lang === "en")!.click();
    await until(() => w.$(".ea-welcome h2")?.textContent === "Good morning");
    expect(shown(w)).toEqual(["Card fee"]);
    w.handle.destroy();
    // An older server: no flags, so after an answer given as quotes it cannot tell which ones quotes answer.
    const old = mount(undefined, {}, withConfig({}, "quotes_fallback"));
    old.handle.open();
    await until(() => old.$(".ea-suggestion"));
    expect(shown(old)).toEqual(["Orari dell'anagrafe"]);
    await ask(old);
    newChat(old);
    await until(() => old.$(".ea-welcome"));
    expect(shown(old)).toEqual([]);
  });
});
