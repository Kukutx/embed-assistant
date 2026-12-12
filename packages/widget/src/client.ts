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
  PrivacyAckResult,
  PublicWidgetConfig,
  RunEvent,
  SearchResponse,
  Session,
} from "@m-ai-a/protocol";
import type { UserTokenProvider } from "./shared.js";

/** Waits `ms`, or less if `signal` aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal.aborted) return r();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      r();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** A stream with nothing for this long (not even a keepalive) is taken as broken and reopened. */
const STREAM_SILENCE_MS = 45_000;

/** The browser says it has no network. */
const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** Waits until the browser is back online (or `signal` aborts); at most 30 s, in case it never says so. */
function backOnline(signal: AbortSignal): Promise<void> {
  const wake = new AbortController();
  const stop = () => wake.abort();
  window.addEventListener("online", stop);
  signal.addEventListener("abort", stop, { once: true });
  return pause(30_000, wake.signal).finally(() => {
    window.removeEventListener("online", stop);
    signal.removeEventListener("abort", stop);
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

/** The server (or the client, without a user token) refused because the visitor is not signed in. */
export const needsSignIn = (err: unknown): boolean => err instanceof ApiError && err.code === "sign_in_required";

/** A question refused until the privacy notice is acknowledged (428 privacy_ack_required): the version to acknowledge, else null. */
export function privacyAckVersion(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== "privacy_ack_required") return null;
  const v = (err.details as { version?: unknown } | null)?.version;
  return typeof v === "string" ? v : "";
}

/** The server says the conversation is gone or not this visitor's (not a sign-in, an origin or a network matter). */
export const notTheirs = (err: unknown): boolean => err instanceof ApiError && (err.status === 404 || err.code === "forbidden");

/** Why the server refused the page's user token (`error.details.reason`), for the site's developer. */
const TOKEN_REASONS: Record<string, string> = {
  token_expired: "it has expired: return a fresh token from identify()",
  token_invalid: "it is not signed with this widget's identity secret, or it is malformed",
  token_lifetime: "its exp is too far ahead (at most 1 hour)",
};

/** A refused user token: the reason goes to the console (the visitor only sees the sign-in screen, or stays anonymous). */
function warnToken(err: ApiError) {
  const reason = (err.details as { reason?: unknown } | null)?.reason;
  const why = typeof reason === "string" ? (TOKEN_REASONS[reason] ?? reason) : err.message;
  console.warn(`[m-ai-a] the user token was refused: ${why}`);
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

/** Kept for one identity (the one `who` names): dropped when another one uses this browser. "lang": the language chosen in the menu. */
const OWN = ["conversation", "handoff", "notices", "offers", "privacyAck", "lang"];

/** A short, stable tag for an id (the id itself is not kept). */
const hash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 7).toString(36);

/** A refused token's user, read without checking it (only to keep refused visitors apart here); else the token. */
const subOf = (t: string): string => {
  try {
    return String(JSON.parse(atob(t.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub ?? t);
  } catch {
    return t;
  }
};

/** How long a page that kept a signed-in user's state waits for identify() before it goes on without it. */
export const IDENTIFY_GRACE_MS = 3000;

/** Typed client for the public /v1 API, with session management and resumable SSE. */
export class Client {
  private session: Session | null = null;
  private sessionPromise: Promise<Session> | null = null;
  private tokenProvider: UserTokenProvider | null = null;
  private kind: StorageKind = "local";
  private store = storage("local");
  /** The widget is for signed-in users only (from the config): no anonymous session is ever asked for. */
  private signedInOnly = false;
  /** Resolves when identify() comes, or after IDENTIFY_GRACE_MS (see startSession). */
  private grace: Promise<void> | null = null;
  private identified = () => {};
  /** Counts identify() calls: a session started for an earlier identity is dropped. */
  private gen = 0;
  /** The identity of this page's session (see own): it writes kept records only while the browser's is the same. */
  private me: string | null = null;
  /** Called when the server refuses any request or stream because the visitor must sign in. */
  onSignInRequired: (() => void) | null = null;
  /** Called when a session's identity is not the one the browser kept state for: that state was dropped (`first`: this page had no session before). */
  onIdentity: ((first: boolean) => void) | null = null;
  /** How far the server's clock is ahead of this device's (ms), from the latest answer that said its time. */
  private skew = 0;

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

  /** Now by the server's clock (ms), as far as its latest answer tells (to the second): waits are measured on it (1.0.47). */
  now(): number {
    return Date.now() + this.skew;
  }

  /** The server's time from an answer of its own (its Date header, whole seconds: the middle of that second). */
  private clock(res: Response) {
    const d = Date.parse(res.headers.get("date") ?? "");
    if (d) this.skew = d + 500 - Date.now();
  }

  /** The language sent when a session starts (sessions started in another language are not reused). */
  setLocale(locale: string | undefined) {
    if (locale === this.locale) return;
    this.locale = locale;
    // One being started in the previous language is dropped when it comes (see startSession).
    this.session = null;
    this.sessionPromise = null;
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
          // Marks of page tools started stay (short-lived ids only, see the controller).
          if (k?.startsWith(prefix) && !k.startsWith(prefix + "mark:")) local.removeItem(k);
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
    return `m-ai-a:${this.widgetId}:${name}`;
  }
  /** `where`: that storage, whatever the widget's setting ("session": this tab only). */
  get(name: string, where?: StorageKind): string | null {
    try {
      return (where ? storage(where) : this.store)?.getItem(this.key(name)) ?? null;
    } catch {
      return null;
    }
  }
  set(name: string, value: string | null, where?: StorageKind): void {
    // Someone else uses this browser now (signed out or in from another tab): nothing more is kept for this page.
    if (value !== null && this.me && OWN.includes(name) && this.get("who") !== this.me) return;
    const s = where ? storage(where) : this.store;
    try {
      if (value === null) s?.removeItem(this.key(name));
      else s?.setItem(this.key(name), value);
    } catch {
      /* storage full or blocked: degrade to in-memory */
    }
  }

  /** Drops the records named `prefix…` older than `ms` (their value ends with ",<time in ms>"), in both storages. */
  sweep(prefix: string, ms: number) {
    for (const s of [storage("local"), storage("session")])
      try {
        for (let i = (s?.length ?? 0) - 1; i >= 0; i--) {
          const k = s!.key(i);
          if (k?.startsWith(this.key(prefix)) && !(Date.now() - Number(s!.getItem(k)?.split(",")[1]) < ms)) s!.removeItem(k);
        }
      } catch {
        /* storage blocked */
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

  /**
   * Who the page says the visitor is (null: nobody). True when this changes the identity of what the page shows
   * (signing out after a provider or a signed-in or refused visitor's state; a first provider after a session in
   * use): the caller clears the screen. Signing out drops everything that identity kept ("x": nobody's, so what
   * another tab still writes is dropped too). Otherwise the session decides (see own): the same user, identified a
   * moment after the page loaded or again with a new token function, keeps it all; for one in use, it starts now.
   */
  setTokenProvider(p: UserTokenProvider | null): boolean {
    const again = !!p && !!this.tokenProvider && !!this.session;
    const changed = p ? !this.tokenProvider && !!this.session : !!this.tokenProvider || this.signedOrRefused();
    if (changed) for (const k of p ? ["session"] : [...OWN, "anon", "session"]) this.set(k, null);
    if (changed && !p) this.set("who", "x");
    this.gen++;
    this.identified();
    this.tokenProvider = p;
    this.session = null;
    this.sessionPromise = null;
    if (again) void this.canStart().catch(() => {});
    return changed;
  }

  /** The state kept in the browser is a signed-in user's ("u…") or a refused visitor's ("r…"); see own. */
  private signedOrRefused(): boolean {
    return /^[ur]/.test(this.get("who") ?? "");
  }

  /** No identity yet where one is needed: signed-in users only, or what is kept is a signed-in user's (identify() may come later). */
  get awaitsIdentity(): boolean {
    return !this.tokenProvider && (this.signedInOnly || this.get("who")?.[0] === "u");
  }

  /**
   * The browser's state now belongs to this session's subject (`who`: "u" signed in, "a" anonymous, then a hash of
   * its id; `refused`: the tag of a refused token's user). Another identity's state is dropped first; a signed-in
   * user leaves no anonymous id behind, so the next anonymous visitor starts afresh.
   */
  private own(s: Session, refused?: string) {
    const who = refused ?? (s.subject.kind === "user" ? "u" : "a") + hash(s.subject.id);
    const was = this.get("who");
    if (s.subject.kind === "user") this.set("anon", null);
    if (was && was !== who) {
      for (const k of OWN) this.set(k, null);
      this.onIdentity?.(!this.me);
    }
    this.set("who", (this.me = who));
  }

  get subjectKind(): "anonymous" | "user" | null {
    return this.session?.subject.kind ?? null;
  }

  /**
   * The widget's public settings; also applies its storage setting unless the page chose one (see setStorage).
   * `fresh`: from the server, not a copy the browser keeps (they may be cached for a minute).
   */
  async config(fresh = false): Promise<PublicWidgetConfig> {
    const cfg = await this.request<PublicWidgetConfig>("GET", `/v1/widgets/${encodeURIComponent(this.widgetId)}/config`, undefined, false, false, "json", fresh ? "no-cache" : undefined);
    if (!this.storageOption) this.setStorage(cfg.features?.storage === "session" ? "session" : "local");
    this.signedInOnly = cfg.access === "signed-in";
    // A stored anonymous session would be refused.
    if (this.signedInOnly) this.set("session", null);
    return cfg;
  }

  /** The widget is for signed-in users only (its config says so, or the server refused an anonymous session). */
  get signInOnly(): boolean {
    return this.signedInOnly;
  }

  /** Starts the session, so the identity is settled (see own); false where the visitor must sign in first. */
  async canStart(): Promise<boolean> {
    try {
      await this.ensureSession();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === "sign_in_required") return false;
      throw err;
    }
  }

  private fresh(s: Session | null): s is Session {
    return !!s && Date.parse(s.expiresAt) - Date.now() > 60_000;
  }

  /** The session; one start at a time, so its identity and anonymous id are decided once. */
  private ensureSession(): Promise<Session> {
    if (this.fresh(this.session)) return Promise.resolve(this.session);
    const p: Promise<Session> = (this.sessionPromise ??= this.startSession().finally(() => {
      if (this.sessionPromise === p) this.sessionPromise = null;
    }));
    return p;
  }

  private async startSession(): Promise<Session> {
    // identify() or setLocale() called meanwhile: what was started for the earlier identity or language is dropped,
    // the new one starts.
    const gen = this.gen;
    const locale = this.locale;
    const stale = () => gen !== this.gen || locale !== this.locale;
    // Signed in on an earlier page: identify() may come a moment after this page loaded.
    if (!this.tokenProvider && this.get("who")?.[0] === "u")
      await (this.grace ??= new Promise<void>((r) => setTimeout((this.identified = r), IDENTIFY_GRACE_MS)));
    if (stale()) return this.ensureSession();
    // After a signed-in or refused visitor, nobody identified is a new anonymous visitor (shared computers).
    const leave = () => this.signedOrRefused() && ["anon", "session"].forEach((k) => this.set(k, null));
    // Anonymous sessions are reused across page loads (fewer requests, kinder to shared IPs).
    if (!this.tokenProvider && !this.signedInOnly) {
      leave();
      try {
        const cached = JSON.parse(this.get("session") ?? "null") as (Session & { locale?: string | null }) | null;
        // Started in the same language: the session's language is the one the server writes in.
        if (this.fresh(cached) && cached.subject.kind === "anonymous" && (cached.locale ?? null) === (locale ?? null)) {
          this.own(cached);
          return (this.session = cached);
        }
      } catch {
        /* ignore corrupt cache */
      }
    }
    let userToken: string | undefined;
    if (this.tokenProvider) {
      try {
        userToken = (await this.tokenProvider()) ?? undefined;
      } catch (err) {
        console.warn("[m-ai-a] identify() provider failed; continuing anonymously", err);
      }
      if (stale()) return this.ensureSession();
    }
    // Signed-in users only: without a user token the server would refuse the session anyway.
    if (!userToken && this.signedInOnly) throw new ApiError(403, "sign_in_required", "sign in first");
    const start = (token: string | undefined) =>
      this.request<Session>(
        "POST",
        "/v1/sessions",
        { widgetId: this.widgetId, ...(token ? { userToken: token } : { anonymousId: this.anonymousId() }), ...(locale ? { locale } : {}) },
        false,
      );
    let s: Session;
    let refused: string | undefined;
    try {
      if (!userToken) leave();
      s = await start(userToken);
    } catch (err) {
      if (stale()) return this.ensureSession();
      // A user token the server refused (expired, wrong secret, lifetime too long): 403 sign_in_required on
      // widgets for signed-in users, 401 on open widgets (and on servers before 1.0.42 for both).
      if (!userToken || !(err instanceof ApiError) || (err.status !== 401 && !needsSignIn(err))) throw err;
      warnToken(err);
      if (needsSignIn(err)) throw err;
      if (this.signedInOnly) {
        this.onSignInRequired?.();
        throw new ApiError(403, "sign_in_required", "user token refused", null, err.requestId, err.details);
      }
      // Open widgets: the visitor goes on anonymously, apart from anyone else here (another refused user too).
      refused = "r" + hash(subOf(userToken));
      if (this.get("who") !== refused) ["anon", "session"].forEach((k) => this.set(k, null));
      s = await start(undefined);
    }
    if (stale()) return this.ensureSession();
    this.own(s, refused);
    this.session = s;
    this.set("session", s.subject.kind === "anonymous" ? JSON.stringify({ ...s, locale: locale ?? null }) : null);
    return s;
  }

  private async request<T>(method: string, path: string, body?: unknown, auth = true, retried = false, as: "json" | "blob" = "json", cache?: RequestCache): Promise<T> {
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
        cache,
      });
    } catch {
      throw new ApiError(0, "network", "network error");
    }
    if (res.status === 401 && auth && !retried) {
      this.session = null;
      this.set("session", null);
      return this.request<T>(method, path, body, auth, true, as, cache);
    }
    // A visitor's own answers only: no cache keeps them, so their time is now.
    if (auth) this.clock(res);
    if (!res.ok) throw await this.failure(res);
    if (res.status === 204) return undefined as T;
    if (as === "blob") return (await res.blob()) as T;
    return (await res.json()) as T;
  }

  /** The error of a refused request or stream, read from its body. */
  private async failure(res: Response): Promise<ApiError> {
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
    if (code === "sign_in_required") {
      // The widget became for signed-in users only after its config was read.
      this.signedInOnly = true;
      this.session = null;
      this.set("session", null);
      this.onSignInRequired?.();
    }
    const ra = Number(res.headers.get("retry-after"));
    return new ApiError(res.status, code, message, Number.isFinite(ra) && ra > 0 ? ra : null, res.headers.get("x-request-id"), details);
  }

  /** The visitor read the privacy notice of this version: recorded on the conversation (see PrivacyAck). */
  privacyAck(conversationId: string, version: string): Promise<PrivacyAckResult> {
    return this.request("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/privacy-ack`, { version });
  }
  /** `ack`: the version of the privacy notice the visitor acknowledged, recorded on the new conversation (and needed where the widget asks for it first). */
  createConversation(ack?: string | null): Promise<Conversation> {
    return this.request("POST", "/v1/conversations", ack ? { privacyAckVersion: ack } : {});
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
  /** `ack`: as for createConversation, needed where the widget asks for it before a search. */
  search(query: string, limit = 5, ack?: string | null): Promise<SearchResponse> {
    return this.request("POST", "/v1/search", { query: query.slice(0, 500), limit: Math.min(10, Math.max(1, Math.round(limit))), ...(ack ? { privacyAckVersion: ack } : {}) });
  }
  helpCollections(): Promise<HelpCollectionList> {
    return this.request("GET", "/v1/help/collections");
  }
  helpArticles(p: { collection?: string | undefined; q?: string | undefined; cursor?: string | null | undefined; ack?: string | null | undefined }): Promise<HelpArticleList> {
    const q = new URLSearchParams();
    if (p.collection) q.set("collection", p.collection);
    if (p.q) q.set("q", p.q.slice(0, 500));
    if (p.q && p.ack) q.set("privacyAckVersion", p.ack);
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
  /** A request for a person; `proposalId`: the assistant's offer the visitor accepts (1.0.47), none for the person button. */
  handoff(conversationId: string, proposalId?: string): Promise<HandoffResult> {
    return this.request("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/handoff`, proposalId ? { proposalId } : {});
  }
  /** The visitor cancels their waiting request (1.0.47): the conversation as it is now (unchanged when nothing waits). */
  cancelHandoff(conversationId: string): Promise<Conversation> {
    return this.request("POST", `/v1/conversations/${encodeURIComponent(conversationId)}/handoff/cancel`);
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
   * `onConnection(true)` while the stream is down (the browser is offline, or reconnects keep failing), false once it is back.
   */
  async streamRun(runId: string, onEvent: (e: RunEvent) => void, signal: AbortSignal, onConnection?: (lost: boolean) => void): Promise<void> {
    let lastSeq = 0;
    let attempt = 0;
    let lost = false;
    const setLost = (v: boolean) => {
      if (v !== lost) onConnection?.((lost = v));
    };
    while (!signal.aborted) {
      // One attempt: also ended when the stream stays silent (the server sends a keepalive every 15 s), or when
      // the browser goes offline (a stalled connection may never fail by itself): it resumes once back online.
      const attemptAbort = new AbortController();
      const stop = () => attemptAbort.abort();
      signal.addEventListener("abort", stop, { once: true });
      window.addEventListener("offline", stop);
      let silence = 0;
      const alive = () => {
        clearTimeout(silence);
        silence = setTimeout(stop, STREAM_SILENCE_MS);
      };
      try {
        const session = await this.ensureSession();
        alive();
        const res = await fetch(`${this.base}/v1/runs/${encodeURIComponent(runId)}/events`, {
          headers: { authorization: `Bearer ${session.token}`, accept: "text/event-stream", ...(lastSeq ? { "last-event-id": String(lastSeq) } : {}) },
          credentials: "omit",
          signal: attemptAbort.signal,
        });
        if (res.status === 401) {
          this.session = null;
          this.set("session", null);
          throw new ApiError(401, "unauthorized", "session expired");
        }
        // A refusal such as sign_in_required keeps its code, so the widget can show why.
        if (!res.ok) throw await this.failure(res);
        if (!res.body) throw new ApiError(res.status, "stream_failed", `stream failed (${res.status})`);
        attempt = 0;
        setLost(false);
        for await (const e of parseSse(res.body, alive)) {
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
        if (offline()) {
          // Offline: attempts do not count; the stream resumes when the browser is back online.
          setLost(true);
          await backOnline(signal);
          continue;
        }
        if (++attempt > 6) throw err instanceof ApiError ? err : new ApiError(0, "network", "network error");
        if (attempt > 1) setLost(true);
        await pause(Math.min(8000, 400 * 2 ** attempt), signal);
      } finally {
        clearTimeout(silence);
        signal.removeEventListener("abort", stop);
        window.removeEventListener("offline", stop);
      }
    }
  }

  /**
   * Follow a conversation's events (a person joining, their replies) until
   * `signal` aborts. Reconnects with Last-Event-ID, so nothing is missed.
   * Rejects when the visitor must sign in (`sign_in_required`) or the conversation cannot be followed (403, 404).
   * `from`: a position from an earlier stream (e.g. on the previous page); `onPosition` hears each one, also where a stream starts.
   */
  async followConversation(
    conversationId: string,
    onEvent: (e: ConversationEvent) => void,
    signal: AbortSignal,
    from: string | null = null,
    onPosition?: (id: string) => void,
  ): Promise<void> {
    let lastId: string | null = from && /^\d+$/.test(from) ? from : null;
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
        if (!res.ok) throw await this.failure(res);
        if (!res.body) throw new ApiError(res.status, "stream_failed", `stream failed (${res.status})`);
        this.clock(res);
        attempt = 0;
        for await (const e of parseSse(res.body)) {
          if (e.id) lastId = e.id;
          if (e.data) onEvent(JSON.parse(e.data) as ConversationEvent);
          // Also the position the stream starts from (its session is this visitor's).
          if (e.id) onPosition?.(e.id);
        }
      } catch (err) {
        if (signal.aborted) return;
        // Retrying cannot help: the caller shows the sign-in screen.
        if (needsSignIn(err)) throw err;
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) throw err;
        attempt++;
      }
      // The server ends streams after a few minutes; reconnect (with backoff after errors).
      await pause(attempt ? Math.min(30_000, 500 * 2 ** attempt) : 100, signal);
    }
  }
}

/** Minimal SSE parser over a fetch body (works where EventSource cannot send headers); `onRead` hears every chunk, keepalives too. */
export async function* parseSse(body: ReadableStream<Uint8Array>, onRead?: () => void): AsyncGenerator<{ event: string; data: string; id: string | null }> {
  const reader = body.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>).getReader();
  let buf = "";
  let event = "message";
  let data: string[] = [];
  let id: string | null = null;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      onRead?.();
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
