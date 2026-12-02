import type {
  HelpArticle,
  HelpArticleList,
  HelpCollectionList,
  Attachment,
  ClientToolDef,
  Conversation,
  HandoffResult,
  ConversationEvent,
  ConversationList,
  CreateRunResponse,
  Message,
  MemoryList,
  MessageList,
  PageContext,
  PublicWidgetConfig,
  RunEvent,
  SearchResponse,
  Session,
} from "@embed-assistant/protocol";
import type { UserTokenProvider } from "./shared.js";

/** Waits `ms`, or less if `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((r) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      r();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfter: number | null = null,
    /** Server request id (`x-request-id`), for support and log correlation. */
    readonly requestId: string | null = null,
    readonly details: unknown = null,
  ) {
    super(message);
  }
}

const TERMINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);

export type StorageKind = "local" | "session";

/** localStorage or sessionStorage, or null where the browser blocks it (then state lives in memory only). */
function storage(kind: StorageKind): Storage | null {
  try {
    const s = kind === "session" ? window.sessionStorage : window.localStorage;
    s.getItem("x");
    return s;
  } catch {
    return null;
  }
}

function randomId(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Typed client for the public /v1 API, with session management and resumable SSE. */
export class Client {
  private session: Session | null = null;
  private sessionPromise: Promise<Session> | null = null;
  private tokenProvider: UserTokenProvider | null = null;
  private kind: StorageKind = "local";
  private store = storage("local");

  /**
   * `storage`: where the anonymous id, the session and the conversation are kept, when the page chose it
   * (data-storage). Without it the widget setting applies once config() has loaded it; until then, local.
   */
  constructor(
    readonly base: string,
    readonly widgetId: string,
    private locale: string | undefined,
    private readonly storageOption?: StorageKind,
  ) {
    if (storageOption) this.setStorage(storageOption);
  }

  /** Where state is kept now. */
  get storageKind(): StorageKind {
    return this.kind;
  }

  /**
   * Keep state in local or session storage (sessionStorage: forgotten when the tab closes, for shared PCs).
   * Moving to session storage deletes what this widget kept in localStorage, so the next person on the
   * same browser does not continue that conversation. Returns true when the storage changed: read it again.
   */
  setStorage(kind: StorageKind): boolean {
    if (kind === this.kind) return false;
    if (kind === "session") {
      try {
        const local = window.localStorage;
        const prefix = this.key("");
        for (let i = local.length - 1; i >= 0; i--) {
          const k = local.key(i);
          if (k?.startsWith(prefix)) local.removeItem(k);
        }
      } catch {
        /* storage blocked: nothing to delete */
      }
    }
    this.kind = kind;
    this.store = storage(kind);
    if (!this.tokenProvider) this.session = null;
    return true;
  }

  /** Per-browser key namespace for this widget. */
  key(name: string): string {
    return `embed-assistant:${this.widgetId}:${name}`;
  }
  get(name: string): string | null {
    try {
      return this.store?.getItem(this.key(name)) ?? null;
    } catch {
      return null;
    }
  }
  set(name: string, value: string | null): void {
    try {
      if (value === null) this.store?.removeItem(this.key(name));
      else this.store?.setItem(this.key(name), value);
    } catch {
      /* storage full or blocked: degrade to in-memory */
    }
  }

  private anonymousId(): string {
    let id = this.get("anon");
    if (!id || !/^[A-Za-z0-9_-]{22,64}$/.test(id)) {
      id = randomId();
      this.set("anon", id);
    }
    return id;
  }

  setTokenProvider(p: UserTokenProvider | null): void {
    this.tokenProvider = p;
    this.session = null;
    if (p) this.set("session", null);
    this.sessionPromise = null;
  }

  get subjectKind(): "anonymous" | "user" | null {
    return this.session?.subject.kind ?? null;
  }

  /** The widget's public settings; also applies its storage setting unless the page chose one (see setStorage). */
  async config(): Promise<PublicWidgetConfig> {
    const cfg = await this.request<PublicWidgetConfig>("GET", `/v1/widgets/${encodeURIComponent(this.widgetId)}/config`, undefined, false);
    if (!this.storageOption) this.setStorage(cfg.features?.storage === "session" ? "session" : "local");
    return cfg;
  }

  private fresh(s: Session | null): s is Session {
    return !!s && Date.parse(s.expiresAt) - Date.now() > 60_000;
  }

  private async ensureSession(): Promise<Session> {
    if (this.fresh(this.session)) return this.session;
    // Anonymous sessions are reused across page loads (fewer requests, kinder to shared IPs).
    if (!this.tokenProvider) {
      try {
        const cached = JSON.parse(this.get("session") ?? "null") as Session | null;
        if (this.fresh(cached) && cached.subject.kind === "anonymous") return (this.session = cached);
      } catch {
        /* ignore corrupt cache */
      }
    }
    this.sessionPromise ??= (async () => {
      let userToken: string | undefined;
      if (this.tokenProvider) {
        try {
          userToken = (await this.tokenProvider()) ?? undefined;
        } catch (err) {
          console.warn("[embed-assistant] identify() provider failed; continuing anonymously", err);
        }
      }
      const s = await this.request<Session>(
        "POST",
        "/v1/sessions",
        { widgetId: this.widgetId, ...(userToken ? { userToken } : { anonymousId: this.anonymousId() }), ...(this.locale ? { locale: this.locale } : {}) },
        false,
      );
      this.session = s;
      this.set("session", s.subject.kind === "anonymous" ? JSON.stringify(s) : null);
      return s;
    })().finally(() => {
      this.sessionPromise = null;
    });
    return this.sessionPromise;
  }

  private async request<T>(method: string, path: string, body?: unknown, auth = true, retried = false, as: "json" | "blob" = "json"): Promise<T> {
    const headers: Record<string, string> = {};
    const raw = typeof Blob !== "undefined" && body instanceof Blob;
    if (body !== undefined) headers["content-type"] = raw ? (body as Blob).type || "application/octet-stream" : "application/json";
    if (auth) headers.authorization = `Bearer ${(await this.ensureSession()).token}`;
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers,
        body: body === undefined ? undefined : raw ? (body as Blob) : JSON.stringify(body),
        credentials: "omit",
      });
    } catch {
      throw new ApiError(0, "network", "network error");
    }
    if (res.status === 401 && auth && !retried) {
      this.session = null;
      this.set("session", null);
      return this.request<T>(method, path, body, auth, true, as);
    }
    if (!res.ok) {
      let code = "internal_error";
      let message = res.statusText;
      let details: unknown = null;
      try {
        const j = (await res.json()) as { error?: { code?: string; message?: string; details?: unknown } };
        code = j.error?.code ?? code;
        message = j.error?.message ?? message;
        details = j.error?.details ?? null;
      } catch {
        /* non-JSON error */
      }
      const ra = Number(res.headers.get("retry-after"));
      throw new ApiError(res.status, code, message, Number.isFinite(ra) && ra > 0 ? ra : null, res.headers.get("x-request-id"), details);
    }
    if (res.status === 204) return undefined as T;
    if (as === "blob") return (await res.blob()) as T;
    return (await res.json()) as T;
  }

  createConversation(): Promise<Conversation> {
    return this.request("POST", "/v1/conversations", {});
  }
  listConversations(cursor?: string): Promise<ConversationList> {
    return this.request("GET", `/v1/conversations?limit=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
  }
  deleteConversation(id: string): Promise<void> {
    return this.request("DELETE", `/v1/conversations/${encodeURIComponent(id)}`);
  }
  listMessages(conversationId: string, cursor?: string): Promise<MessageList> {
    return this.request(
      "GET",
      `/v1/conversations/${encodeURIComponent(conversationId)}/messages?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
  }
  createRun(
    conversationId: string,
    content: string,
    context: PageContext | undefined,
    idempotencyKey: string,
    clientTools?: ClientToolDef[],
    attachmentIds?: string[],
  ): Promise<CreateRunResponse> {
    return this.request("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/runs`, {
      content,
      ...(context ? { context } : {}),
      ...(clientTools?.length ? { clientTools } : {}),
      ...(attachmentIds?.length ? { attachmentIds } : {}),
      idempotencyKey,
    });
  }
  search(query: string, limit = 5): Promise<SearchResponse> {
    return this.request("POST", "/v1/search", { query: query.slice(0, 500), limit: Math.min(10, Math.max(1, Math.round(limit))) });
  }
  helpCollections(): Promise<HelpCollectionList> {
    return this.request("GET", "/v1/help/collections");
  }
  helpArticles(p: { collection?: string | undefined; q?: string | undefined; cursor?: string | null | undefined }): Promise<HelpArticleList> {
    const q = new URLSearchParams();
    if (p.collection) q.set("collection", p.collection);
    if (p.q) q.set("q", p.q.slice(0, 500));
    if (p.cursor) q.set("cursor", p.cursor);
    const qs = q.toString();
    return this.request("GET", `/v1/help/articles${qs ? `?${qs}` : ""}`);
  }
  helpArticle(id: string): Promise<HelpArticle> {
    return this.request("GET", `/v1/help/articles/${encodeURIComponent(id)}`);
  }
  uploadAttachment(conversationId: string, file: Blob, name?: string): Promise<Attachment> {
    const q = name ? `?name=${encodeURIComponent(name.slice(0, 200))}` : "";
    return this.request("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/attachments${q}`, file);
  }
  /** The image or file bytes (sent with the session token, so they cannot be loaded with a plain <img src> or link). */
  attachmentBlob(conversationId: string, id: string): Promise<Blob> {
    return this.request("GET", `/v1/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(id)}`, undefined, true, false, "blob");
  }
  toolResult(runId: string, body: { callId: string; approved?: boolean; output?: unknown; isError?: boolean }): Promise<void> {
    return this.request("POST", `/v1/runs/${encodeURIComponent(runId)}/tool-results`, body);
  }
  handoff(conversationId: string, reason?: string): Promise<HandoffResult> {
    return this.request("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/handoff`, reason ? { reason } : {});
  }
  getConversation(id: string): Promise<Conversation> {
    return this.request("GET", `/v1/conversations/${encodeURIComponent(id)}`);
  }
  /** A message to the person handling the conversation (human mode). */
  sendMessage(conversationId: string, content: string): Promise<Message> {
    return this.request("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/messages`, { content });
  }
  cancelRun(runId: string): Promise<unknown> {
    return this.request("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`);
  }
  /** What the assistant remembers about the signed-in user (empty for anonymous visitors). */
  listMemories(): Promise<MemoryList> {
    return this.request("GET", "/v1/memories");
  }
  deleteMemory(id: string): Promise<void> {
    return this.request("DELETE", `/v1/memories/${encodeURIComponent(id)}`);
  }
  deleteAllMemories(): Promise<void> {
    return this.request("DELETE", "/v1/memories");
  }
  feedback(messageId: string, rating: "up" | "down"): Promise<void> {
    return this.request("POST", `/v1/messages/${encodeURIComponent(messageId)}/feedback`, { rating });
  }

  newIdempotencyKey(): string {
    return randomId();
  }

  /**
   * Stream run events. Reconnects with Last-Event-ID after network drops, so
   * no event is lost or duplicated. Resolves after a terminal event.
   */
  async streamRun(runId: string, onEvent: (e: RunEvent) => void, signal: AbortSignal): Promise<void> {
    let lastSeq = 0;
    let attempt = 0;
    while (!signal.aborted) {
      try {
        const session = await this.ensureSession();
        const res = await fetch(`${this.base}/v1/runs/${encodeURIComponent(runId)}/events`, {
          headers: { authorization: `Bearer ${session.token}`, accept: "text/event-stream", ...(lastSeq ? { "last-event-id": String(lastSeq) } : {}) },
          credentials: "omit",
          signal,
        });
        if (res.status === 401) {
          this.session = null;
          this.set("session", null);
          throw new ApiError(401, "unauthorized", "session expired");
        }
        if (!res.ok || !res.body) throw new ApiError(res.status, "stream_failed", `stream failed (${res.status})`);
        attempt = 0;
        for await (const e of parseSse(res.body)) {
          if (!e.data) continue;
          const event = JSON.parse(e.data) as RunEvent;
          if (event.seq <= lastSeq) continue;
          lastSeq = event.seq;
          onEvent(event);
          if (TERMINAL.has(event.type)) return;
        }
        // Stream ended without a terminal event (server limit or proxy timeout): resume.
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 429) throw err;
        if (++attempt > 6) throw err instanceof ApiError ? err : new ApiError(0, "network", "network error");
        await pause(Math.min(8000, 400 * 2 ** attempt), signal);
      }
    }
  }

  /**
   * Follow a conversation's events (a person joining, their replies) until
   * `signal` aborts. Reconnects with Last-Event-ID, so nothing is missed.
   */
  async followConversation(
    conversationId: string,
    onEvent: (e: ConversationEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let lastId: string | null = null;
    let attempt = 0;
    while (!signal.aborted) {
      try {
        const session = await this.ensureSession();
        const res = await fetch(`${this.base}/v1/conversations/${encodeURIComponent(conversationId)}/events`, {
          headers: { authorization: `Bearer ${session.token}`, accept: "text/event-stream", ...(lastId ? { "last-event-id": lastId } : {}) },
          credentials: "omit",
          signal,
        });
        if (res.status === 401) {
          this.session = null;
          this.set("session", null);
        }
        if (!res.ok || !res.body) throw new ApiError(res.status, "stream_failed", `stream failed (${res.status})`);
        attempt = 0;
        for await (const e of parseSse(res.body)) {
          if (e.id) lastId = e.id;
          if (e.data) onEvent(JSON.parse(e.data) as ConversationEvent);
        }
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return;
        attempt++;
      }
      // The server ends streams after a few minutes; reconnect (with backoff after errors).
      await pause(attempt ? Math.min(30_000, 500 * 2 ** attempt) : 100, signal);
    }
  }
}

/** Minimal SSE parser over a fetch body (works where EventSource cannot send headers). */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string; id: string | null }> {
  const reader = body.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>).getReader();
  let buf = "";
  let event = "message";
  let data: string[] = [];
  let id: string | null = null;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let nl: number;
      while ((nl = buf.search(/\r?\n/)) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + (buf[nl] === "\r" ? 2 : 1));
        if (line === "") {
          // An id-only block still moves the resume position (SSE spec).
          if (data.length || id !== null) yield { event, data: data.join("\n"), id };
          event = "message";
          data = [];
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") data.push(value);
        else if (field === "event") event = value;
        else if (field === "id") id = value;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
