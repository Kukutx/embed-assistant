// @vitest-environment happy-dom
// Acknowledgement of the privacy notice where the browser keeps an older record but refuses to write the new one (storage
// full, or a write refused after another tab changed the identity): the one given on this page counts, so questions work.
// Found by an independent review (rv-o, second round).
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/app.js";
import { languageFile } from "./language-files.js";

type Json = Record<string, unknown>;
const NOTICE = "https://www.example.org/privacy";
const OLD = "2025-11-20T10:39:00.000Z";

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

/** The server: `ack` as in the public config (null = off); `version`: what it holds as current (a newer one than the config's, after a change). */
function server(ack: Json | null, version = (ack?.version as string) ?? "") {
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
  const handle = window.__embedAssistantMount!({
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
  const el = w.$(".ea-ack");
  return !!el && !el.hidden;
};

afterEach(() => {
  for (const h of mounted.splice(0)) h.destroy();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const realLS = Object.getOwnPropertyDescriptor(window, "localStorage");
afterEach(() => {
  if (realLS) Object.defineProperty(window, "localStorage", realLS);
});

describe("storage that keeps an older acknowledgement but refuses writes (quota full)", () => {
  it("re-acknowledging a new version when setItem throws still lets the visitor ask", async () => {
    window.localStorage.clear();
    window.localStorage.setItem("embed-assistant:wgt_1:privacyAck", `v0,${Date.now()}`);
    const s = server({ version: "v1", url: NOTICE, texts: {}, reaskDays: null });
    const real = window.localStorage;
    let throws = 0;
    const fake = {
      getItem: (k: string) => real.getItem(k),
      setItem: (k: string, v: string) => {
        if (String(k).endsWith(":privacyAck")) {
          throws++;
          throw new DOMException("full", "QuotaExceededError");
        }
        real.setItem(k, v);
      },
      removeItem: (k: string) => real.removeItem(k),
      key: (i: number) => real.key(i),
      clear: () => real.clear(),
      get length() {
        return real.length;
      },
    };
    Object.defineProperty(window, "localStorage", { configurable: true, get: () => fake });
    try {
      const w = mount();
      w.handle.open();
      await until(() => w.$(".ea-suggestion"));
      expect(shown(w)).toBe(true);
      w.$<HTMLButtonElement>(".ea-ack-btn")!.click();
      const input = w.$<HTMLTextAreaElement>(".ea-input")!;
      input.value = "Orari?";
      input.dispatchEvent(new Event("input"));
      w.$<HTMLButtonElement>(".ea-send")!.click();
      await until(() => runs(s).length > 0).catch(() => {});
      // The write was refused and the older record stays; the acknowledgement given here counts all the same.
      expect(throws).toBeGreaterThan(0);
      expect(window.localStorage.getItem("embed-assistant:wgt_1:privacyAck")?.split(",")[0]).toBe("v0");
      expect(shown(w)).toBe(false);
      expect(s.sent.filter((r) => r.path.endsWith("/privacy-ack")).map((r) => r.body)).toEqual([{ version: "v1" }]);
      expect(runs(s).length).toBeGreaterThan(0);
    } finally {
      Object.defineProperty(window, "localStorage", realLS!);
    }
  });
});
