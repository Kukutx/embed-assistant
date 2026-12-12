// The conversation logic without a DOM (Node environment): a scripted client and a recording view.
import type { Conversation, ConversationEvent, Message, PublicWidgetConfig, RunEvent } from "@m-ai-a/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatController, type ChatDeps, type ChatView } from "../src/chat/controller.js";
import { EXPIRY_CHECK_MS, HANDOFF_NOTE_MAX_MS } from "../src/chat/human.js";
import { ApiError, type Client } from "../src/client.js";
import { STRINGS } from "../src/i18n/index.js";
import type { ToolRegistration } from "../src/shared.js";

const T = STRINGS.en;
const NOW = "2026-11-30T10:39:00.000Z";
const TEXT = "The office is open **Monday to Friday** [1].";
const CITATIONS = [{ index: 1, documentId: "doc_1", title: "Opening hours", url: "https://example.org/hours", snippet: "" }];

const msg = (m: Partial<Message> & Pick<Message, "id" | "role" | "content">): Message => ({ conversationId: "conv_1", citations: [], status: "complete", feedback: null, createdAt: NOW, ...m });
const conv = (c: Partial<Conversation> = {}): Conversation => ({ id: "conv_1", title: null, createdAt: NOW, updatedAt: NOW, ...c });
const ev = (type: RunEvent["type"], data: unknown) => ({ seq: 1, runId: "run_1", ts: NOW, type, data }) as RunEvent;
const cev = (type: ConversationEvent["type"], data: unknown) => ({ id: 1, conversationId: "conv_1", ts: NOW, type, data }) as ConversationEvent;

const ANSWER = [
  ev("retrieval.completed", { sources: CITATIONS }),
  ev("message.started", { messageId: "msg_a" }),
  ev("message.delta", { messageId: "msg_a", text: TEXT }),
  ev("message.completed", { message: msg({ id: "msg_a", role: "assistant", content: TEXT, citations: CITATIONS }) }),
  ev("message.suggestions", { messageId: "msg_a", suggestions: ["And on Saturday?"] }),
  ev("run.completed", { usage: null }),
];

/**
 * Web Locks as browsers give them, shared by the "tabs" of a test: one holder per name until its callback
 * settles, then the next request in order; callbacks run in a later task. `ifAvailable` gets null when the
 * lock is held or asked for; an aborted request leaves the queue. `waiting(name)`: the requests still queued;
 * `drop(name)`: the holder's page is closed (its lock is freed, whatever its callback still does).
 */
function fakeLocks() {
  type Req = { cb: (lock: { name: string } | null) => unknown; done: (v: Promise<unknown>) => void };
  const queues = new Map<string, Req[]>();
  const held = new Map<string, object>();
  const queue = (name: string) => queues.get(name) ?? queues.set(name, []).get(name)!;
  const later = <T>(f: () => T) => new Promise<T>((r) => setTimeout(() => r(f())));
  const next = (name: string) => {
    const r = held.has(name) ? undefined : queue(name).shift();
    if (!r) return;
    const holder = {};
    held.set(name, holder);
    const p = later(() => r.cb({ name }));
    r.done(p);
    void p
      .catch(() => {})
      .then(() => {
        if (held.get(name) !== holder) return;
        held.delete(name);
        next(name);
      });
  };
  return {
    waiting: (name: string) => queue(name).length,
    drop(name: string) {
      held.delete(name);
      next(name);
    },
    request(name: string, ...args: unknown[]): Promise<unknown> {
      const cb = args.pop() as Req["cb"];
      const o = (args[0] ?? {}) as { ifAvailable?: boolean; signal?: AbortSignal };
      if (o.ifAvailable && o.signal) return Promise.reject(new DOMException("signal with ifAvailable", "NotSupportedError"));
      if (o.ifAvailable && (held.has(name) || queue(name).length)) return later(() => cb(null));
      if (o.signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
      return new Promise((done, fail) => {
        const r = { cb, done };
        queue(name).push(r);
        o.signal?.addEventListener("abort", () => {
          const q = queue(name);
          if (q.includes(r)) fail(new DOMException("aborted", "AbortError"), q.splice(q.indexOf(r), 1));
        });
        next(name);
      });
    },
  };
}
const locks = () => navigator.locks as unknown as ReturnType<typeof fakeLocks>;
/** Installs Web Locks (or none) for the tests; Node's own differ between versions. Fresh for each test. */
const useLocks = (locks: unknown) => Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
beforeEach(() => useLocks(fakeLocks()));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

interface Setup {
  events?: RunEvent[];
  /** The stream stays open until `stream.end()` or an abort. */
  hold?: boolean;
  tools?: ToolRegistration[];
  messageContent?: boolean;
  stored?: string;
  /** Storage shared with another setup (another tab of the same browser). */
  shared?: Map<string, string>;
  /** The tab's own storage (sessionStorage), kept across a reload of that tab. */
  tab?: Map<string, string>;
  /** The widget keeps its state in the tab's own storage (storage "session"). */
  session?: boolean;
  /** The widget's settings, in English. */
  cfg?: PublicWidgetConfig;
}

function setup(o: Setup = {}) {
  const store = o.shared ?? new Map<string, string>(o.stored ? [["conversation", o.stored]] : []);
  const tab = o.tab ?? new Map<string, string>();
  const at = (w?: string) => (w === "session" || (!w && o.session) ? tab : store);
  const emitted: [string, unknown][] = [];
  const stream = { events: o.events ?? ANSWER, push: (_e: RunEvent) => {}, end: () => {} };
  const conversation = { push: (_e: ConversationEvent) => {} };
  const client = {
    key: (k: string) => `m-ai-a:wgt_1:${k}`,
    get: (k: string, w?: string) => at(w).get(k) ?? null,
    set: (k: string, v: string | null, w?: string) => void (v === null ? at(w).delete(k) : at(w).set(k, v)),
    sweep: vi.fn(),
    newIdempotencyKey: () => "key_1",
    now: () => Date.now(),
    canStart: vi.fn(async () => true),
    createConversation: vi.fn(async () => conv()),
    uploadAttachment: vi.fn(async (_c: string, _b: Blob, name: string) => ({ id: `att_${name}`, mediaType: "image/png", name, size: 1 })),
    createRun: vi.fn(async (c: string, content: string, ..._rest: unknown[]) => ({
      run: { id: "run_1", conversationId: c, status: "running", createdAt: NOW },
      userMessage: msg({ id: "msg_u", role: "user", content }),
    })),
    streamRun: vi.fn(
      (_id: string, onEvent: (e: RunEvent) => void, signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          for (const e of stream.events) onEvent(e);
          if (!o.hold) return resolve();
          stream.push = onEvent;
          stream.end = resolve;
          signal.addEventListener("abort", () => resolve());
        }),
    ),
    cancelRun: vi.fn(async (_id: string) => ({})),
    toolResult: vi.fn(async (_run: string, _body: unknown) => undefined),
    getConversation: vi.fn(async (_id: string) => conv()),
    listMessages: vi.fn(async (_id: string) => ({ items: [] as Message[], nextCursor: null })),
    sendMessage: vi.fn(async (_c: string, content: string) => msg({ id: "msg_p", role: "user", content })),
    attachmentBlob: vi.fn(async (_c: string, _id: string) => new Blob(["png"], { type: "image/png" })),
    handoff: vi.fn(async (_c: string) => ({ message: "A person will answer here.", url: null, requestedAt: NOW })),
    privacyAck: vi.fn(async (_c: string, version: string) => ({ required: true, version, acknowledgedAt: NOW })),
    followConversation: vi.fn(async (_id: string, onEvent: (e: ConversationEvent) => void, _signal: AbortSignal) => {
      conversation.push = onEvent;
    }),
  };
  const view = {
    added: vi.fn(),
    removed: vi.fn(),
    changed: vi.fn(),
    showChat: vi.fn(),
    inChat: vi.fn(() => true),
    refreshHistory: vi.fn(),
    busy: vi.fn(),
    follow: vi.fn(),
    restore: vi.fn(),
    putBack: vi.fn(),
    announce: vi.fn(),
    banner: vi.fn(),
    syncHandoff: vi.fn(),
    modeChanged: vi.fn(),
    cleared: vi.fn(),
    signIn: vi.fn(),
    paused: vi.fn(),
    readPaused: vi.fn(async (): Promise<string | null> => null),
    pausedOnScreen: vi.fn(() => false),
    taken: vi.fn(),
    ackNeeded: vi.fn(() => false),
    ackGiven: vi.fn((_version: string) => false),
    ackVersion: vi.fn((): string | null => null),
    askAck: vi.fn(),
    unread: vi.fn(),
    filesBack: vi.fn(),
    free: vi.fn(),
  } satisfies ChatView;
  const ctx = {
    emit: (e: string, d?: unknown) => void emitted.push([e, d]),
    options: { pageContext: false, messageContent: o.messageContent ?? true },
    tools: new Map((o.tools ?? []).map((t) => [t.name, t])),
  } as unknown as ChatDeps["ctx"];
  const chat = new ChatController({ client: client as unknown as Client, ctx, env: { t: T, ...(o.cfg ? { cfg: o.cfg, lang: "en" } : {}) }, ready: async () => {}, view }, {});
  return { chat, client, view, emitted, store, tab, stream, conversation };
}

const events = (s: ReturnType<typeof setup>, name: string) => s.emitted.filter(([e]) => e === name).map(([, d]) => d);

describe("asking", () => {
  it("streams an answer into a new conversation", async () => {
    const s = setup();
    await s.chat.send("When is the office open?");
    expect(s.client.createConversation).toHaveBeenCalledOnce();
    expect(s.chat.conversationId).toBe("conv_1");
    expect(s.store.get("conversation")).toBe("conv_1");
    const [user, answer] = s.chat.messages;
    expect(user).toMatchObject({ role: "user", id: "msg_u", content: "When is the office open?" });
    expect(answer).toMatchObject({ role: "assistant", id: "msg_a", content: TEXT, status: "complete", phase: null, citations: CITATIONS, suggestions: ["And on Saturday?"] });
    expect(s.chat.running).toBeNull();
    expect(s.view.follow).toHaveBeenCalledOnce();
    expect(s.view.announce).toHaveBeenCalledWith(`${T.answerReady}. The office is open Monday to Friday.`);
    expect(events(s, "message")).toEqual([{ conversationId: "conv_1", messageId: "msg_a", content: TEXT, citations: CITATIONS }]);
    // No page context asked for: only the language and the time zone; no page tools, no attachments.
    const [, , context, key, tools, attachments] = s.client.createRun.mock.calls[0]!;
    expect(context).toEqual({ locale: navigator.language, timeZone: expect.any(String) });
    expect([key, tools, attachments]).toEqual(["key_1", undefined, []]);
  });

  it("sends the host's context, and leaves the answer text out of the event when asked", async () => {
    const s = setup({ messageContent: false });
    s.chat.context = { locale: "it-IT", attributes: { plan: "x".repeat(600) } };
    await s.chat.send("Q");
    expect(s.client.createRun.mock.calls[0]![2]).toEqual({ locale: "it-IT", timeZone: expect.any(String), attributes: { plan: "x".repeat(500) } });
    expect(events(s, "message")).toEqual([{ conversationId: "conv_1", messageId: "msg_a", content: undefined, citations: CITATIONS }]);
  });

  it("uploads attachments with the question", async () => {
    const s = setup();
    const png = new Blob(["png"], { type: "image/png" });
    const pdf = new Blob(["pdf"], { type: "application/pdf" });
    await s.chat.send("Look", false, [
      { blob: png, name: "photo.png", url: "blob:x", image: true },
      { blob: pdf, name: "form.pdf", url: null, image: false },
    ]);
    expect(s.client.createRun.mock.calls[0]![5]).toEqual(["att_photo.png", "att_form.pdf"]);
    expect(s.chat.messages[0]!.images).toEqual([
      { url: "blob:x", name: "photo.png" },
      { blob: pdf, name: "form.pdf", file: true, size: 3 },
    ]);
  });

  it("keeps a failed answer for a retry, which does not repeat the question", async () => {
    const s = setup({ events: [ev("message.started", { messageId: "msg_a" }), ev("message.delta", { messageId: "msg_a", text: "Part" }), ev("run.failed", { code: "model_error", message: "boom" })] });
    await s.chat.send("Q");
    const failed = s.chat.messages[1]!;
    expect(failed).toMatchObject({ status: "failed", error: "boom", retryText: "Q", phase: null });
    s.stream.events = ANSWER;
    s.chat.retry(failed);
    await vi.waitFor(() => expect(s.chat.messages.at(-1)!.status).toBe("complete"));
    expect(s.view.removed).toHaveBeenCalledWith(failed);
    expect(s.chat.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("puts request errors in the visitor's words and tells the host", async () => {
    const s = setup();
    s.client.createRun.mockRejectedValueOnce(new ApiError(503, "model_unavailable", "model unavailable", null, "req_1"));
    await s.chat.send("Q");
    expect(s.chat.messages[1]).toMatchObject({ status: "failed", error: T.errorBudget, retryText: "Q" });
    expect(events(s, "error")).toEqual([{ code: "model_unavailable", message: T.errorBudget, requestId: "req_1" }]);
    expect(s.chat.running).toBeNull();
  });

  it("not signed in: the sign-in screen, the question back in the box, no error for the host", async () => {
    const s = setup();
    s.client.createConversation.mockRejectedValueOnce(new ApiError(403, "sign_in_required", "sign in"));
    await s.chat.send("Where is my application?");
    expect(s.view.signIn).toHaveBeenCalledOnce();
    expect(s.view.restore).toHaveBeenCalledWith("Where is my application?");
    expect(s.chat.messages).toEqual([]);
    expect(s.client.createRun).not.toHaveBeenCalled();
    expect(events(s, "error")).toEqual([]);
    expect(s.chat.running).toBeNull();

    // The same refusal while a conversation loads.
    s.client.listMessages.mockRejectedValueOnce(new ApiError(403, "sign_in_required", "sign in"));
    await s.chat.load("conv_old");
    expect(s.view.signIn).toHaveBeenCalledTimes(2);
    expect(s.view.banner).not.toHaveBeenCalled();

    // And from the answer's stream (the settings changed while it was being written).
    s.client.streamRun.mockRejectedValueOnce(new ApiError(403, "sign_in_required", "sign in"));
    await s.chat.send("And on Saturday?");
    expect(s.view.signIn).toHaveBeenCalledTimes(3);
    expect(s.view.restore).toHaveBeenLastCalledWith("And on Saturday?");
    expect(events(s, "error")).toEqual([]);
  });

  it("the paused view on screen: nothing is asked, nothing changes in the conversation (1.0.46)", async () => {
    const s = setup();
    s.view.pausedOnScreen.mockReturnValue(true);
    await s.chat.send("Ci siete?");
    expect(s.client.createConversation).not.toHaveBeenCalled();
    expect(s.client.createRun).not.toHaveBeenCalled();
    expect(s.chat.messages).toEqual([]);
    expect(s.view.restore).not.toHaveBeenCalled();
  });

  it("paused: the paused view, the question kept as not sent and back in the box with its files, no error for the host", async () => {
    const s = setup();
    const shown = (x: typeof s) => x.chat.messages.map((m) => [m.role, m.content, m.unsent ?? false]);
    s.client.createConversation.mockRejectedValueOnce(new ApiError(403, "widget_paused", "paused"));
    await s.chat.send("Where is my parcel?");
    expect(s.view.paused).toHaveBeenCalledExactlyOnceWith();
    expect(s.view.restore).toHaveBeenCalledWith("Where is my parcel?");
    expect(shown(s)).toEqual([["user", "Where is my parcel?", true]]);
    expect(s.view.changed).toHaveBeenCalledWith(s.chat.messages[0]);
    expect(s.client.createRun).not.toHaveBeenCalled();
    expect(events(s, "error")).toEqual([]);
    expect(s.chat.running).toBeNull();

    // Refused at the question (the conversation was there before the pause), with a file: the question not sent before
    // gives way to it.
    const png = { blob: new Blob(["png"], { type: "image/png" }), name: "photo.png", url: "blob:x", image: true };
    s.client.createRun.mockRejectedValueOnce(new ApiError(403, "widget_paused", "paused"));
    await s.chat.send("And now?", false, [png]);
    expect(s.view.paused).toHaveBeenCalledTimes(2);
    expect(s.view.filesBack).toHaveBeenCalledWith([png], "And now?", false);
    expect(shown(s)).toEqual([["user", "And now?", true]]);
    expect(s.chat.messages[0]!.images).toEqual([{ url: "blob:x", name: "photo.png" }]);
    expect(events(s, "error")).toEqual([]);
    expect(s.view.banner).not.toHaveBeenCalled();

    // Running again: the question sent from the box replaces the one not sent, once.
    await s.chat.send("And now?");
    expect(shown(s)).toEqual([
      ["user", "And now?", false],
      ["assistant", TEXT, false],
    ]);
  });

  it("a failed answer asked again and refused by a pause: its question is kept as not sent, unless the server has it (1.0.46)", async () => {
    const s = setup();
    const shown = () => s.chat.messages.map((m) => [m.role, m.content, m.unsent ?? false]);
    s.client.createConversation.mockRejectedValueOnce(new ApiError(0, "network", "network error"));
    await s.chat.send("Q");
    const failed = s.chat.messages[1]!;
    expect(failed).toMatchObject({ status: "failed", retryText: "Q" });
    s.client.createConversation.mockRejectedValueOnce(new ApiError(403, "widget_paused", "paused"));
    s.chat.retry(failed);
    await vi.waitFor(() => expect(s.view.paused).toHaveBeenCalledOnce());
    expect(shown()).toEqual([["user", "Q", true]]);
    expect(s.view.changed).toHaveBeenCalledWith(s.chat.messages[0]);
    // Running again: sent from the box, the question shows once.
    await s.chat.send("Q");
    expect(shown()).toEqual([
      ["user", "Q", false],
      ["assistant", TEXT, false],
    ]);

    // The server has the question (the answer failed after it was taken): asked again and refused, it is not marked.
    const t = setup({ events: [ev("run.failed", { code: "model_error", message: "boom" })] });
    await t.chat.send("Q");
    expect(t.chat.messages[0]!.id).toBe("msg_u");
    t.client.createRun.mockRejectedValueOnce(new ApiError(403, "widget_paused", "paused"));
    t.chat.retry(t.chat.messages[1]!);
    await vi.waitFor(() => expect(t.view.paused).toHaveBeenCalledOnce());
    expect(t.chat.messages.map((m) => [m.role, m.unsent ?? false])).toEqual([["user", false]]);
  });

  it("a question not sent gives way to any message sent next, also to a person who took the conversation over", async () => {
    const s = setup({ stored: "conv_1" });
    s.client.createRun.mockRejectedValueOnce(new ApiError(403, "widget_paused", "paused"));
    await s.chat.send("Where is my parcel?");
    expect(s.chat.messages.map((m) => m.unsent)).toEqual([true]);
    s.chat.human.mode = "human";
    await s.chat.send("Hello, are you there?");
    expect(s.client.sendMessage).toHaveBeenCalledOnce();
    expect(s.chat.messages.some((m) => m.unsent)).toBe(false);
  });

  it("paused after the question was taken (it waited for a place): the paused view, the question kept (the server has it) and back in the box", async () => {
    const s = setup({ events: [ev("run.started", { modelAlias: "standard" }), ev("run.cancelled", { reason: "widget_paused", message: "The assistant is paused for now." })] });
    await s.chat.send("Where is my parcel?");
    expect(s.view.paused).toHaveBeenCalledExactlyOnceWith();
    expect(s.view.restore).toHaveBeenCalledWith("Where is my parcel?");
    expect(s.chat.messages.map((m) => [m.role, m.id, m.content, m.unsent])).toEqual([["user", "msg_u", "Where is my parcel?", undefined]]);
    expect(events(s, "error")).toEqual([]);
    expect(s.chat.running).toBeNull();
    // Another failure stays a failed answer with its Retry, as before.
    s.view.paused.mockClear();
    const t = setup({ events: [ev("run.failed", { code: "model_error", message: "No model answered." })] });
    await t.chat.send("Where is my parcel?");
    expect(t.view.paused).not.toHaveBeenCalled();
    expect(t.chat.messages.map((m) => [m.role, m.status])).toEqual([
      ["user", "complete"],
      ["assistant", "failed"],
    ]);
    // Stopped for another reason (the visitor, a person taking over): a stopped answer, as before.
    const u = setup({ events: [ev("run.started", { modelAlias: "standard" }), ev("run.cancelled", {})] });
    await u.chat.send("Where is my parcel?");
    expect(u.view.paused).not.toHaveBeenCalled();
    expect(u.chat.messages.map((m) => [m.role, m.status])).toEqual([
      ["user", "complete"],
      ["assistant", "cancelled"],
    ]);
  });

  it("paused after something was shown for the question: the stopped answer stays, with the pause's notice", async () => {
    const PAUSED = ev("run.cancelled", { reason: "widget_paused", message: "The assistant is paused for now." });
    const confirm = ev("tool.input_required", { callId: "c1", name: "cancel_order", title: "Cancelling your order", kind: "confirmation", input: { orderId: "A-42" }, timeoutMs: 120000 });
    // Text streamed, then an action the visitor was asked to confirm: the action was not done.
    const s = setup({ events: [ev("message.started", { messageId: "msg_a" }), ev("message.delta", { messageId: "msg_a", text: "Let me cancel it." }), confirm, PAUSED] });
    await s.chat.send("Please cancel order A-42");
    expect(s.view.paused).toHaveBeenCalledExactlyOnceWith(true);
    expect(s.view.restore).not.toHaveBeenCalled();
    expect(s.chat.messages.map((m) => [m.role, m.status, m.content])).toEqual([
      ["user", "complete", "Please cancel order A-42"],
      ["assistant", "cancelled", "Let me cancel it."],
    ]);
    const vm = s.chat.messages[1]!;
    expect(vm.confirm).toBeNull();
    expect(vm.tools).toEqual([{ callId: "c1", title: "Cancelling your order", state: "stopped" }]);
    // The pause's notice goes under it.
    expect(vm.paused).toBe(true);
    expect(events(s, "error")).toEqual([]);
    expect(s.chat.running).toBeNull();

    // No text, but a step done (a page tool ran): kept as well.
    const t = setup({ events: [ev("tool.started", { callId: "c2", name: "search_knowledge", title: "Searching" }), ev("tool.completed", { callId: "c2", name: "search_knowledge", isError: false }), PAUSED] });
    await t.chat.send("Where is my parcel?");
    expect(t.view.paused).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.chat.messages.map((m) => [m.role, m.status])).toEqual([
      ["user", "complete"],
      ["assistant", "cancelled"],
    ]);
    expect(t.chat.messages[1]!.tools[0]!.state).toBe("done");

    // Only a step asked for and not done: nothing was shown, the question stays without an answer and goes back to the box.
    const u = setup({ events: [confirm, PAUSED] });
    await u.chat.send("Please cancel order A-42");
    expect(u.view.paused).toHaveBeenCalledExactlyOnceWith();
    expect(u.view.restore).toHaveBeenCalledWith("Please cancel order A-42");
    expect(u.chat.messages.map((m) => [m.role, m.content])).toEqual([["user", "Please cancel order A-42"]]);

    // A complete answer stays complete: no banner, nothing put back.
    const v = setup({ events: [...ANSWER.slice(0, 4), PAUSED] });
    await v.chat.send("When is the office open?");
    expect(v.view.paused).not.toHaveBeenCalled();
    expect(v.chat.messages[1]).toMatchObject({ status: "complete", content: TEXT });
  });

  it("an action approved before the pause stopped the answer (the approval taken, then the stop): stopped, not under way", async () => {
    const s = setup({
      hold: true,
      events: [
        ev("message.started", { messageId: "msg_a" }),
        ev("message.delta", { messageId: "msg_a", text: "Let me cancel it." }),
        ev("tool.input_required", { callId: "c1", name: "cancel_order", title: "Cancelling your order", kind: "confirmation", input: {}, timeoutMs: 120000 }),
      ],
    });
    const asking = s.chat.send("Please cancel order A-42");
    await vi.waitFor(() => expect(s.chat.messages[1]?.confirm).not.toBeNull());
    const vm = s.chat.messages[1]!;
    await s.chat.decide(vm, true);
    expect(vm.tools[0]!.state).toBe("running");
    // The server checks the pause right after the approval: the action is not performed.
    s.stream.push(ev("run.cancelled", { reason: "widget_paused", message: "The assistant is paused for now." }));
    s.stream.end();
    await asking;
    expect(vm.tools[0]!.state).toBe("stopped");
    expect(vm.paused).toBe(true);
  });

  it("stopped by the visitor or a person taking over: a step under way stays as it is (it may have been done), one waiting is stopped", async () => {
    const s = setup({
      events: [
        ev("message.started", { messageId: "msg_a" }),
        ev("tool.started", { callId: "c1", name: "get_order_status", title: "Checking your order" }),
        ev("tool.input_required", { callId: "c2", name: "cancel_order", title: "Cancelling your order", kind: "confirmation", input: {}, timeoutMs: 120000 }),
        ev("run.cancelled", {}),
      ],
    });
    await s.chat.send("Where is my order?");
    const vm = s.chat.messages[1]!;
    expect(vm.status).toBe("cancelled");
    expect(vm.tools.map((x) => x.state)).toEqual(["running", "stopped"]);
    expect(vm.paused).toBeUndefined();
    expect(s.view.paused).not.toHaveBeenCalled();
  });

  it("the server takes a question: the pause an earlier answer was stopped by is over, its notice goes", async () => {
    const PAUSED = ev("run.cancelled", { reason: "widget_paused", message: "The assistant is paused for now." });
    const s = setup({ events: [ev("message.started", { messageId: "msg_a" }), ev("message.delta", { messageId: "msg_a", text: "Let me look." }), PAUSED] });
    await s.chat.send("Where is my parcel?");
    const stopped = s.chat.messages[1]!;
    expect(stopped.paused).toBe(true);
    expect(s.view.taken).toHaveBeenCalledOnce();
    s.view.changed.mockClear();
    s.stream.events = ANSWER;
    await s.chat.send("And now?");
    expect(stopped.paused).toBe(false);
    expect(s.view.changed).toHaveBeenCalledWith(stopped);
    expect(s.view.taken).toHaveBeenCalledTimes(2);
    // Refused (still paused): nothing is taken.
    s.client.createRun.mockRejectedValueOnce(new ApiError(403, "widget_paused", "paused"));
    await s.chat.send("Again?");
    expect(s.view.taken).toHaveBeenCalledTimes(2);
  });

  it("an action approved just as the pause stops the answer stays stopped, not under way", async () => {
    const s = setup({
      hold: true,
      events: [
        ev("message.started", { messageId: "msg_a" }),
        ev("message.delta", { messageId: "msg_a", text: "Let me cancel it." }),
        ev("tool.input_required", { callId: "c1", name: "cancel_order", title: "Cancelling your order", kind: "confirmation", input: {}, timeoutMs: 120000 }),
      ],
    });
    const asking = s.chat.send("Please cancel order A-42");
    await vi.waitFor(() => expect(s.chat.messages[1]?.confirm).not.toBeNull());
    const vm = s.chat.messages[1]!;
    const sent = deferred<undefined>();
    s.client.toolResult.mockReturnValueOnce(sent.promise);
    const deciding = s.chat.decide(vm, true);
    // The run ends (paused) before the approval's answer arrives.
    s.stream.push(ev("run.cancelled", { reason: "widget_paused", message: "The assistant is paused for now." }));
    s.stream.end();
    sent.resolve(undefined);
    await deciding;
    await asking;
    expect(vm.tools[0]!.state).toBe("stopped");
    expect(s.view.paused).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("starts a new conversation when the stored one was deleted", async () => {
    const s = setup({ stored: "conv_old" });
    s.client.createRun.mockRejectedValueOnce(new ApiError(404, "not_found", "gone"));
    await s.chat.send("Q");
    expect(s.client.createRun.mock.calls.map((c) => c[0])).toEqual(["conv_old", "conv_1"]);
    expect(s.store.get("conversation")).toBe("conv_1");
    expect(s.chat.messages[1]!.status).toBe("complete");
  });

  it("translates the built-in steps and reports tools to the host", async () => {
    const s = setup({
      events: [
        ev("tool.started", { callId: "c1", name: "search_knowledge", title: "Searching the knowledge base" }),
        ev("tool.completed", { callId: "c1", name: "search_knowledge", isError: false }),
        ...ANSWER,
      ],
    });
    await s.chat.send("Q");
    expect(s.chat.messages[1]!.tools).toEqual([{ callId: "c1", title: T.stepSearch, state: "done" }]);
    expect(events(s, "tool")).toEqual([
      { name: "search_knowledge", title: "Searching the knowledge base", state: "started" },
      { name: "search_knowledge", state: "completed" },
    ]);
  });
});

describe("stopping", () => {
  it("asks the server to stop the answer", async () => {
    const s = setup({ hold: true, events: [ev("message.started", { messageId: "msg_a" })] });
    const asking = s.chat.send("Q");
    await vi.waitFor(() => expect(s.chat.running?.runId).toBe("run_1"));
    await s.chat.stop();
    expect(s.client.cancelRun).toHaveBeenCalledWith("run_1");
    s.stream.push(ev("run.cancelled", {}));
    s.stream.end();
    await asking;
    expect(s.chat.messages[1]!.status).toBe("cancelled");
    expect(s.chat.running).toBeNull();
  });

  it("stops locally when the server cannot be reached", async () => {
    const s = setup({ hold: true, events: [] });
    s.client.cancelRun.mockRejectedValueOnce(new ApiError(0, "network", "network error"));
    const asking = s.chat.send("Q");
    await vi.waitFor(() => expect(s.chat.running?.runId).toBe("run_1"));
    await s.chat.stop();
    await asking;
    expect(s.chat.messages[1]!.status).toBe("cancelled");
  });

  it("a stop before the run is known also stops it on the server, so the next question is taken", async () => {
    const s = setup();
    const created = deferred<Awaited<ReturnType<Client["createRun"]>>>();
    s.client.createRun.mockReturnValueOnce(created.promise);
    const asking = s.chat.send("Q");
    await vi.waitFor(() => expect(s.client.createRun).toHaveBeenCalledOnce());
    await s.chat.stop();
    created.resolve({ run: { id: "run_1", conversationId: "conv_1", status: "running", createdAt: NOW }, userMessage: msg({ id: "msg_u", role: "user", content: "Q" }) });
    await asking;
    expect(s.client.cancelRun).toHaveBeenCalledWith("run_1");
    expect(s.client.streamRun).not.toHaveBeenCalled();
    expect(s.chat.messages[1]).toMatchObject({ status: "cancelled", phase: null });
    expect(s.chat.running).toBeNull();
  });
});

describe("after the answer, while the follow-up questions come", () => {
  const ANSWERED = ANSWER.slice(0, 4); // up to message.completed: the run is still open

  it("the visitor can ask again at once; the question goes when the previous run ends", async () => {
    const s = setup({ hold: true, events: ANSWERED });
    const first = s.chat.send("Q1");
    await vi.waitFor(() => expect(s.chat.messages[1]!.status).toBe("complete"));
    // Answer complete: read out, the host told, the send button back, nothing left to stop.
    expect(s.chat.answering).toBe(false);
    expect(s.chat.running).not.toBeNull();
    expect(s.view.busy).toHaveBeenCalledTimes(2);
    expect(s.view.announce).toHaveBeenCalledOnce();
    expect(events(s, "message")).toHaveLength(1);
    await s.chat.stop();
    expect(s.client.cancelRun).not.toHaveBeenCalled();

    const second = s.chat.send("Q2");
    await vi.waitFor(() => expect(s.chat.messages.map((m) => m.content)).toEqual(["Q1", TEXT, "Q2", ""]));
    expect(s.chat.answering).toBe(true);
    expect(s.client.createRun).toHaveBeenCalledOnce(); // waits: one run at a time per conversation
    const previousStream = s.stream.end;
    s.stream.push(ev("message.suggestions", { messageId: "msg_a", suggestions: ["And on Saturday?"] }));
    s.stream.push(ev("run.completed", { usage: null }));
    previousStream();
    await first;
    await vi.waitFor(() => expect(s.client.createRun).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(s.chat.messages[3]!.status).toBe("complete"));
    s.stream.end();
    await second;
    // Each answer read out and reported once; no error.
    expect(s.view.announce).toHaveBeenCalledTimes(2);
    expect(events(s, "message")).toHaveLength(2);
    expect(events(s, "error")).toEqual([]);
    expect(s.chat.running).toBeNull();
  });

  it("a server that takes the next question at once: it starts without waiting, and late suggestions are dropped", async () => {
    const s = setup({ hold: true, events: ANSWERED });
    const first = s.chat.send("Q1");
    await vi.waitFor(() => expect(s.chat.messages[1]!.status).toBe("complete"));
    const previous = s.stream.push;
    s.stream.events = [];
    const second = s.chat.send("Q2");
    await vi.waitFor(() => expect(s.client.createRun).toHaveBeenCalledTimes(2));
    // The first answer's follow-up questions and end arrive after the next question: they leave the new answer alone.
    previous(ev("message.suggestions", { messageId: "msg_a", suggestions: ["Late?"] }));
    previous(ev("run.completed", { usage: null }));
    expect(s.chat.messages[1]!.suggestions).toEqual([]);
    expect(s.chat.messages[3]).toMatchObject({ status: "streaming", content: "", suggestions: [] });
    expect(s.chat.answering).toBe(true);
    for (const e of ANSWER) s.stream.push(e);
    expect(s.chat.messages[3]).toMatchObject({ status: "complete", content: TEXT, suggestions: ["And on Saturday?"] });
    s.stream.end();
    await second;
    s.chat.disconnect();
    await first;
  });

  it("stopping the waiting question cancels only that question", async () => {
    const s = setup();
    const open = oneRunAtATime(s);
    const first = s.chat.send("Q1");
    await vi.waitFor(() => expect(s.chat.messages[1]!.status).toBe("complete"));
    const second = s.chat.send("Q2");
    await vi.waitFor(() => expect(s.chat.messages[3]!.phase).toBe("searching"));
    await vi.waitFor(() => expect(s.client.createRun).toHaveBeenCalledTimes(2)); // refused: one run at a time
    await s.chat.stop();
    await second;
    expect(s.client.streamRun).toHaveBeenCalledOnce();
    expect(s.chat.running?.runId).toBe("run_1"); // still open for its follow-up questions
    open[0]!();
    await first;
    expect(s.chat.messages.map((m) => m.status)).toEqual(["complete", "complete", "complete", "cancelled"]);
    expect(s.chat.running).toBeNull();
  });

  /** The server's rule: one active run per conversation (409 otherwise). A run ends with `end()` or a cancel; a visitor who stops listening does not end it. */
  function oneRunAtATime(s: ReturnType<typeof setup>) {
    let active: string | null = null;
    let n = 0;
    const open: (() => void)[] = [];
    s.client.createRun.mockImplementation(async (c: string, content: string) => {
      if (active) throw new ApiError(409, "conflict", "an answer is already being generated in this conversation");
      active = `run_${++n}`;
      return { run: { id: active, conversationId: c, status: "running", createdAt: NOW }, userMessage: msg({ id: `msg_u${n}`, role: "user", content }) };
    });
    s.client.streamRun.mockImplementation(
      (id: string, onEvent: (e: RunEvent) => void, signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          for (const e of ANSWERED) onEvent(e);
          open.push(() => {
            onEvent(ev("run.completed", { usage: null }));
            if (active === id) active = null;
            resolve();
          });
          signal.addEventListener("abort", () => resolve());
        }),
    );
    s.client.cancelRun.mockImplementation(async (id: string) => {
      if (active === id) active = null;
      return {};
    });
    return open;
  }

  it("stopping a question that waits for the previous run: the next one still waits, and is taken", async () => {
    const s = setup();
    const open = oneRunAtATime(s);
    const first = s.chat.send("Q1");
    await vi.waitFor(() => expect(s.chat.messages[1]!.status).toBe("complete"));
    const second = s.chat.send("Q2");
    await vi.waitFor(() => expect(s.chat.answering).toBe(true));
    await s.chat.stop();
    await second;
    expect(s.chat.messages[3]!.status).toBe("cancelled");
    // The previous run is still open on the server: it is again the one under way.
    expect(s.chat.running?.runId).toBe("run_1");
    expect(s.chat.answering).toBe(false);
    const third = s.chat.send("Q3");
    await vi.waitFor(() => expect(s.chat.answering).toBe(true));
    expect(s.client.streamRun).toHaveBeenCalledOnce();
    open[0]!();
    await first;
    await vi.waitFor(() => expect(s.chat.messages.at(-1)!.status).toBe("complete"));
    open[1]!();
    await third;
    expect(s.client.streamRun).toHaveBeenCalledTimes(2);
    // Asked again with the same key: the server cannot take it twice.
    expect(new Set(s.client.createRun.mock.calls.map((c) => c[3]))).toEqual(new Set(["key_1"]));
    expect(events(s, "error")).toEqual([]);
    expect(s.chat.running).toBeNull();
  });

  it("opening another conversation does not wait for the previous run's follow-up questions", async () => {
    const s = setup();
    const open = oneRunAtATime(s);
    const first = s.chat.send("Q1");
    await vi.waitFor(() => expect(s.chat.messages[1]!.status).toBe("complete"));
    await s.chat.load("conv_2");
    expect(s.client.listMessages).toHaveBeenCalledWith("conv_2");
    expect(s.chat.conversationId).toBe("conv_2");
    open[0]!();
    await first;
  });

  it("Retry on an older failed answer while another is being written: nothing is lost", async () => {
    const s = setup({ hold: true, events: [ev("message.started", { messageId: "msg_b" })] });
    s.client.createRun.mockRejectedValueOnce(new ApiError(0, "network", "network error"));
    await s.chat.send("Q1");
    const failed = s.chat.messages[1]!;
    const second = s.chat.send("Q2");
    await vi.waitFor(() => expect(s.client.streamRun).toHaveBeenCalledOnce());
    s.chat.retry(failed);
    expect(s.chat.messages).toContain(failed);
    expect(s.client.createRun).toHaveBeenCalledTimes(2);
    await s.chat.stop();
    await second;
  });

  it("two messages to the person when they hand back: the first goes to the assistant, the second back to the box", async () => {
    const s = setup({ hold: true, events: [ev("message.started", { messageId: "msg_b" })] });
    s.chat.setConversation("conv_1");
    s.chat.human.setMode("human", "Maria", false);
    const gate: (() => void)[] = [];
    s.client.sendMessage.mockImplementation(() => new Promise((_, reject) => gate.push(() => reject(new ApiError(409, "conflict", "not in human mode")))));
    void s.chat.send("A");
    void s.chat.send("B");
    await vi.waitFor(() => expect(gate).toHaveLength(2));
    gate[0]!();
    await vi.waitFor(() => expect(s.chat.answering).toBe(true));
    gate[1]!();
    await vi.waitFor(() => expect(s.view.putBack).toHaveBeenCalledWith("B"));
    expect(s.chat.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["A"]);
    await s.chat.stop();
  });

  it("an error after the answer arrived leaves it complete, and the host hears none", async () => {
    const s = setup({ events: [...ANSWERED, ev("run.failed", { code: "internal_error", message: "boom" })] });
    await s.chat.send("Q1");
    expect(s.chat.messages[1]).toMatchObject({ status: "complete", content: TEXT, citations: CITATIONS });
    s.client.streamRun.mockImplementationOnce(async (_id, onEvent) => {
      for (const e of ANSWERED) onEvent(e);
      throw new ApiError(0, "network", "network error");
    });
    await s.chat.send("Q2");
    expect(s.chat.messages[3]).toMatchObject({ status: "complete", content: TEXT });
    expect(events(s, "error")).toEqual([]);
  });

  /** The page's own pagehide and pageshow (back/forward cache), for the controller made next. */
  function page() {
    const p = new EventTarget();
    vi.stubGlobal("addEventListener", p.addEventListener.bind(p));
    const fire = (type: string) => p.dispatchEvent(Object.assign(new Event(type), { persisted: true }));
    return { hide: () => fire("pagehide"), show: () => fire("pageshow") };
  }

  it("a page put in the back/forward cache while its question is being sent (files, then the question): it goes on once shown again", async () => {
    const pg = page();
    try {
      const s = setup();
      const uploaded = deferred<void>();
      const created = deferred<void>();
      const upload = s.client.uploadAttachment.getMockImplementation()!;
      const createRun = s.client.createRun.getMockImplementation()!;
      s.client.uploadAttachment.mockImplementationOnce((c: string, b: Blob, name: string) => uploaded.promise.then(() => upload(c, b, name)));
      s.client.createRun.mockImplementationOnce((c: string, content: string) => created.promise.then(() => createRun(c, content)));
      const asked = s.chat.send("Q", false, [{ blob: new Blob(["png"]), name: "photo.png", url: null, image: true }]);
      await vi.waitFor(() => expect(s.client.uploadAttachment).toHaveBeenCalledOnce());
      pg.hide(); // the file uploads
      pg.show();
      uploaded.resolve();
      await vi.waitFor(() => expect(s.client.createRun).toHaveBeenCalledOnce());
      pg.hide(); // the question is sent
      pg.show();
      created.resolve();
      await asked;
      expect(s.client.cancelRun).not.toHaveBeenCalled();
      expect(s.client.streamRun).toHaveBeenCalledOnce();
      expect(s.chat.messages[1]).toMatchObject({ status: "complete", content: TEXT });
      expect(s.client.listMessages).not.toHaveBeenCalled(); // nothing to follow again: it was not under way yet
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a page put in the back/forward cache while its question waits for the answer before it: it is asked once that answer ends", async () => {
    const pg = page();
    try {
      const s = setup();
      const open = oneRunAtATime(s);
      const first = s.chat.send("Q1");
      await vi.waitFor(() => expect(s.chat.messages[1]!.status).toBe("complete"));
      const second = s.chat.send("Q2");
      await vi.waitFor(() => expect(s.client.createRun).toHaveBeenCalledTimes(2)); // refused: one run at a time
      pg.hide();
      pg.show();
      open[0]!();
      await first;
      await vi.waitFor(() => expect(s.client.createRun).toHaveBeenCalledTimes(3));
      await vi.waitFor(() => expect(s.chat.messages[3]!.status).toBe("complete"));
      open[1]!();
      await second;
      expect(s.client.cancelRun).not.toHaveBeenCalled();
      expect(s.chat.messages.map((m) => m.status)).toEqual(["complete", "complete", "complete", "complete"]);
      expect(s.client.listMessages).not.toHaveBeenCalled();
      expect(s.chat.running).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("page tools and approvals", () => {
  const cart: ToolRegistration = { name: "read_cart", description: "Reads the cart. Use it for orders.", handler: (args) => ({ items: args.n }) };
  const broken: ToolRegistration = { name: "broken", description: "Fails", handler: () => Promise.reject(new Error("no cart here")) };

  it("runs the page's tool and sends back what it returned", async () => {
    const s = setup({
      hold: true, // the run waits for the results
      tools: [cart, broken],
      events: [
        ev("tool.input_required", { callId: "c1", name: "read_cart", title: "read_cart", kind: "client", input: { n: 2 }, timeoutMs: 60000 }),
        ev("tool.input_required", { callId: "c2", name: "broken", title: "broken", kind: "client", input: {}, timeoutMs: 60000 }),
        ev("tool.input_required", { callId: "c3", name: "missing", title: "Missing tool", kind: "client", input: {}, timeoutMs: 60000 }),
      ],
    });
    const asked = s.chat.send("What is in my cart?");
    await vi.waitFor(() => expect(s.client.streamRun).toHaveBeenCalledOnce());
    expect(s.client.createRun.mock.calls[0]![4]).toEqual([
      { name: "read_cart", description: "Reads the cart. Use it for orders.", parameters: { type: "object", properties: {} } },
      { name: "broken", description: "Fails", parameters: { type: "object", properties: {} } },
    ]);
    expect(s.chat.messages[1]!.tools.map((x) => x.title)).toEqual(["Reads the cart", "Fails", "Missing tool"]);
    await vi.waitFor(() => expect(s.client.toolResult).toHaveBeenCalledTimes(3));
    const sent = Object.fromEntries(s.client.toolResult.mock.calls.map(([run, body]) => [(body as { callId: string }).callId, [run, body]]));
    expect(sent.c1).toEqual(["run_1", { callId: "c1", output: { items: 2 } }]);
    expect(sent.c2).toEqual(["run_1", { callId: "c2", output: "no cart here", isError: true }]);
    expect(sent.c3).toEqual(["run_1", { callId: "c3", output: 'The tool "missing" is not available on this page.', isError: true }]);
    s.stream.end();
    await asked;
  });

  it("asks for approval and sends the visitor's decision", async () => {
    const s = setup({ events: [ev("tool.input_required", { callId: "c1", name: "send_mail", title: "Send the email", kind: "confirmation", input: { to: "a@example.org" }, timeoutMs: 60000 })] });
    await s.chat.send("Write to the office");
    const vm = s.chat.messages[1]!;
    expect(vm.confirm).toEqual({ runId: "run_1", callId: "c1", title: "Send the email", input: { to: "a@example.org" }, busy: false });
    expect(vm.tools).toEqual([{ callId: "c1", title: "Send the email", state: "waiting" }]);
    expect(s.view.announce).toHaveBeenCalledWith(`${T.approvalNeeded} Send the email`);

    s.client.toolResult.mockRejectedValueOnce(new ApiError(0, "network", "network error"));
    await s.chat.decide(vm, true);
    expect(vm.confirm?.busy).toBe(false);
    expect(s.view.banner).toHaveBeenCalledWith(T.errorNetwork);

    await s.chat.decide(vm, false);
    expect(s.client.toolResult).toHaveBeenLastCalledWith("run_1", { callId: "c1", approved: false });
    expect(vm.confirm).toBeNull();
    expect(vm.tools[0]!.state).toBe("declined");
    expect(s.view.announce).toHaveBeenLastCalledWith(T.declined);
  });
});

describe("loading and leaving a conversation", () => {
  it("a question asked while a conversation loads lands after its history", async () => {
    const s = setup({ stored: "conv_1" });
    const page = deferred<{ items: Message[]; nextCursor: null }>();
    s.client.listMessages.mockReturnValueOnce(page.promise);
    const loading = s.chat.load("conv_1");
    const asking = s.chat.send("Next question");
    expect(s.chat.sendWaiting).toBe(true);
    page.resolve({ items: [msg({ id: "m1", role: "user", content: "Old question" }), msg({ id: "m2", role: "assistant", content: "Old answer" })], nextCursor: null });
    await loading;
    await asking;
    expect(s.chat.messages.map((m) => m.content)).toEqual(["Old question", "Old answer", "Next question", TEXT]);
    expect(s.client.createRun.mock.calls[0]![0]).toBe("conv_1");
  });

  it("a question waiting for a conversation the visitor left goes back to the input box", async () => {
    const s = setup({ stored: "conv_1" });
    const page = deferred<{ items: Message[]; nextCursor: null }>();
    s.client.listMessages.mockReturnValueOnce(page.promise);
    void s.chat.load("conv_1");
    const asking = s.chat.send("Next question");
    s.chat.reset(false);
    page.resolve({ items: [msg({ id: "m1", role: "user", content: "Old" })], nextCursor: null });
    await asking;
    expect(s.view.restore).toHaveBeenCalledWith("Next question");
    expect(s.client.createRun).not.toHaveBeenCalled();
    expect(s.chat.messages).toEqual([]);
  });

  it("a conversation that is gone leaves a clean slate and refreshes the list", async () => {
    const s = setup({ stored: "conv_old" });
    s.client.listMessages.mockRejectedValueOnce(new ApiError(404, "not_found", "gone"));
    await s.chat.load("conv_old");
    expect(s.chat.conversationId).toBeNull();
    expect(s.store.has("conversation")).toBe(false);
    expect(s.view.cleared).toHaveBeenCalledWith(false);
    expect(s.view.refreshHistory).toHaveBeenCalledOnce();
  });

  it("restores the handoff state: still waiting for a person, followed", async () => {
    const s = setup();
    s.client.getConversation.mockResolvedValueOnce(conv({ handoffRequestedAt: NOW, mode: "assistant" }));
    await s.chat.load("conv_1");
    expect(s.chat.human.pending).toBe(true);
    expect(s.client.followConversation.mock.calls[0]![0]).toBe("conv_1");
    expect(s.view.showChat).toHaveBeenCalledOnce();
  });

  it("restores a request that ended before anyone wrote: closed is no longer waiting, handed back still is; both followed", async () => {
    for (const handoffEnded of ["resolved", "released"] as const) {
      const s = setup();
      s.client.getConversation.mockResolvedValueOnce(conv({ handoffRequestedAt: NOW, mode: "assistant", handoffEnded }));
      await s.chat.load("conv_1");
      expect(s.chat.human.pending).toBe(handoffEnded === "released");
      expect(s.client.followConversation).toHaveBeenCalledOnce();
    }
  });

  it("a new chat while the conversation is created: the question is dropped quietly", async () => {
    const s = setup();
    const created = deferred<Conversation>();
    s.client.createConversation.mockReturnValueOnce(created.promise);
    const asking = s.chat.send("Q");
    await vi.waitFor(() => expect(s.client.createConversation).toHaveBeenCalledOnce());
    s.chat.reset(false);
    created.resolve(conv());
    await asking;
    // The new chat is not attached to that conversation, and the host hears no error.
    expect(s.chat.conversationId).toBeNull();
    expect(s.store.has("conversation")).toBe(false);
    expect(s.client.createRun).not.toHaveBeenCalled();
    expect(events(s, "error")).toEqual([]);
    expect(s.chat.running).toBeNull();
    expect(s.chat.messages).toEqual([]);
  });

  it("a new chat while the run is created: that run is cancelled, Stop acts on the new question", async () => {
    const s = setup({ stored: "conv_old", hold: true, events: [] });
    const first = deferred<Awaited<ReturnType<Client["createRun"]>>>();
    s.client.createRun.mockReturnValueOnce(first.promise);
    const asking = s.chat.send("Q1");
    await vi.waitFor(() => expect(s.client.createRun).toHaveBeenCalledOnce());
    s.chat.reset(false);
    const next = s.chat.send("Q2");
    await vi.waitFor(() => expect(s.chat.running?.runId).toBe("run_1"));
    first.resolve({ run: { id: "run_old", conversationId: "conv_old", status: "running", createdAt: NOW }, userMessage: msg({ id: "msg_old", role: "user", content: "Q1" }) });
    await asking;
    expect(s.client.cancelRun).toHaveBeenCalledWith("run_old");
    expect(s.chat.running?.runId).toBe("run_1");
    expect(s.chat.conversationId).toBe("conv_1");
    expect(s.chat.messages.map((m) => m.content)).toEqual(["Q2", ""]);
    expect(events(s, "error")).toEqual([]);
    await s.chat.stop();
    expect(s.client.cancelRun).toHaveBeenLastCalledWith("run_1");
    s.stream.end();
    await next;
  });

  it("another identity: the attachments shown are released", async () => {
    const s = setup();
    s.chat.setConversation("conv_1");
    const url = await s.chat.attachmentUrl("att_1");
    expect(url).toMatch(/^blob:/);
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    try {
      // What identify() does.
      s.chat.forget();
      s.chat.reset(false);
      await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(url));
    } finally {
      revoke.mockRestore();
    }
  });

  it("reset tells the host only when there was a conversation", () => {
    const s = setup();
    s.chat.reset();
    expect(events(s, "reset")).toEqual([]);
    expect(s.view.cleared).toHaveBeenCalledWith(true);
    s.chat.setConversation("conv_1");
    s.chat.reset(false);
    expect(events(s, "reset")).toEqual([undefined]);
    expect(s.store.has("conversation")).toBe(false);
  });
});

describe("a person on the team", () => {
  it("the assistant hands over: waiting, followed, and the host is told", async () => {
    const s = setup({ events: [...ANSWER.slice(0, 4), ev("handoff.requested", { message: "Passing you to a colleague.", url: null }), ANSWER[5]!] });
    await s.chat.send("I want a person");
    expect(s.chat.messages[1]!.handoff).toEqual({ message: "Passing you to a colleague.", url: null });
    expect(events(s, "handoff")).toEqual([{ conversationId: "conv_1", trigger: "assistant", message: "Passing you to a colleague.", url: null }]);
    expect(s.chat.human.pending).toBe(true);
    expect(s.client.followConversation).toHaveBeenCalledOnce();
  });

  it("a confirmation in parts keeps them, from the model or the button and after a reload; the page hears its message and link (1.0.46)", async () => {
    const lead = { text: "你的请求已转交给工作人员。以下是工作人员的留言（原文）：", lang: "zh" };
    const parts = { message: `${lead.text}\nUna persona le risponderà qui.`, url: null, lang: "it", lead };
    const s = setup({ events: [...ANSWER.slice(0, 4), ev("handoff.requested", parts), ANSWER[5]!] });
    await s.chat.send("I want a person");
    expect(s.chat.messages[1]!.handoff).toEqual(parts);
    expect(events(s, "handoff")).toEqual([{ conversationId: "conv_1", trigger: "assistant", message: parts.message, url: null }]);
    // Asked again with the button: the same parts on the notice.
    s.client.handoff.mockResolvedValueOnce({ ...parts, requestedAt: NOW });
    await s.chat.human.request();
    expect(s.chat.messages.at(-1)!.handoff).toEqual(parts);
    // Read out as the box shows it, each part in its language, then that the visitor waits.
    expect(s.view.announce).toHaveBeenLastCalledWith([lead, { text: "Una persona le risponderà qui.", lang: "it" }, { text: `${T.handoffWaiting}.` }]);
    expect(events(s, "handoff").at(-1)).toEqual({ conversationId: "conv_1", trigger: "visitor", message: parts.message, url: null });
    // A reload: both kept with their parts.
    const again = setup({ shared: s.store });
    again.client.listMessages.mockResolvedValueOnce({ items: [msg({ id: "msg_u", role: "user", content: "I want a person" }), msg({ id: "msg_a", role: "assistant", content: TEXT })], nextCursor: null });
    again.client.getConversation.mockResolvedValueOnce(conv({ handoffRequestedAt: NOW }));
    await again.chat.load("conv_1");
    expect(again.chat.messages.filter((m) => m.handoff).map((m) => m.handoff)).toEqual([parts, parts]);
  });

  it("removed while asking for a person: nothing followed afterwards", async () => {
    const s = setup();
    const answer = deferred<{ message: string; url: null; requestedAt: string }>();
    s.client.handoff.mockReturnValueOnce(answer.promise);
    const asked = s.chat.human.request();
    await vi.waitFor(() => expect(s.client.handoff).toHaveBeenCalled());
    s.chat.destroy();
    answer.resolve({ message: "A person will answer here.", url: null, requestedAt: NOW });
    await asked;
    expect(s.client.followConversation).not.toHaveBeenCalled();
  });

  it("the visitor asks for a person", async () => {
    const s = setup();
    await s.chat.human.request();
    expect(s.client.handoff).toHaveBeenCalledWith("conv_1", undefined);
    expect(s.chat.messages).toMatchObject([{ role: "notice", handoff: { message: "A person will answer here.", url: null } }]);
    expect(events(s, "handoff")).toEqual([{ conversationId: "conv_1", trigger: "visitor", message: "A person will answer here.", url: null }]);
    expect(s.chat.human.pending).toBe(true);
    expect(s.view.announce).toHaveBeenCalledWith([{ text: "A person will answer here.", lang: undefined }, { text: `${T.handoffWaiting}.` }]);
  });

  it("a person asked for and a question sent at once share one new conversation", async () => {
    const s = setup();
    const created = deferred<Conversation>();
    s.client.createConversation.mockReturnValueOnce(created.promise).mockResolvedValueOnce(conv({ id: "conv_2" }));
    const asking = s.chat.human.request();
    const sending = s.chat.send("Q");
    await vi.waitFor(() => expect(s.client.createConversation).toHaveBeenCalledOnce());
    created.resolve(conv());
    await Promise.all([asking, sending]);
    expect(s.client.createConversation).toHaveBeenCalledOnce();
    expect(s.client.handoff).toHaveBeenCalledWith("conv_1", undefined);
    expect(s.client.createRun.mock.calls[0]![0]).toBe("conv_1");
    expect(s.chat.conversationId).toBe("conv_1");
  });

  it("a new chat while the conversation for a person is created: nothing is asked", async () => {
    const s = setup();
    const created = deferred<Conversation>();
    s.client.createConversation.mockReturnValueOnce(created.promise);
    const asking = s.chat.human.request();
    await vi.waitFor(() => expect(s.client.createConversation).toHaveBeenCalledOnce());
    s.chat.reset(false);
    created.resolve(conv());
    await asking;
    expect(s.chat.conversationId).toBeNull();
    expect(s.client.handoff).not.toHaveBeenCalled();
    expect(s.chat.human.pending).toBe(false);
  });

  it("a failed creation is not shared: the next try creates the conversation again", async () => {
    const s = setup();
    s.client.createConversation.mockRejectedValueOnce(new ApiError(503, "unavailable", "down", null, null));
    await expect(s.chat.human.request()).rejects.toThrow();
    await s.chat.human.request();
    expect(s.client.createConversation).toHaveBeenCalledTimes(2);
    expect(s.client.handoff).toHaveBeenCalledWith("conv_1", undefined);
  });

  it("a person joins, answers, and hands the conversation back", async () => {
    const s = setup();
    await s.chat.human.request();
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria Rossi" }) }));
    expect(s.chat.human).toMatchObject({ mode: "human", agentName: "Maria Rossi", pending: false });
    expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.agentJoined.replace("{name}", "Maria Rossi") });

    const reply = msg({ id: "msg_h", role: "assistant", content: "Good morning, how can I help?", author: { type: "human", name: "Maria Rossi" } });
    s.conversation.push(cev("message.created", { message: reply }));
    s.conversation.push(cev("message.created", { message: reply })); // a replay is ignored
    expect(s.chat.messages.filter((m) => m.id === "msg_h")).toHaveLength(1);
    expect(s.chat.messages.at(-1)!.author).toBe("Maria Rossi");
    expect(s.view.unread).toHaveBeenCalledOnce();
    expect(s.view.announce).toHaveBeenLastCalledWith("Maria Rossi: Good morning, how can I help?");
    expect(events(s, "message").at(-1)).toEqual({ conversationId: "conv_1", messageId: "msg_h", content: reply.content, citations: [], author: { type: "human", name: "Maria Rossi" } });

    // In human mode the visitor's messages go to the person; the echo only gives ours its id.
    s.client.sendMessage.mockReturnValueOnce(new Promise(() => {}));
    await Promise.race([s.chat.send("Thank you"), Promise.resolve()]);
    expect(s.client.createRun).not.toHaveBeenCalled();
    s.conversation.push(cev("message.created", { message: msg({ id: "msg_v", role: "user", content: "Thank you" }) }));
    expect(s.chat.messages.filter((m) => m.content === "Thank you")).toMatchObject([{ id: "msg_v" }]);

    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "assistant" }) }));
    expect(s.chat.human.mode).toBe("assistant");
    // Its text once the settings are read again (a pause since the chat opened changes it).
    await vi.waitFor(() => expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.backToAssistant }));
  });

  it("the request is closed before anyone wrote: no longer waiting, and the visitor is told", async () => {
    const s = setup();
    await s.chat.human.request();
    const closed = cev("conversation.updated", { conversation: conv({ mode: "assistant", handoffRequestedAt: NOW, handoffEnded: "resolved" }) });
    s.conversation.push(closed);
    expect(s.chat.human).toMatchObject({ mode: "assistant", pending: false });
    expect(s.view.modeChanged).toHaveBeenCalled();
    await vi.waitFor(() => expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.handoffClosed }));
    expect(s.view.announce).toHaveBeenLastCalledWith(T.handoffClosed);
    // The same state again (after a reconnect): nothing new.
    s.conversation.push(closed);
    await Promise.resolve();
    expect(s.chat.messages.filter((m) => m.content === T.handoffClosed)).toHaveLength(1);
    // Asking again: waiting again.
    await s.chat.human.request();
    expect(s.chat.human.pending).toBe(true);
  });

  it("handed back: the assistant answers again, and the request stays in the queue", async () => {
    const s = setup();
    await s.chat.human.request();
    const released = cev("conversation.updated", { conversation: conv({ mode: "assistant", handoffRequestedAt: NOW, handoffEnded: "released" }) });
    s.conversation.push(released);
    expect(s.chat.human.pending).toBe(true);
    // Its text once the settings are read again (a pause since the chat opened changes it).
    await vi.waitFor(() => expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.handoffReleased }));
    expect(s.view.readPaused).toHaveBeenCalledOnce();
    // The same state again (after a reconnect): nothing new.
    s.conversation.push(released);
    expect(s.chat.messages.filter((m) => m.content === T.handoffReleased)).toHaveLength(1);
    await s.chat.send("Q");
    expect(s.client.createRun).toHaveBeenCalledOnce();
    // A person can still pick it up.
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria" }) }));
    expect(s.chat.human).toMatchObject({ mode: "human", pending: false });
  });

  it("after a person handled it and handed it back: the same, with the queue text", async () => {
    const s = setup();
    await s.chat.human.request();
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria" }) }));
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "assistant", handoffEnded: "released" }) }));
    expect(s.chat.human.pending).toBe(true);
    await vi.waitFor(() => expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.handoffReleased }));
  });

  it("handed back while the widget is paused: says the person left, read out with the paused text; notices after it keep their order (1.0.46)", async () => {
    const s = setup();
    s.view.readPaused.mockResolvedValueOnce("Paused text.");
    await s.chat.human.request();
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria" }) }));
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "assistant", handoffEnded: "released" }) }));
    // Taken again at once, before the settings are read.
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Luca" }) }));
    expect(s.chat.human.pending).toBe(false);
    const notices = () => s.chat.messages.filter((m) => m.role === "notice" && !m.handoff).map((m) => m.content);
    await vi.waitFor(() => expect(notices()).toHaveLength(3));
    expect(notices()).toEqual([T.agentJoined.replace("{name}", "Maria"), T.handoffLeft, T.agentJoined.replace("{name}", "Luca")]);
    expect(s.view.announce).toHaveBeenCalledWith(`${T.handoffLeft} Paused text.`);
  });

  it("a person answers, then closes the request: the visitor is told it is closed", async () => {
    const s = setup();
    await s.chat.human.request();
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria Rossi" }) }));
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "assistant", handoffEnded: "resolved" }) }));
    await vi.waitFor(() => expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.handoffClosed }));
  });

  it("a request nobody took, handed back while the widget is paused: no notice, the paused text read out alone (1.0.46)", async () => {
    const s = setup();
    await s.chat.human.request();
    const count = s.chat.messages.length;
    s.view.readPaused.mockResolvedValueOnce("Paused text.");
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "assistant", handoffRequestedAt: NOW, handoffEnded: "released" }) }));
    await vi.waitFor(() => expect(s.view.announce).toHaveBeenLastCalledWith("Paused text."));
    expect(s.chat.messages).toHaveLength(count);
    expect(s.chat.human.pending).toBe(true);
  });

  it("closed, or switched back, while the widget is paused: says only what happened, read out with the paused text (1.0.46)", async () => {
    const s = setup();
    await s.chat.human.request();
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria" }) }));
    s.view.readPaused.mockResolvedValueOnce("Paused text.");
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "assistant", handoffEnded: "resolved" }) }));
    await vi.waitFor(() => expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.handoffClosedPaused }));
    expect(s.view.announce).toHaveBeenLastCalledWith(`${T.handoffClosedPaused} Paused text.`);
    // Taken again, then switched back without closing: the person left.
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Luca" }) }));
    s.view.readPaused.mockResolvedValueOnce("");
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "assistant" }) }));
    await vi.waitFor(() => expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.handoffLeft }));
    expect(s.view.announce).toHaveBeenLastCalledWith(T.handoffLeft);
    expect(s.chat.messages.map((m) => m.content)).not.toContain(T.handoffClosed);
  });

  it("must sign in: the conversation stream and messages to the person show the sign-in screen", async () => {
    const s = setup();
    s.client.followConversation.mockRejectedValueOnce(new ApiError(403, "sign_in_required", "sign in"));
    await s.chat.human.request();
    await vi.waitFor(() => expect(s.view.signIn).toHaveBeenCalledOnce());
    expect(s.chat.human.note()).toMatchObject({ c: "conv_1" }); // kept for after the sign-in

    s.chat.human.setMode("human", "Maria", false);
    s.client.sendMessage.mockRejectedValueOnce(new ApiError(403, "sign_in_required", "sign in"));
    await s.chat.send("Hello?");
    expect(s.view.signIn).toHaveBeenCalledTimes(2);
    expect(s.view.putBack).toHaveBeenCalledWith("Hello?");
    expect(s.view.banner).not.toHaveBeenCalled();
  });

  it("a message the person did not get goes back to the input box; after a hand-back it goes to the assistant", async () => {
    const s = setup();
    s.chat.setConversation("conv_1");
    s.chat.human.setMode("human", "Maria", false);
    s.client.sendMessage.mockRejectedValueOnce(new ApiError(0, "network", "network error"));
    await s.chat.send("Hello?");
    expect(s.view.banner).toHaveBeenCalledWith(T.errorNetwork);
    expect(s.view.putBack).toHaveBeenCalledWith("Hello?");
    expect(s.chat.messages).toEqual([]);

    s.client.sendMessage.mockRejectedValueOnce(new ApiError(409, "conflict", "not in human mode"));
    await s.chat.send("Hello?");
    await vi.waitFor(() => expect(s.chat.running).toBeNull());
    expect(s.chat.human.mode).toBe("assistant");
    expect(s.client.createRun).toHaveBeenCalledOnce();
    expect(s.chat.messages.map((m) => m.role)).toEqual(["notice", "user", "assistant"]);
  });

  it("a person who took over before the question was sent gets it instead", async () => {
    const s = setup();
    s.client.createRun.mockRejectedValueOnce(new ApiError(409, "conflict", "human mode", null, null, { mode: "human" }));
    s.client.getConversation.mockResolvedValueOnce(conv({ mode: "human", agentName: "Maria Rossi" }));
    await s.chat.send("Q");
    await vi.waitFor(() => expect(s.client.sendMessage).toHaveBeenCalledWith("conv_1", "Q"));
    expect(s.chat.human.mode).toBe("human");
    expect(s.client.followConversation).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(s.chat.messages.map((m) => [m.role, m.id])).toEqual([["notice", null], ["user", "msg_p"]]));
  });
});

describe("the privacy acknowledgement before anything goes to a person", () => {
  const refused = (version: string) =>
    new ApiError(428, "privacy_ack_required", "ack", null, null, { version, text: "x", markdown: "[x]", links: [], url: "https://example.org/privacy", reaskDays: null });
  const inHumanMode = () => {
    const s = setup();
    s.chat.setConversation("conv_1");
    s.chat.human.setMode("human", "Maria", false);
    return s;
  };

  it("not acknowledged: a message to the person waits in the box behind the notice", async () => {
    const s = inHumanMode();
    s.view.ackNeeded.mockReturnValue(true);
    await s.chat.send("My tax code is RSSMRA80A01H501U");
    expect(s.client.sendMessage).not.toHaveBeenCalled();
    expect(s.client.privacyAck).not.toHaveBeenCalled();
    expect(s.view.askAck).toHaveBeenCalledOnce();
    expect(s.view.restore).toHaveBeenCalledWith("My tax code is RSSMRA80A01H501U");
    expect(s.chat.messages).toEqual([]);
  });

  it("acknowledged in this browser: told to the conversation once, before the first message", async () => {
    const s = inHumanMode();
    s.view.ackVersion.mockReturnValue("v1");
    await s.chat.send("Hello");
    await s.chat.send("Are you there?");
    expect(s.client.privacyAck.mock.calls).toEqual([["conv_1", "v1"]]);
    expect(s.client.privacyAck.mock.invocationCallOrder[0]).toBeLessThan(s.client.sendMessage.mock.invocationCallOrder[0]!);
    expect(s.client.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("refused for a notice this browser acknowledged: told, and the message sent again", async () => {
    const s = inHumanMode();
    s.view.ackGiven.mockImplementation((v) => v === "v2");
    s.client.sendMessage.mockRejectedValueOnce(refused("v2"));
    await s.chat.send("Hello");
    expect(s.client.privacyAck.mock.calls).toEqual([["conv_1", "v2"]]);
    expect(s.client.sendMessage).toHaveBeenCalledTimes(2);
    expect(s.chat.messages.map((m) => [m.role, m.id])).toEqual([["user", "msg_p"]]);
    expect(s.view.askAck).not.toHaveBeenCalled();
  });

  it("refused for a notice not acknowledged here: the notice shows, the message goes back to the box", async () => {
    const s = inHumanMode();
    s.client.sendMessage.mockRejectedValueOnce(refused("v2"));
    await s.chat.send("Hello");
    expect(s.view.askAck).toHaveBeenCalledWith(expect.objectContaining({ version: "v2" }));
    expect(s.view.putBack).toHaveBeenCalledWith("Hello");
    expect(s.view.banner).not.toHaveBeenCalled();
    expect(s.chat.messages).toEqual([]);
  });

  it("asking for a person: not before the acknowledgement, and the acknowledgement goes first", async () => {
    const s = setup();
    s.view.ackNeeded.mockReturnValue(true);
    await s.chat.human.request();
    expect(s.client.createConversation).not.toHaveBeenCalled();
    expect(s.client.handoff).not.toHaveBeenCalled();
    expect(s.view.askAck).toHaveBeenCalledOnce();

    s.view.ackNeeded.mockReturnValue(false);
    s.view.ackVersion.mockReturnValue("v1");
    await s.chat.human.request();
    expect(s.client.privacyAck.mock.calls).toEqual([["conv_1", "v1"]]);
    expect(s.client.privacyAck.mock.invocationCallOrder[0]).toBeLessThan(s.client.handoff.mock.invocationCallOrder[0]!);
  });

  it("a request for a person refused for the acknowledgement rejects with that refusal (the panel shows the notice)", async () => {
    const s = setup();
    s.client.handoff.mockRejectedValueOnce(refused("v2"));
    const err = await s.chat.human.request().catch((e: unknown) => e);
    expect(s.chat.ackRefused(err)).toBe(true);
    expect(s.view.askAck).toHaveBeenCalledWith(expect.objectContaining({ version: "v2" }));
    expect(s.chat.human.pending).toBe(false);
  });

  it("a question stopped while its acknowledgement is told is not asked again", async () => {
    const s = setup();
    s.view.ackGiven.mockImplementation((v) => v === "v2");
    s.client.createRun.mockRejectedValueOnce(refused("v2"));
    let told = () => {};
    s.client.privacyAck.mockImplementationOnce((_c, version) => new Promise((done) => (told = () => done({ required: true, version, acknowledgedAt: NOW }))));
    const asking = s.chat.send("Q");
    await vi.waitFor(() => expect(s.client.privacyAck).toHaveBeenCalledWith("conv_1", "v2"));
    await s.chat.stop();
    told();
    await asking;
    expect(s.client.createRun).toHaveBeenCalledOnce();
    expect(s.chat.messages.map((m) => [m.role, m.status])).toEqual([["user", "complete"], ["assistant", "cancelled"]]);
  });
});

describe("the privacy acknowledgement: races and retries", () => {
  const refused = (version: string) =>
    new ApiError(428, "privacy_ack_required", "ack", null, null, { version, text: "x", markdown: "[x]", links: [], url: "https://example.org/privacy", reaskDays: null });
  /** The acknowledgement told to the server waits until `told()`. */
  const holdAck = (s: ReturnType<typeof setup>) => {
    let told = () => {};
    s.client.privacyAck.mockImplementationOnce((_c, version) => new Promise((done) => (told = () => done({ required: true, version, acknowledgedAt: NOW }))));
    return () => told();
  };

  it("the notice changed while the acknowledgement is told, and the newer one is given here meanwhile: told, and the question asked", async () => {
    const s = setup();
    s.view.ackVersion.mockReturnValue("v1");
    // Given in another tab while the first one was on its way.
    s.view.ackGiven.mockImplementation((v) => v === "v2");
    s.client.privacyAck.mockRejectedValueOnce(refused("v2"));
    await s.chat.send("Q");
    expect(s.client.privacyAck.mock.calls).toEqual([["conv_1", "v1"], ["conv_1", "v2"]]);
    expect(s.client.createRun).toHaveBeenCalledOnce();
    expect(s.view.askAck).not.toHaveBeenCalled();
    expect(s.view.restore).not.toHaveBeenCalled();
  });

  it("a refusal is checked with the server's days for its version", async () => {
    const s = setup();
    s.client.createRun.mockRejectedValueOnce(new ApiError(428, "privacy_ack_required", "ack", null, null, { version: "v1", reaskDays: 30 }));
    await s.chat.send("Q");
    expect(s.view.ackGiven).toHaveBeenCalledWith("v1", 30);
  });

  it("Retry while the notice must be acknowledged: the failed answer stays with its Retry button, and goes once asked again", async () => {
    const s = setup();
    s.client.createRun.mockRejectedValueOnce(new ApiError(500, "internal_error", "boom"));
    await s.chat.send("Q");
    const failed = s.chat.messages.at(-1)!;
    expect(failed).toMatchObject({ role: "assistant", status: "failed", retryText: "Q" });

    s.view.ackNeeded.mockReturnValue(true);
    s.chat.retry(failed);
    await vi.waitFor(() => expect(s.view.askAck).toHaveBeenCalledOnce());
    expect(s.chat.messages.at(-1)).toBe(failed);
    expect(s.view.removed).not.toHaveBeenCalledWith(failed);
    expect(s.view.restore).not.toHaveBeenCalled();
    expect(s.client.createRun).toHaveBeenCalledOnce();

    s.view.ackNeeded.mockReturnValue(false);
    s.chat.retry(failed);
    await vi.waitFor(() => expect(s.chat.messages.at(-1)).toMatchObject({ role: "assistant", status: "complete" }));
    expect(s.chat.messages).not.toContain(failed);
    expect(s.chat.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(s.client.createRun).toHaveBeenCalledTimes(2);
  });

  it("a new chat started while the acknowledgement for a request for a person is told: nobody is asked, nothing shows", async () => {
    const s = setup();
    s.view.ackVersion.mockReturnValue("v1");
    const told = holdAck(s);
    const asking = s.chat.human.request();
    await vi.waitFor(() => expect(s.client.privacyAck).toHaveBeenCalledWith("conv_1", "v1"));
    s.chat.reset(false);
    told();
    await asking;
    expect(s.client.handoff).not.toHaveBeenCalled();
    expect(s.chat.messages).toEqual([]);
    expect(events(s, "handoff")).toEqual([]);
  });

  it("a new chat started while a request for a person is on its way: the page hears of it, its answer is not shown in the new chat", async () => {
    const s = setup();
    let answered = () => {};
    s.client.handoff.mockImplementationOnce(() => new Promise((done) => (answered = () => done({ message: "A person will answer here.", url: null, requestedAt: NOW }))));
    const asking = s.chat.human.request();
    await vi.waitFor(() => expect(s.client.handoff).toHaveBeenCalledOnce());
    s.chat.reset(false);
    answered();
    await asking;
    // The person was asked for: a page that opens its own live chat on this event still gets it, once.
    expect(events(s, "handoff")).toEqual([{ conversationId: "conv_1", trigger: "visitor", message: "A person will answer here.", url: null }]);
    expect(s.chat.messages).toEqual([]);
    expect(s.view.announce).not.toHaveBeenCalled();
    expect(s.chat.human.pending).toBe(false);
    expect(s.client.followConversation).not.toHaveBeenCalled();
  });

  /** A conversation a person handles, with a message to them on its way. */
  const withPerson = () => {
    const s = setup();
    s.chat.setConversation("conv_1");
    s.chat.human.setMode("human", "Maria", false);
    return s;
  };

  it("a new chat started while the acknowledgement for a message to the person is told, refused for a newer notice given meanwhile: the message reaches the person, nothing shows in the new chat", async () => {
    const s = withPerson();
    s.view.ackVersion.mockReturnValue("v1");
    // The notice changed meanwhile, and the newer one was given in another tab.
    s.view.ackGiven.mockImplementation((v) => v === "v2");
    let refuse = () => {};
    s.client.privacyAck.mockImplementationOnce(() => new Promise((_, no) => (refuse = () => no(refused("v2")))));
    const sending = s.chat.send("Hi");
    await vi.waitFor(() => expect(s.client.privacyAck).toHaveBeenCalledWith("conv_1", "v1"));
    s.chat.reset(false);
    refuse();
    await sending;
    // Sent to the person in the conversation it was written in, as when the visitor leaves while it is on its way.
    expect(s.client.sendMessage.mock.calls).toEqual([["conv_1", "Hi"]]);
    expect(s.chat.messages).toEqual([]);
    expect(s.view.putBack).not.toHaveBeenCalled();
    expect(s.view.askAck).not.toHaveBeenCalled();
    expect(s.view.banner).not.toHaveBeenCalled();
  });

  it("a new chat started while the acknowledgement for a message to the person is told, refused: no notice, nothing back in the new chat's box", async () => {
    const s = withPerson();
    s.view.ackVersion.mockReturnValue("v1");
    let refuse = () => {};
    s.client.privacyAck.mockImplementationOnce(() => new Promise((_, no) => (refuse = () => no(refused("v2")))));
    const sending = s.chat.send("Hi");
    await vi.waitFor(() => expect(s.client.privacyAck).toHaveBeenCalledOnce());
    s.chat.reset(false);
    refuse();
    await sending;
    expect(s.client.sendMessage).not.toHaveBeenCalled();
    expect(s.view.askAck).not.toHaveBeenCalled();
    expect(s.view.putBack).not.toHaveBeenCalled();
  });

  it("a new chat started while a message to the person is on its way, handed back meanwhile: the message is not asked in the new chat", async () => {
    const s = withPerson();
    let refuse = () => {};
    s.client.sendMessage.mockImplementationOnce(() => new Promise((_, no) => (refuse = () => no(new ApiError(409, "conflict", "not in human mode")))));
    const sending = s.chat.send("Hi");
    await vi.waitFor(() => expect(s.client.sendMessage).toHaveBeenCalledOnce());
    s.chat.reset(false);
    refuse();
    await sending;
    expect(s.client.createConversation).not.toHaveBeenCalled();
    expect(s.client.createRun).not.toHaveBeenCalled();
    expect(s.chat.messages).toEqual([]);
    expect(s.view.putBack).not.toHaveBeenCalled();
    expect(s.view.banner).not.toHaveBeenCalled();
  });
});

describe("an answer still being written when the conversation loads (e.g. after a reload)", () => {
  const question = msg({ id: "msg_u", role: "user", content: "Q1" });
  const writing = (extra: Record<string, unknown> = {}) => ({ ...msg({ id: "msg_a", role: "assistant", content: "The off", status: "streaming" }), ...extra }) as Message;
  const written = msg({ id: "msg_a", role: "assistant", content: TEXT, citations: CITATIONS });

  it("follows its run again when the server names it: the text is written again from the first event", async () => {
    const s = setup({ hold: true });
    s.client.listMessages.mockResolvedValueOnce({ items: [question, writing({ runId: "run_9" })], nextCursor: null });
    await s.chat.load("conv_1");
    expect(s.client.streamRun.mock.calls[0]![0]).toBe("run_9");
    await vi.waitFor(() => expect(s.chat.messages[1]).toMatchObject({ content: TEXT, status: "complete", suggestions: ["And on Saturday?"] }));
    expect(s.view.announce).toHaveBeenCalledWith(`${T.answerReady}. The office is open Monday to Friday.`);
    s.stream.end();
    await vi.waitFor(() => expect(s.chat.running).toBeNull());
  });

  it("stopped by a pause while followed again: it stays, stopped, with the pause's notice", async () => {
    const s = setup({
      events: [
        ev("message.started", { messageId: "msg_a" }),
        ev("message.delta", { messageId: "msg_a", text: "The off" }),
        ev("run.cancelled", { reason: "widget_paused", message: "The assistant is paused for now." }),
      ],
    });
    s.client.listMessages.mockResolvedValueOnce({ items: [question, writing({ runId: "run_9" })], nextCursor: null });
    await s.chat.load("conv_1");
    await vi.waitFor(() => expect(s.chat.running).toBeNull());
    expect(s.chat.messages.map((m) => [m.role, m.status, m.content])).toEqual([
      ["user", "complete", "Q1"],
      ["assistant", "cancelled", "The off"],
    ]);
    expect(s.chat.messages[1]!.paused).toBe(true);
    expect(s.view.paused).toHaveBeenCalledExactlyOnceWith(true);
    expect(s.view.restore).not.toHaveBeenCalled();
  });

  it("an answer not started yet (still queued): the conversation's active run is followed from its first event", async () => {
    const s = setup({ hold: true });
    s.client.listMessages.mockResolvedValueOnce({ items: [question], nextCursor: null });
    s.client.getConversation.mockResolvedValueOnce(conv({ activeRunId: "run_7" }));
    await s.chat.load("conv_1");
    expect(s.client.streamRun.mock.calls[0]![0]).toBe("run_7");
    await vi.waitFor(() => expect(s.chat.messages[1]).toMatchObject({ id: "msg_a", content: TEXT, status: "complete" }));
    s.stream.end();
    await vi.waitFor(() => expect(s.chat.running).toBeNull());
  });

  it("an answer being written whose message does not name its run: the conversation's active run", async () => {
    const s = setup({ hold: true });
    s.client.listMessages.mockResolvedValueOnce({ items: [question, writing()], nextCursor: null });
    s.client.getConversation.mockResolvedValueOnce(conv({ activeRunId: "run_8" }));
    await s.chat.load("conv_1");
    expect(s.client.streamRun.mock.calls[0]![0]).toBe("run_8");
    s.chat.disconnect();
  });

  it("a complete answer whose run still sends its follow-up questions: nothing to follow", async () => {
    const s = setup();
    s.client.listMessages.mockResolvedValueOnce({ items: [question, written], nextCursor: null });
    s.client.getConversation.mockResolvedValueOnce(conv({ activeRunId: "run_1" }));
    await s.chat.load("conv_1");
    expect(s.client.streamRun).not.toHaveBeenCalled();
    expect(s.chat.messages).toHaveLength(2);
    expect(s.chat.running).toBeNull();
  });

  it("an answer made of passages only is still marked after a reload", async () => {
    const s = setup();
    s.client.listMessages.mockResolvedValueOnce({ items: [question, { ...written, mode: "quotes_fallback" } as Message], nextCursor: null });
    await s.chat.load("conv_1");
    expect(s.chat.messages[1]!.quotes).toBe(true);
  });

  it("never an empty answer: a run that cannot be followed is checked like one written elsewhere", async () => {
    const s = setup();
    s.client.listMessages.mockResolvedValueOnce({ items: [question, writing({ runId: "run_9", content: "" })], nextCursor: null });
    s.client.streamRun.mockRejectedValueOnce(new ApiError(404, "not_found", "no such run"));
    await s.chat.load("conv_1");
    await vi.waitFor(() => expect(s.chat.messages[1]).toMatchObject({ status: "streaming", phase: "elsewhere" }));
    expect(s.chat.answering).toBe(false);
    s.chat.disconnect();
  });

  it("without the run (older servers): 'still being written', checked now and then, shown once written", async () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      s.client.listMessages.mockResolvedValueOnce({ items: [question, writing()], nextCursor: null });
      await s.chat.load("conv_1");
      expect(s.chat.messages[1]).toMatchObject({ status: "streaming", phase: "elsewhere", content: "The off" });
      expect(s.chat.answering).toBe(false); // nothing to stop from this page
      expect(s.client.streamRun).not.toHaveBeenCalled();
      s.client.listMessages.mockResolvedValueOnce({ items: [question, writing()], nextCursor: null });
      await vi.advanceTimersByTimeAsync(3000);
      expect(s.chat.messages[1]!.status).toBe("streaming");
      s.client.listMessages.mockResolvedValueOnce({ items: [question, written], nextCursor: null });
      await vi.advanceTimersByTimeAsync(3000);
      expect(s.chat.messages[1]).toMatchObject({ status: "complete", content: TEXT, phase: null, citations: CITATIONS });
      expect(s.view.announce).toHaveBeenCalledWith(`${T.answerReady}. The office is open Monday to Friday.`);
      expect(s.chat.running).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a question asked meanwhile waits for it in the queue, then goes: no conflict error", async () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      let done = false;
      s.client.listMessages.mockImplementation(async () => ({ items: [question, done ? written : writing()], nextCursor: null }));
      s.client.createRun.mockRejectedValueOnce(new ApiError(409, "conflict", "an answer is already being generated in this conversation"));
      await s.chat.load("conv_1");
      const asking = s.chat.send("Q2");
      await vi.advanceTimersByTimeAsync(0);
      expect(s.chat.messages.at(-1)).toMatchObject({ role: "assistant", status: "streaming", phase: "queued" });
      await vi.advanceTimersByTimeAsync(3000);
      expect(s.client.createRun).toHaveBeenCalledOnce();
      done = true;
      await vi.advanceTimersByTimeAsync(3000);
      await asking;
      expect(s.client.createRun).toHaveBeenCalledTimes(2);
      expect(s.chat.messages.map((m) => [m.content, m.status])).toEqual([
        ["Q1", "complete"],
        [TEXT, "complete"],
        ["Q2", "complete"],
        [TEXT, "complete"],
      ]);
      expect(events(s, "error")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("how answers are written now, which the start screen follows (1.0.43)", () => {
  const question = msg({ id: "msg_u", role: "user", content: "Q1" });
  const writing = msg({ id: "msg_a", role: "assistant", content: "", status: "streaming" });
  const answers = (s: ReturnType<typeof setup>) => s.chat["d"].env.answers;

  /** The mode after an answer this page could not follow and read back as `stored`, while answers were `before`. */
  async function readBack(stored: Partial<Message>, before: "quotes" | "model") {
    vi.useFakeTimers();
    try {
      const s = setup();
      s.chat["d"].env.answers = before;
      s.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
      await s.chat.load("conv_1");
      s.client.listMessages.mockResolvedValueOnce({ items: [question, msg({ id: "msg_a", role: "assistant", content: TEXT, ...stored })], nextCursor: null });
      await vi.advanceTimersByTimeAsync(3000);
      expect(s.chat.messages[1]!.status).toBe("complete");
      return answers(s);
    } finally {
      vi.useRealTimers();
    }
  }

  it("an answer read back from the conversation: quotes by its mode, a model's by the sources it cites; a refusal changes nothing", async () => {
    expect(await readBack({ citations: CITATIONS }, "quotes")).toBe("model");
    expect(await readBack({ citations: CITATIONS, mode: "quotes_fallback" }, "model")).toBe("quotes");
    // A refusal, or a request for a person handed over while answers are quotes: nothing cited.
    expect(await readBack({ content: "I cannot help with that." }, "quotes")).toBe("quotes");
    expect(await readBack({ content: "" }, "quotes")).toBe("quotes");
  });

  it("an answer read back after the visitor left its conversation changes nothing: no mode, no read-out, no host event", async () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      s.chat["d"].env.answers = "quotes";
      s.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
      await s.chat.load("conv_1");
      const page = deferred<{ items: Message[]; nextCursor: null }>();
      s.client.listMessages.mockReturnValueOnce(page.promise);
      await vi.advanceTimersByTimeAsync(3000);
      expect(s.client.listMessages).toHaveBeenCalledTimes(2);
      // Left while the read is under way; it then returns the answer, written by a model.
      s.chat.reset(false);
      page.resolve({ items: [question, msg({ id: "msg_a", role: "assistant", content: TEXT, citations: CITATIONS })], nextCursor: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(answers(s)).toBe("quotes");
      expect(s.view.announce).not.toHaveBeenCalledWith(expect.stringContaining(T.answerReady));
      expect(events(s, "message")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a run that ends without message.completed: as run.completed says; from an older server it stays as it is", async () => {
    const cases: [Record<string, unknown>, "quotes" | "model", "quotes" | "model"][] = [
      [{ answerMode: "model" }, "quotes", "model"],
      [{ answerMode: "quotes" }, "model", "quotes"],
      [{ answerMode: null }, "quotes", "quotes"],
      [{}, "quotes", "quotes"],
    ];
    for (const [data, before, after] of cases) {
      const s = setup({ events: [ev("message.started", { messageId: "msg_a" }), ev("message.delta", { messageId: "msg_a", text: TEXT }), ev("run.completed", { usage: null, ...data })] });
      s.chat["d"].env.answers = before;
      await s.chat.send("Q");
      expect(s.chat.messages[1]).toMatchObject({ status: "complete", content: TEXT });
      expect(answers(s), JSON.stringify(data)).toBe(after);
    }
  });

  it("message.completed: as the server says; from an older server by the message, and a refusal there changes nothing", async () => {
    const REFUSAL = { content: "I cannot help with that." };
    const cases: [Record<string, unknown>, Partial<Message>, "quotes" | "model", "quotes" | "model"][] = [
      [{ answerMode: "model" }, REFUSAL, "quotes", "model"],
      [{ answerMode: "quotes" }, { citations: CITATIONS }, "model", "quotes"],
      [{ answerMode: null }, { citations: CITATIONS }, "quotes", "quotes"],
      // An older server (no answerMode): a refusal after quotes, quotes, an answer a model wrote with its sources.
      [{}, REFUSAL, "quotes", "quotes"],
      [{}, { citations: CITATIONS, mode: "quotes_fallback" }, "model", "quotes"],
      [{}, { citations: CITATIONS }, "quotes", "model"],
    ];
    for (const [data, message, before, after] of cases) {
      const done = msg({ id: "msg_a", role: "assistant", content: TEXT, ...message });
      const s = setup({ events: [ev("message.started", { messageId: "msg_a" }), ev("message.completed", { message: done, ...data }), ev("run.completed", { usage: null })] });
      s.chat["d"].env.answers = before;
      await s.chat.send("Q");
      expect(s.chat.messages[1]).toMatchObject({ status: "complete" });
      expect(answers(s), JSON.stringify([data, message])).toBe(after);
    }
  });
});

/** What a browser kept of run_9: the last event handled (`s`), page tool calls started (`r`) or answered (`a`). */
function marks(store: Map<string, string>, seen: { s: number; r?: string[]; a?: string[] }) {
  store.set("mark:run_9", `${seen.s},${Date.now()}`);
  for (const k of ["r", "a"] as const) for (const c of seen[k] ?? []) store.set(`mark:run_9:${c}`, `${k},${Date.now()}`);
}

describe("an answer followed again after a reload: what this browser already handled", () => {
  const question = msg({ id: "msg_u", role: "user", content: "Q1" });
  const writing = { ...msg({ id: "msg_a", role: "assistant", content: "", status: "streaming" }), runId: "run_9" } as Message;
  const numbered = (list: RunEvent[]) => list.map((e, i) => ({ ...e, runId: "run_9", seq: i + 1 }) as RunEvent);
  const openPage = vi.fn(async () => "opened");
  const tools: ToolRegistration[] = [{ name: "open_page", description: "Opens a page.", handler: openPage }];
  const pageTool = ev("tool.input_required", { callId: "c1", name: "open_page", title: "open_page", kind: "client", input: {}, timeoutMs: 60000 });
  async function reload(seen: { s: number; r?: string[]; a?: string[] } | null, events: RunEvent[]) {
    openPage.mockClear();
    const s = setup({ hold: true, tools });
    if (seen) marks(s.store, seen);
    s.stream.events = numbered(events);
    s.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
    s.client.getConversation.mockResolvedValueOnce(conv({ handoffRequestedAt: NOW, handoffEnded: null }));
    await s.chat.load("conv_1");
    return s;
  }

  it("rebuild the answer only: no host events, read-outs or second request for a person; newer events act", async () => {
    const s = await reload({ s: 4 }, [
      ev("tool.started", { callId: "c1", name: "search_knowledge", title: "Search" }),
      ev("tool.completed", { callId: "c1", name: "search_knowledge", isError: false }),
      ev("handoff.requested", { message: "A person will answer here.", url: null }),
      ev("tool.input_required", { callId: "c2", name: "send_mail", title: "Send the email", kind: "confirmation", input: {}, timeoutMs: 60000 }),
      ev("tool.started", { callId: "c3", name: "search_knowledge", title: "Search" }),
    ]);
    await vi.waitFor(() => expect(s.chat.messages[1]!.tools).toHaveLength(3));
    const vm = s.chat.messages[1]!;
    expect(vm.handoff).toEqual({ message: "A person will answer here.", url: null });
    expect(vm.confirm).toMatchObject({ callId: "c2" }); // still to approve: shown again
    expect(events(s, "handoff")).toEqual([]);
    expect(events(s, "tool")).toEqual([{ name: "search_knowledge", title: "Search", state: "started" }]); // only the new one
    expect(s.view.announce).not.toHaveBeenCalled();
    expect(s.client.followConversation).toHaveBeenCalledOnce(); // by the loaded conversation, not again
    expect(parseInt(s.store.get("mark:run_9")!)).toBe(5);
    expect(parseInt(s.tab.get("mark:run_9")!)).toBe(5);
    s.chat.disconnect();
  });

  it("a lower record written late by a slower tab does not count for this tab: nothing it handled is handled again", async () => {
    const s = setup({ hold: true, tools, tab: new Map([["mark:run_9", `3,${Date.now()}`]]) });
    marks(s.store, { s: 1 }); // the browser's record, written last by a tab behind this one
    const [started, completed, handoff] = numbered([
      ev("tool.started", { callId: "c1", name: "search_knowledge", title: "Search" }),
      ev("tool.completed", { callId: "c1", name: "search_knowledge", isError: false }),
      ev("handoff.requested", { message: "A person will answer here.", url: null }),
    ]);
    s.stream.events = [started!, completed!];
    s.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
    s.client.getConversation.mockResolvedValueOnce(conv({ handoffRequestedAt: NOW, handoffEnded: null }));
    await s.chat.load("conv_1");
    await vi.waitFor(() => expect(s.chat.messages[1]!.tools).toHaveLength(1));
    expect(parseInt(s.tab.get("mark:run_9")!)).toBe(3); // events read again never lower it (a second reload now)
    s.stream.push(handoff!);
    await vi.waitFor(() => expect(s.chat.messages[1]!.handoff).toBeTruthy());
    expect(events(s, "handoff")).toEqual([]);
    expect(events(s, "tool")).toEqual([]);
    expect(parseInt(s.store.get("mark:run_9")!)).toBe(3); // raised again by this tab
    s.chat.disconnect();
  });

  it("a page tool started before the reload is never run again; the run is told its outcome is unknown", async () => {
    const s = await reload({ s: 1, r: ["c1"] }, [pageTool]);
    await vi.waitFor(() => expect(s.client.toolResult).toHaveBeenCalledOnce());
    expect(openPage).not.toHaveBeenCalled();
    expect(s.client.toolResult.mock.calls[0]).toEqual(["run_9", { callId: "c1", output: expect.stringContaining("unknown"), isError: true }]);
    s.chat.disconnect();
  });

  it("a new page tool call after the reload is run here (e.g. a link clicked while the answer was written)", async () => {
    const call = (callId: string) => ({ ...pageTool, data: { ...pageTool.data, callId } }) as RunEvent;
    // c2 comes with the events replayed, while c1 is still to be told "unknown"; c3 later.
    const s = await reload({ s: 1, r: ["c1"] }, [pageTool, call("c2")]);
    await vi.waitFor(() => expect(s.client.toolResult).toHaveBeenCalledTimes(2));
    s.stream.push({ ...call("c3"), runId: "run_9", seq: 3 } as RunEvent);
    await vi.waitFor(() => expect(s.client.toolResult).toHaveBeenCalledTimes(3));
    expect(openPage).toHaveBeenCalledTimes(2);
    expect(s.client.toolResult.mock.calls).toEqual([
      ["run_9", { callId: "c1", output: expect.stringContaining("unknown"), isError: true }],
      ["run_9", { callId: "c2", output: "opened" }],
      ["run_9", { callId: "c3", output: "opened" }],
    ]);
    s.chat.disconnect();
  });

  it("a call this browser received but no page started (none could run it then) is run after the reload", async () => {
    const s = await reload({ s: 1 }, [pageTool]);
    await vi.waitFor(() => expect(s.client.toolResult).toHaveBeenCalledOnce());
    expect(openPage).toHaveBeenCalledOnce();
    expect(s.client.toolResult.mock.calls[0]).toEqual(["run_9", { callId: "c1", output: "opened" }]);
    s.chat.disconnect();
  });

  it("a page tool whose result was sent before the reload: nothing run, nothing sent", async () => {
    const s = await reload({ s: 1, a: ["c1"] }, [pageTool]);
    await vi.waitFor(() => expect(s.chat.messages[1]!.tools).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(openPage).not.toHaveBeenCalled();
    expect(s.client.toolResult).not.toHaveBeenCalled();
    s.chat.disconnect();
  });

});

describe("page tools belong to the page that asked (other tabs, reloads)", () => {
  const question = msg({ id: "msg_u", role: "user", content: "Q" });
  const writing = { ...msg({ id: "msg_a", role: "assistant", content: "", status: "streaming" }), runId: "run_1" } as Message;
  const at = (seq: number, e: RunEvent) => ({ ...e, seq }) as RunEvent;
  const asked = at(1, ev("tool.input_required", { callId: "c1", name: "open_page", title: "open_page", kind: "client", input: {}, timeoutMs: 120000 }));
  const finished = [at(2, ev("tool.completed", { callId: "c1", name: "open_page", isError: false })), at(3, ev("run.completed", { usage: null }))];
  const tab = (handler: () => unknown, shared?: Map<string, string>, o: Setup = {}) =>
    setup({ hold: true, shared, tools: [{ name: "open_page", description: "Opens a page.", handler: vi.fn(handler) }], ...o });
  const handler = (s: ReturnType<typeof tab>) => s.chat["d"].ctx.tools.get("open_page")!.handler as ReturnType<typeof vi.fn>;
  /** The tab that asks: its run is open, nothing streamed yet. */
  async function asking(run: () => unknown, o: Setup = {}) {
    const a = tab(run, undefined, o);
    a.stream.events = [];
    void a.chat.send("Q");
    await vi.waitFor(() => expect(a.client.streamRun).toHaveBeenCalled());
    return a;
  }
  /** Another tab of the same browser that opens the conversation while the answer is written. */
  async function follower(store: Map<string, string>, events: RunEvent[] = [], o: Setup = {}) {
    const b = tab(() => "B", store, o);
    b.stream.events = events;
    b.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
    await b.chat.load("conv_1");
    await vi.waitFor(() => expect(b.client.streamRun).toHaveBeenCalled());
    return b;
  }
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("two tabs follow the run: the tool runs once, in the page that asked", async () => {
    const a = await asking(() => "A");
    const b = await follower(a.store);
    a.stream.push(asked);
    b.stream.push(asked);
    await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
    expect(a.client.toolResult.mock.calls[0]).toEqual(["run_1", { callId: "c1", output: "A" }]);
    for (const e of finished) [a, b].forEach((t) => t.stream.push(e));
    a.stream.end();
    b.stream.end();
    await settle();
    expect(handler(b)).not.toHaveBeenCalled();
    expect(b.client.toolResult).not.toHaveBeenCalled(); // its turn came after the run: answered, nothing to say
  });

  it("a tab opened while the tool runs waits for that page: the real result is the one sent", async () => {
    const result = deferred<string>();
    const a = await asking(() => result.promise);
    a.stream.push(asked);
    const b = await follower(a.store, [asked]); // replayed: the tool is already running in the first tab
    await settle();
    expect(b.client.toolResult).not.toHaveBeenCalled();
    result.resolve("A");
    await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
    for (const e of finished) [a, b].forEach((t) => t.stream.push(e));
    a.stream.end();
    b.stream.end();
    await settle();
    expect(handler(b)).not.toHaveBeenCalled();
    expect(b.client.toolResult).not.toHaveBeenCalled();
  });

  it("the page that asked is gone (closed, or left the conversation): one of the other tabs runs the new calls, once", async () => {
    const a = await asking(() => "A");
    const b = await follower(a.store);
    const c = await follower(a.store);
    a.chat.disconnect(); // the page that asked goes away: its lock is free
    await settle();
    for (const t of [b, c]) t.stream.push(asked);
    await vi.waitFor(() => expect(b.client.toolResult.mock.calls.length + c.client.toolResult.mock.calls.length).toBe(1));
    await settle();
    const [call] = [...b.client.toolResult.mock.calls, ...c.client.toolResult.mock.calls];
    expect(call).toEqual(["run_1", { callId: "c1", output: "B" }]);
    expect(b.client.toolResult.mock.calls.length + c.client.toolResult.mock.calls.length).toBe(1);
    expect(handler(b).mock.calls.length + handler(c).mock.calls.length).toBe(1); // the lock decides: one owner
    b.chat.disconnect();
    c.chat.disconnect();
  });

  const LOCK = "m-ai-a:wgt_1:run:run_1";
  const second = at(2, ev("tool.input_required", { callId: "c2", name: "open_page", title: "open_page", kind: "client", input: {}, timeoutMs: 120000 }));
  const results = (...tabs: ReturnType<typeof tab>[]) => tabs.flatMap((t) => t.client.toolResult.mock.calls);

  it("the page that asked is closed while its tool runs: another tab tells the run the outcome is unknown, once; the next call runs there", async () => {
    const a = await asking(() => new Promise(() => {}));
    const b = await follower(a.store);
    const c = await follower(a.store);
    for (const t of [a, b, c]) t.stream.push(asked);
    await vi.waitFor(() => expect(handler(a)).toHaveBeenCalledOnce());
    await settle();
    expect(results(b, c)).toEqual([]);
    a.chat.disconnect();
    locks().drop(LOCK); // the browser frees a closed page's lock, its tool unfinished
    await vi.waitFor(() => expect(results(b, c)).toHaveLength(1));
    expect(results(b, c)[0]).toEqual(["run_1", { callId: "c1", output: expect.stringContaining("unknown"), isError: true }]);
    for (const t of [b, c]) t.stream.push(second);
    await vi.waitFor(() => expect(results(b, c)).toHaveLength(2));
    await settle();
    expect(results(b, c)[1]).toEqual(["run_1", { callId: "c2", output: "B" }]);
    expect(handler(b).mock.calls.length + handler(c).mock.calls.length).toBe(1);
    expect(results(b, c)).toHaveLength(2);
    b.chat.disconnect();
    c.chat.disconnect();
  });

  it("the page that asked ran the tool but could not send its result, then left: another tab does not run it again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await asking(() => "A");
    const b = await follower(a.store);
    a.client.toolResult.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    a.stream.push(asked);
    await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
    a.chat.disconnect();
    await settle();
    b.stream.push(asked); // late, e.g. a slow connection
    await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledOnce());
    await settle();
    expect(handler(b)).not.toHaveBeenCalled();
    expect(b.client.toolResult.mock.calls[0]).toEqual(["run_1", { callId: "c1", output: expect.stringContaining("unknown"), isError: true }]);
    b.chat.disconnect();
  });

  it("a call that comes with its answer (the server answered for a page gone): nothing runs, nothing is sent", async () => {
    const a = await asking(() => "A");
    a.chat.disconnect();
    await settle();
    const b = await follower(a.store);
    b.stream.push(asked);
    b.stream.push(at(2, ev("tool.completed", { callId: "c1", name: "open_page", isError: true })));
    await settle();
    await settle();
    expect(handler(b)).not.toHaveBeenCalled();
    expect(b.client.toolResult).not.toHaveBeenCalled();
    b.chat.disconnect();
  });

  it("a call that came after the page running the tools left, and that no page started, is run by the next one", async () => {
    const a = await asking(() => "A");
    a.chat.disconnect();
    await settle();
    const b = await follower(a.store);
    const c = await follower(a.store);
    b.stream.push(asked);
    c.stream.push(asked);
    await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledOnce()); // b asked for the lock first
    b.chat.disconnect();
    c.stream.push(second); // only c still follows; it waits for b's lock
    await vi.waitFor(() => expect(c.client.toolResult).toHaveBeenCalledOnce());
    await settle();
    expect(c.client.toolResult.mock.calls[0]).toEqual(["run_1", { callId: "c2", output: "B" }]);
    expect(handler(c)).toHaveBeenCalledOnce();
    expect(results(b, c)).toHaveLength(2);
    c.chat.disconnect();
  });

  it("a page put in the back/forward cache lets another tab take over its tools; shown again, it follows like after a reload", async () => {
    const pageA = new EventTarget();
    vi.stubGlobal("addEventListener", pageA.addEventListener.bind(pageA));
    try {
      const a = await asking(() => new Promise(() => {}));
      const pageB = new EventTarget();
      vi.stubGlobal("addEventListener", pageB.addEventListener.bind(pageB));
      const b = await follower(a.store);
      for (const t of [a, b]) t.stream.push(asked);
      await vi.waitFor(() => expect(handler(a)).toHaveBeenCalledOnce());
      await settle();
      expect(locks().waiting(LOCK)).toBe(1);
      pageA.dispatchEvent(new Event("pagehide"));
      await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledOnce());
      expect(b.client.toolResult.mock.calls[0]).toEqual(["run_1", { callId: "c1", output: expect.stringContaining("unknown"), isError: true }]);
      a.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
      a.stream.events = [asked];
      pageA.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      await vi.waitFor(() => expect(a.client.streamRun).toHaveBeenCalledTimes(2));
      for (const t of [a, b]) t.stream.push(second);
      await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledTimes(2));
      await settle();
      expect(b.client.toolResult.mock.calls[1]).toEqual(["run_1", { callId: "c2", output: "B" }]);
      expect(handler(a)).toHaveBeenCalledOnce();
      expect(a.client.toolResult).not.toHaveBeenCalled();
      a.chat.disconnect();
      b.chat.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a page closed or put away stops following the answer at once (closing, it may still get events): only the tab with the lock runs new calls", async () => {
    const pageA = new EventTarget();
    vi.stubGlobal("addEventListener", pageA.addEventListener.bind(pageA));
    try {
      const a = await asking(() => "A");
      vi.unstubAllGlobals();
      const b = await follower(a.store);
      pageA.dispatchEvent(new Event("pagehide"));
      expect((a.client.streamRun.mock.calls[0]![2] as AbortSignal).aborted).toBe(true); // nothing more reaches it
      b.stream.push(asked);
      await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledOnce());
      expect(b.client.toolResult.mock.calls[0]).toEqual(["run_1", { callId: "c1", output: "B" }]);
      expect(handler(a)).not.toHaveBeenCalled();
      b.chat.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the page that asked, shown again after another tab took over while its question was sent, waits for that tab: each call runs once", async () => {
    const pageA = new EventTarget();
    vi.stubGlobal("addEventListener", pageA.addEventListener.bind(pageA));
    try {
      const a = tab(() => "A");
      vi.unstubAllGlobals();
      const sent = deferred<void>();
      const createRun = a.client.createRun.getMockImplementation()!;
      a.client.createRun.mockImplementationOnce((c: string, content: string) => sent.promise.then(() => createRun(c, content)));
      a.stream.events = [asked]; // what the run has sent once this page follows it
      void a.chat.send("Q");
      await vi.waitFor(() => expect(a.client.createRun).toHaveBeenCalledOnce());
      pageA.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true })); // put away while the question is sent
      // Meanwhile another tab follows the run, takes its free lock and runs the first call.
      const result = deferred<string>();
      const b = tab(() => result.promise, a.store);
      b.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
      await b.chat.load("conv_1");
      await vi.waitFor(() => expect(b.client.streamRun).toHaveBeenCalled());
      b.stream.push(asked);
      await vi.waitFor(() => expect(handler(b)).toHaveBeenCalledOnce());
      pageA.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      sent.resolve();
      await vi.waitFor(() => expect(a.client.streamRun).toHaveBeenCalledOnce());
      await settle();
      expect(locks().waiting(LOCK)).toBe(1); // the page that asked waits for that tab's lock
      expect(a.client.toolResult).not.toHaveBeenCalled(); // no "unknown" while the other tab runs it
      result.resolve("B");
      await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledOnce());
      const c2 = at(3, ev("tool.input_required", { callId: "c2", name: "open_page", title: "open_page", kind: "client", input: {}, timeoutMs: 120000 }));
      for (const t of [a, b]) [at(2, ev("tool.completed", { callId: "c1", name: "open_page", isError: false })), c2].forEach((e) => t.stream.push(e));
      await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledTimes(2));
      for (const t of [a, b]) [at(4, ev("tool.completed", { callId: "c2", name: "open_page", isError: false })), at(5, ev("run.completed", { usage: null }))].forEach((e) => t.stream.push(e));
      a.stream.end();
      b.stream.end();
      await settle();
      await settle();
      expect(b.client.toolResult.mock.calls).toEqual([
        ["run_1", { callId: "c1", output: "B" }],
        ["run_1", { callId: "c2", output: "B" }],
      ]);
      expect(handler(a)).not.toHaveBeenCalled();
      expect(a.client.toolResult).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the page that asked starts a new chat and goes back: it runs the run's new calls again", async () => {
    const a = await asking(() => "A");
    a.stream.push(asked);
    await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
    a.chat.reset();
    await settle();
    a.stream.events = [asked];
    a.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
    await a.chat.load("conv_1");
    await vi.waitFor(() => expect(a.client.streamRun).toHaveBeenCalledTimes(2));
    a.stream.push(at(2, ev("tool.input_required", { callId: "c2", name: "open_page", title: "open_page", kind: "client", input: {}, timeoutMs: 120000 })));
    await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledTimes(2));
    await settle();
    expect(a.client.toolResult.mock.calls.map((c) => c[1])).toEqual([
      { callId: "c1", output: "A" },
      { callId: "c2", output: "A" },
    ]);
    expect(handler(a)).toHaveBeenCalledTimes(2);
    a.chat.disconnect();
  });

  /** A tab with its own storage (session storage): it cannot see what the page that asked sent. */
  async function waiting(result: Promise<string>) {
    const a = await asking(() => result);
    const b = await follower(new Map());
    a.stream.push(asked);
    b.stream.push(asked);
    await settle();
    expect(locks().waiting("m-ai-a:wgt_1:run:run_1")).toBe(1);
    return { a, b };
  }
  /** The page that asked sends its result and leaves: its lock frees. */
  async function leaves(a: ReturnType<typeof tab>, result: { resolve: (v: string) => void }) {
    result.resolve("A");
    await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
    for (const e of finished) a.stream.push(e);
    a.stream.end();
    await settle();
  }

  it("a tab whose answer has ended says nothing when the lock frees", async () => {
    const result = deferred<string>();
    const { a, b } = await waiting(result.promise);
    b.stream.push(at(2, ev("run.cancelled", {})));
    b.stream.end();
    await leaves(a, result);
    expect(b.client.toolResult).not.toHaveBeenCalled();
    expect(handler(b)).not.toHaveBeenCalled();
  });

  it("a tab that saw the call answered says nothing when the lock frees", async () => {
    const result = deferred<string>();
    const { a, b } = await waiting(result.promise);
    b.stream.push(at(2, ev("tool.completed", { callId: "c1", name: "open_page", isError: true })));
    await leaves(a, result);
    expect(b.client.toolResult).not.toHaveBeenCalled();
    b.chat.disconnect();
  });

  it("a tab that leaves the conversation stops waiting for the lock", async () => {
    const { b } = await waiting(new Promise(() => {}));
    b.chat.disconnect();
    await settle();
    expect(locks().waiting("m-ai-a:wgt_1:run:run_1")).toBe(0);
  });

  it("the page that asked leaves the conversation while its tool runs: the other tabs wait for that tool", async () => {
    const result = deferred<string>();
    const a = await asking(() => result.promise);
    const b = await follower(a.store);
    a.stream.push(asked);
    b.stream.push(asked);
    a.chat.reset(); // a new chat in that tab: its run is left, its tool still runs
    await settle();
    expect(b.client.toolResult).not.toHaveBeenCalled();
    result.resolve("A");
    await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
    await settle();
    expect(a.client.toolResult.mock.calls[0]).toEqual(["run_1", { callId: "c1", output: "A" }]);
    expect(b.client.toolResult).not.toHaveBeenCalled();
    b.chat.disconnect();
  });

  it("tabs writing at once never undo the mark of a call started (one record each): it is not run again", async () => {
    const result = deferred<string>();
    const a = await asking(() => result.promise);
    const b = await follower(a.store);
    // Tab b sees the browser's storage as it was before a's writes reached it (each tab has its copy; the last write wins).
    const before = new Map(a.store);
    const read = b.client.get;
    b.client.get = (k: string, w?: string) => (w === "session" ? b.tab : before).get(k) ?? null;
    a.stream.push(asked);
    await vi.waitFor(() => expect(handler(a)).toHaveBeenCalledOnce());
    b.stream.push(asked);
    b.stream.push(at(2, ev("tool.started", { callId: "x1", name: "search_knowledge", title: "Search" })));
    await settle();
    b.client.get = read;
    a.chat.disconnect();
    locks().drop(LOCK); // closed while its tool runs
    await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledOnce());
    expect(handler(b)).not.toHaveBeenCalled();
    expect(b.client.toolResult.mock.calls[0]).toEqual(["run_1", { callId: "c1", output: expect.stringContaining("unknown"), isError: true }]);
    b.chat.disconnect();
  });

  it("what a run's events and calls leave in the browser expires (swept at the next load)", () => {
    expect(tab(() => "A").client.sweep).toHaveBeenCalledWith("mark:", 3600_000);
  });

  it("storage \"session\": a duplicated tab (a copy of the first one's storage) does not run a call the first one started", async () => {
    const result = deferred<string>();
    const a = await asking(() => result.promise, { session: true });
    const copy = new Map(a.tab); // duplicated before the call came
    const b = await follower(a.store, [], { session: true, tab: copy });
    a.stream.push(asked);
    b.stream.push(asked);
    await vi.waitFor(() => expect(handler(a)).toHaveBeenCalledOnce());
    a.chat.disconnect();
    locks().drop(LOCK);
    await vi.waitFor(() => expect(b.client.toolResult).toHaveBeenCalledOnce());
    expect(handler(b)).not.toHaveBeenCalled();
    expect(a.store.get("mark:run_1:c1")).toMatch(/^a,/); // in local storage (opaque ids that expire), answered by b
    b.chat.disconnect();
  });

  it("a page shown again from the back/forward cache while its own tool runs waits for it: one result, the real one", async () => {
    const pageA = new EventTarget();
    vi.stubGlobal("addEventListener", pageA.addEventListener.bind(pageA));
    try {
      const result = deferred<string>();
      const a = await asking(() => result.promise);
      a.stream.push(asked);
      await vi.waitFor(() => expect(handler(a)).toHaveBeenCalledOnce());
      pageA.dispatchEvent(new Event("pagehide"));
      await settle();
      a.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
      a.stream.events = [asked];
      pageA.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      await vi.waitFor(() => expect(a.client.streamRun).toHaveBeenCalledTimes(2));
      await settle();
      expect(a.client.toolResult).not.toHaveBeenCalled();
      result.resolve("A");
      await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
      await settle();
      expect(a.client.toolResult.mock.calls).toEqual([["run_1", { callId: "c1", output: "A" }]]);
      expect(handler(a)).toHaveBeenCalledOnce();
      a.chat.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a page whose tool result did not reach the server, shown again from the back/forward cache: the run is told the outcome is unknown", async () => {
    const pageA = new EventTarget();
    vi.stubGlobal("addEventListener", pageA.addEventListener.bind(pageA));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const a = await asking(() => "A");
      a.client.toolResult.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      a.stream.push(asked);
      await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
      await settle();
      pageA.dispatchEvent(new Event("pagehide"));
      await settle();
      a.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
      a.stream.events = [asked];
      pageA.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledTimes(2));
      expect(a.client.toolResult.mock.calls[1]).toEqual(["run_1", { callId: "c1", output: expect.stringContaining("unknown"), isError: true }]);
      expect(handler(a)).toHaveBeenCalledOnce();
      a.chat.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a page put in the back/forward cache while it waits for the run's lock leaves the queue: the next tab is not held up", async () => {
    const a = await asking(() => new Promise(() => {}));
    const pageB = new EventTarget();
    vi.stubGlobal("addEventListener", pageB.addEventListener.bind(pageB));
    try {
      const b = await follower(a.store);
      vi.unstubAllGlobals();
      const c = await follower(a.store);
      for (const t of [a, b, c]) t.stream.push(asked);
      await vi.waitFor(() => expect(locks().waiting(LOCK)).toBe(2));
      pageB.dispatchEvent(new Event("pagehide"));
      await vi.waitFor(() => expect(locks().waiting(LOCK)).toBe(1));
      a.chat.disconnect();
      locks().drop(LOCK);
      await vi.waitFor(() => expect(c.client.toolResult).toHaveBeenCalledOnce());
      expect(b.client.toolResult).not.toHaveBeenCalled();
      c.chat.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a page put away while its next question waits for the answer it followed leaves the lock queue too; the question goes on", async () => {
    const result = deferred<string>();
    const a = await asking(() => result.promise);
    const pageB = new EventTarget();
    vi.stubGlobal("addEventListener", pageB.addEventListener.bind(pageB));
    try {
      const b = await follower(a.store);
      vi.unstubAllGlobals();
      for (const t of [a, b]) t.stream.push(asked);
      await vi.waitFor(() => expect(locks().waiting(LOCK)).toBe(1)); // b waits behind the page that asked
      result.resolve("A");
      await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
      const answered = [
        at(2, ev("tool.completed", { callId: "c1", name: "open_page", isError: false })),
        at(3, ev("message.started", { messageId: "msg_a" })),
        at(4, ev("message.completed", { message: msg({ id: "msg_a", role: "assistant", content: TEXT }) })),
      ];
      for (const e of answered) [a, b].forEach((t) => t.stream.push(e));
      // b asks next while the run still sends its follow-up questions: refused until it ends.
      b.client.createRun.mockRejectedValueOnce(new ApiError(409, "conflict", "an answer is already being generated in this conversation"));
      b.client.createRun.mockResolvedValueOnce({ run: { id: "run_2", conversationId: "conv_1", status: "running", createdAt: NOW }, userMessage: msg({ id: "msg_u2", role: "user", content: "Q2" }) });
      void b.chat.send("Q2");
      await vi.waitFor(() => expect(b.client.createRun).toHaveBeenCalledOnce());
      expect(locks().waiting(LOCK)).toBe(1);
      pageB.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
      await vi.waitFor(() => expect(locks().waiting(LOCK)).toBe(0));
      pageB.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      for (const t of [a, b]) t.stream.push(at(5, ev("run.completed", { usage: null })));
      b.stream.end();
      await vi.waitFor(() => expect(b.client.createRun).toHaveBeenCalledTimes(2));
      expect(b.client.cancelRun).not.toHaveBeenCalled();
      expect(b.chat.running?.runId).toBe("run_2");
      a.chat.disconnect();
      b.chat.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a widget removed stops listening to the page (back/forward cache)", () => {
    let listening = 0;
    vi.stubGlobal("addEventListener", (_t: string, _f: unknown, o?: { signal?: AbortSignal }) => {
      listening++;
      o?.signal?.addEventListener("abort", () => listening--);
    });
    try {
      const s = tab(() => "A");
      expect(listening).toBe(2);
      s.chat.destroy();
      expect(listening).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("without Web Locks the other tabs never answer for that page (the server does, after its wait)", async () => {
    useLocks(undefined);
    try {
      const a = await asking(() => new Promise(() => {}));
      const b = await follower(a.store);
      a.stream.push(asked);
      b.stream.push(asked);
      a.chat.disconnect();
      await settle();
      expect(handler(a)).toHaveBeenCalledOnce();
      expect(handler(b)).not.toHaveBeenCalled();
      expect(b.client.toolResult).not.toHaveBeenCalled();
      b.chat.disconnect();
    } finally {
      useLocks(fakeLocks());
    }
  });

  it("a browser that refuses the lock (site data blocked): the page that asked runs its tools, once each; the other tabs never answer", async () => {
    const refuse: (() => void)[] = [];
    useLocks({ request: () => new Promise((_, reject) => refuse.push(() => reject(new DOMException("The operation is insecure.", "SecurityError")))) });
    try {
      const a = await asking(() => "A");
      const b = await follower(a.store);
      for (const t of [a, b]) t.stream.push(asked);
      await settle();
      expect(a.client.toolResult).not.toHaveBeenCalled(); // waits for the answer about the lock
      refuse.forEach((r) => r());
      await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledOnce());
      for (const t of [a, b]) t.stream.push(second);
      await vi.waitFor(() => expect(a.client.toolResult).toHaveBeenCalledTimes(2));
      await settle();
      expect(a.client.toolResult.mock.calls).toEqual([
        ["run_1", { callId: "c1", output: "A" }],
        ["run_1", { callId: "c2", output: "A" }],
      ]);
      expect(handler(a)).toHaveBeenCalledTimes(2);
      expect(handler(b)).not.toHaveBeenCalled();
      expect(b.client.toolResult).not.toHaveBeenCalled();
      a.chat.disconnect();
      b.chat.disconnect();
    } finally {
      useLocks(fakeLocks());
    }
  });

  it("the page that asked stops following while it waits for another tab's lock (put away, or left): it runs nothing", async () => {
    const pageA = new EventTarget();
    vi.stubGlobal("addEventListener", pageA.addEventListener.bind(pageA));
    try {
      const a = tab(() => "A");
      vi.unstubAllGlobals();
      const b = tab(() => new Promise(() => {}), a.store);
      b.client.listMessages.mockResolvedValueOnce({ items: [question, writing], nextCursor: null });
      await b.chat.load("conv_1");
      await vi.waitFor(() => expect(b.client.streamRun).toHaveBeenCalled());
      b.stream.push(asked);
      await vi.waitFor(() => expect(handler(b)).toHaveBeenCalledOnce()); // the other tab holds the run's lock
      a.stream.events = [asked];
      void a.chat.send("Q");
      await vi.waitFor(() => expect(locks().waiting(LOCK)).toBe(1));
      pageA.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
      await vi.waitFor(() => expect(locks().waiting(LOCK)).toBe(0));
      await settle();
      expect(handler(a)).not.toHaveBeenCalled();
      expect(a.client.toolResult).not.toHaveBeenCalled();
      b.chat.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("files the server does not take", () => {
  const png = () => ({ blob: new Blob(["png"], { type: "image/png" }), name: "a.png", url: "blob:a", image: true });

  it("the files go back to the tray with the reason; nothing is asked", async () => {
    for (const [err, code, text] of [
      [new ApiError(400, "file_empty", "empty"), "file_empty", T.fileEmpty],
      [new ApiError(507, "storage_full", "full", 60), "storage_full", T.storageFull],
      // Servers before 1.0.42 say it only in English.
      [new ApiError(400, "bad_request", "the file could not be read (it may be damaged or password-protected)"), "file_unreadable", T.fileUnreadable],
      [new ApiError(429, "rate_limited", "attachment storage for this site is full; try again later"), "storage_full", T.storageFull],
      [new ApiError(400, "bad_request", "file larger than 10 MiB"), "file_too_large", T.fileTooLarge],
    ] as const) {
      const s = setup();
      s.client.uploadAttachment.mockRejectedValueOnce(err);
      const files = [png()];
      await s.chat.send("Look", false, files);
      expect(s.client.createRun).not.toHaveBeenCalled();
      expect(s.chat.messages).toEqual([]);
      expect(files[0]).toMatchObject({ error: text });
      expect(s.view.filesBack).toHaveBeenCalledWith(files, "Look", false);
      expect(events(s, "error")).toEqual([{ code, message: text }]);
    }
  });

  it("a chat that takes no files says so (the attach button goes)", async () => {
    const s = setup();
    s.client.uploadAttachment.mockRejectedValueOnce(new ApiError(400, "files_unavailable", "no files"));
    const files = [png()];
    await s.chat.send("Look", false, files);
    expect(s.view.filesBack).toHaveBeenCalledWith(files, "Look", true);
  });

  it("Retry after a failed answer asks again with the same files (uploaded once)", async () => {
    const s = setup();
    s.client.createRun.mockRejectedValueOnce(new ApiError(0, "network", "network error"));
    await s.chat.send("Look", false, [png()]);
    const failed = s.chat.messages[1]!;
    expect(failed).toMatchObject({ status: "failed", retryText: "Look" });
    s.chat.retry(failed);
    await vi.waitFor(() => expect(s.chat.messages[1]!.status).toBe("complete"));
    expect(s.client.uploadAttachment).toHaveBeenCalledOnce();
    expect(s.client.createRun.mock.calls[1]![5]).toEqual(["att_a.png"]);
    expect(s.chat.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });
});

describe("while an answer streams", () => {
  it("a lost connection says so, and the line goes once it is back", async () => {
    const s = setup();
    s.client.streamRun.mockImplementationOnce(async (_id, onEvent, _signal, onConnection?: (lost: boolean) => void) => {
      onEvent(ev("message.started", { messageId: "msg_a" }));
      onConnection!(true);
      expect(s.chat.messages[1]!.offline).toBe(true);
      onConnection!(false);
      for (const e of ANSWER.slice(2)) onEvent(e);
    });
    await s.chat.send("Q");
    expect(s.view.announce).toHaveBeenCalledWith(T.reconnecting);
    expect(s.chat.messages[1]).toMatchObject({ offline: false, status: "complete" });
  });

  it("an answer made of passages only (no summary) is marked", async () => {
    for (const mode of ["quotes_budget", "quotes_fallback", "something_new"]) {
      const done = { ...msg({ id: "msg_a", role: "assistant", content: TEXT }), mode } as Message;
      const s = setup({ events: [ev("message.started", { messageId: "msg_a" }), ev("message.completed", { message: done }), ev("run.completed", { usage: null })] });
      await s.chat.send("Q");
      expect(s.chat.messages[1]!.quotes).toBe(mode !== "something_new");
    }
  });

  it("a request for a person with no answer text: its notice only, no 'answer ready' read out", async () => {
    const empty = msg({ id: "msg_a", role: "assistant", content: "" });
    const s = setup({
      events: [ev("message.started", { messageId: "msg_a" }), ev("handoff.requested", { message: "A person will answer here.", url: null }), ev("message.completed", { message: empty }), ev("run.completed", { usage: null })],
    });
    await s.chat.send("I want to talk to a person");
    expect(s.chat.messages[1]).toMatchObject({ content: "", status: "complete", handoff: { message: "A person will answer here.", url: null } });
    expect(s.view.announce).not.toHaveBeenCalledWith(expect.stringContaining(T.answerReady));
    expect(s.chat.answering).toBe(false);
  });

  it("sends the language asked for when the page sets none", async () => {
    const s = setup();
    const chat = new ChatController({ client: s.client as unknown as Client, ctx: { emit: () => {}, options: { pageContext: false }, tools: new Map() } as unknown as ChatDeps["ctx"], env: { t: T }, ready: async () => {}, view: s.view, locale: () => "it-IT" }, {});
    await chat.send("Q");
    expect(s.client.createRun.mock.calls[0]![2]).toMatchObject({ locale: "it-IT" });
  });

  it("a question asked before the visitor is known goes into a new conversation when the kept one is someone else's", async () => {
    const s = setup({ stored: "conv_1" });
    s.client.createConversation.mockResolvedValueOnce(conv({ id: "conv_2" }));
    // The session finds the kept state is another visitor's (see Client.own): the page forgets it.
    s.client.canStart.mockImplementationOnce(async () => (s.chat.forget(), true));
    await s.chat.send("Q");
    expect(s.client.createRun.mock.calls.map((c) => c[0])).toEqual(["conv_2"]);
  });
});

describe("a request for a person, across pages and reloads", () => {
  it("is kept for the next pages while open, and forgotten once closed", async () => {
    const s = setup();
    await s.chat.human.request();
    expect(JSON.parse(s.store.get("handoff")!)).toEqual({ c: "conv_1", t: expect.any(Number) });
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "assistant", handoffRequestedAt: NOW, handoffEnded: "resolved" }) }));
    expect(s.store.has("handoff")).toBe(false);
  });

  it("its notices come back after a reload, in place", async () => {
    const s = setup();
    await s.chat.send("Q1");
    await s.chat.human.request();
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria" }) }));
    const again = setup();
    for (const [k, v] of s.store) again.store.set(k, v);
    again.client.listMessages.mockResolvedValueOnce({
      items: [msg({ id: "msg_u", role: "user", content: "Q1" }), msg({ id: "msg_a", role: "assistant", content: TEXT }), msg({ id: "msg_h", role: "assistant", content: "Hi", author: { type: "human", name: "Maria" } })],
      nextCursor: null,
    });
    again.client.getConversation.mockResolvedValueOnce(conv({ mode: "human", agentName: "Maria", handoffRequestedAt: NOW }));
    await again.chat.load("conv_1");
    expect(again.chat.messages.map((m) => [m.role, m.id, m.content, m.handoff?.message ?? null])).toEqual([
      ["user", "msg_u", "Q1", null],
      ["assistant", "msg_a", TEXT, null],
      ["notice", null, "", "A person will answer here."],
      ["notice", null, T.agentJoined.replace("{name}", "Maria"), null],
      ["assistant", "msg_h", "Hi", null],
    ]);
  });

  it("an assistant's own request keeps its box on the answer after a reload", async () => {
    const answer = msg({ id: "msg_a", role: "assistant", content: TEXT });
    const s = setup({
      events: [ev("message.started", { messageId: "msg_a" }), ev("handoff.requested", { message: "Call us", url: "https://example.org/contact" }), ev("message.completed", { message: answer }), ev("run.completed", { usage: null })],
    });
    await s.chat.send("Q1");
    expect(s.chat.human.pending).toBe(true);
    const again = setup();
    for (const [k, v] of s.store) again.store.set(k, v);
    again.client.listMessages.mockResolvedValueOnce({ items: [msg({ id: "msg_u", role: "user", content: "Q1" }), answer], nextCursor: null });
    await again.chat.load("conv_1");
    expect(again.chat.messages[1]!.handoff).toEqual({ message: "Call us", url: "https://example.org/contact" });
  });

  it("is forgotten after a day without activity, or when its conversation cannot be followed (404, 403)", async () => {
    const s = setup();
    s.store.set("handoff", JSON.stringify({ c: "conv_1", t: Date.now() - HANDOFF_NOTE_MAX_MS - 1 }));
    expect(s.chat.human.note()).toBeNull();
    expect(s.store.has("handoff")).toBe(false);
    s.store.set("handoff", JSON.stringify({ c: "conv_1", t: Date.now() - HANDOFF_NOTE_MAX_MS + 60_000 }));
    expect(s.chat.human.note()).toMatchObject({ c: "conv_1" });
    for (const [status, code] of [[404, "not_found"], [403, "forbidden"]] as const) {
      const gone = setup();
      gone.client.followConversation.mockRejectedValueOnce(new ApiError(status, code, "no"));
      await gone.chat.human.request();
      await vi.waitFor(() => expect(gone.store.has("handoff")).toBe(false));
    }
    // Not when the server refuses the page itself (its origin).
    const kept = setup();
    kept.client.followConversation.mockRejectedValueOnce(new ApiError(403, "origin_not_allowed", "no"));
    await kept.chat.human.request();
    await vi.waitFor(() => expect(kept.client.followConversation).toHaveBeenCalledOnce());
    await new Promise((r) => setTimeout(r, 20));
    expect(kept.store.has("handoff")).toBe(true);
  });

  it("two tabs of one conversation keep each notice once", async () => {
    const items = [msg({ id: "msg_u", role: "user", content: "Q1" }), msg({ id: "msg_a", role: "assistant", content: TEXT })];
    const a = setup();
    await a.chat.send("Q1");
    await a.chat.human.request();
    const b = setup({ shared: a.store });
    b.client.listMessages.mockResolvedValueOnce({ items, nextCursor: null });
    b.client.getConversation.mockResolvedValueOnce(conv({ handoffRequestedAt: new Date().toISOString(), handoffEnded: null }));
    await b.chat.load("conv_1");
    for (const s of [a, b]) s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria" }) }));
    // A reload in either tab: each notice once.
    const c = setup({ shared: a.store });
    c.client.listMessages.mockResolvedValueOnce({ items, nextCursor: null });
    c.client.getConversation.mockResolvedValueOnce(conv({ mode: "human", agentName: "Maria", handoffRequestedAt: NOW }));
    await c.chat.load("conv_1");
    expect(c.chat.messages.filter((m) => m.role === "notice").map((m) => m.handoff?.message ?? m.content)).toEqual([
      "A person will answer here.",
      T.agentJoined.replace("{name}", "Maria"),
    ]);
  });

  it("repeats are kept: asking twice, a person joining again after handing back; in their order after a reload", async () => {
    const s = setup();
    await s.chat.send("Q1");
    await s.chat.human.request();
    await s.chat.human.request();
    const update = (id: number, c: Partial<Conversation>) => ({ ...cev("conversation.updated", { conversation: conv(c) }), id });
    s.conversation.push(update(1, { mode: "human", agentName: "Maria" }));
    s.conversation.push(update(2, { mode: "assistant", handoffRequestedAt: NOW, handoffEnded: "released" }));
    s.conversation.push(update(3, { mode: "human", agentName: "Maria" }));
    // The hand-back's notice waits for the settings, the one after it for that one.
    await vi.waitFor(() => expect(s.chat.messages.filter((m) => m.role === "notice")).toHaveLength(5));
    const again = setup({ shared: s.store });
    again.client.listMessages.mockResolvedValueOnce({ items: [msg({ id: "msg_u", role: "user", content: "Q1" }), msg({ id: "msg_a", role: "assistant", content: TEXT })], nextCursor: null });
    again.client.getConversation.mockResolvedValueOnce(conv({ mode: "human", agentName: "Maria", handoffRequestedAt: NOW }));
    await again.chat.load("conv_1");
    const joined = T.agentJoined.replace("{name}", "Maria");
    expect(again.chat.messages.filter((m) => m.role === "notice").map((m) => m.handoff?.message ?? m.content)).toEqual([
      "A person will answer here.",
      "A person will answer here.",
      joined,
      T.handoffReleased,
      joined,
    ]);
  });

  it("a day without activity counts from the last message or change, not from bookkeeping", async () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      await s.chat.send("Q1");
      await s.chat.human.request();
      const t = () => (JSON.parse(s.store.get("handoff")!) as { t: number }).t;
      const asked = t();
      await vi.advanceTimersByTimeAsync(HANDOFF_NOTE_MAX_MS - 60_000);
      // Each page view saves the unread count and where the conversation's stream starts.
      s.chat.human.keep({ u: 1 });
      s.chat.human.keep({ e: "9" });
      expect(t()).toBe(asked);
      // A reply from the person: activity.
      s.conversation.push(cev("message.created", { message: msg({ id: "msg_h", role: "assistant", content: "Hi", author: { type: "human", name: "Maria" } }) }));
      expect(t()).toBe(Date.now());
      await vi.advanceTimersByTimeAsync(HANDOFF_NOTE_MAX_MS - 1000);
      s.chat.human.keep({ u: 2 });
      expect(s.chat.human.note()).not.toBeNull();
      await vi.advanceTimersByTimeAsync(2000);
      expect(s.chat.human.note()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a long wait adds nothing to the conversation (1.0.47: the strip says from the start that the assistant can still help)", async () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      await s.chat.human.request();
      const notices = s.chat.messages.filter((m) => m.role === "notice").length;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(s.chat.messages.filter((m) => m.role === "notice")).toHaveLength(notices);
      // A person joins: no more waiting.
      s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria" }) }));
      expect(s.chat.human.pending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the limit on a wait for a person (1.0.47)", () => {
  const BUSY = "All our operators are busy right now. You can keep writing to the assistant here.";
  const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
  const cfg = (waitMinutes = 3) =>
    ({
      widgetId: "wgt_1",
      mainLocale: "en",
      languages: { en: { name: "English", handoff: { question: "Talk to an operator?", line: "The request goes to the office's staff.", yes: "Yes", no: "No", cancel: "Cancel the request", busy: BUSY } } },
      handoff: { enabled: true, url: null, label: null, confirm: true, waitMinutes, afterWait: "contacts", phone: "+39 06 1234 5678", email: null },
    }) as unknown as PublicWidgetConfig;
  /** A request made now whose wait the server ends after `minutes`. */
  async function asked(minutes = 3) {
    const s = setup({ cfg: cfg(minutes) });
    s.client.handoff.mockResolvedValueOnce({ message: "A person will answer here.", url: null, requestedAt: NOW, expiresAt: at(minutes * 60_000) } as never);
    await s.chat.human.request();
    return s;
  }
  const ended = (how: "expired" | "cancelled") => conv({ mode: "assistant", handoffRequestedAt: NOW, handoffEnded: how, handoffWaitingSince: null, handoffExpiresAt: null });
  const busy = (s: ReturnType<typeof setup>) => s.chat.messages.filter((m) => m.role === "notice" && m.content === BUSY);

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(NOW), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    return () => vi.useRealTimers();
  });

  it("a wait the server gives no limit (a request a 1.0.46 server recorded, asked again): nothing is checked, it goes on", async () => {
    const s = setup({ cfg: cfg() });
    s.client.handoff.mockResolvedValueOnce({ message: "A person will answer here.", url: null, requestedAt: NOW, expiresAt: null } as never);
    await s.chat.human.request();
    expect(s.chat.human.pending).toBe(true);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(s.client.getConversation).not.toHaveBeenCalled();
    expect(s.chat.human.pending).toBe(true);
    expect(busy(s)).toEqual([]);
  });

  it("no event at the limit: the server is asked a little after it, and its end shows once with the contacts", async () => {
    const s = await asked();
    expect(s.chat.human.pending).toBe(true);
    await vi.advanceTimersByTimeAsync(180_000 + EXPIRY_CHECK_MS - 1000);
    expect(s.client.getConversation).not.toHaveBeenCalled();
    s.client.getConversation.mockResolvedValue(ended("expired"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.client.getConversation).toHaveBeenCalledTimes(1);
    expect(s.chat.human.pending).toBe(false);
    expect(busy(s)).toEqual([expect.objectContaining({ contacts: true })]);
    // The server's event comes too: no second notice.
    s.conversation.push(cev("conversation.updated", { conversation: ended("expired") }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(busy(s)).toHaveLength(1);
    expect(s.client.getConversation).toHaveBeenCalledTimes(1);
  });

  it("the server still says the visitor waits at the limit: asked again a few times, then no more", async () => {
    const s = await asked();
    s.client.getConversation.mockResolvedValue(conv({ mode: "assistant", handoffRequestedAt: NOW, handoffEnded: null, handoffWaitingSince: NOW, handoffExpiresAt: at(180_000) }));
    await vi.advanceTimersByTimeAsync(180_000 + EXPIRY_CHECK_MS + 10 * EXPIRY_CHECK_MS);
    expect(s.client.getConversation).toHaveBeenCalledTimes(4);
    expect(s.chat.human.pending).toBe(true);
    expect(busy(s)).toEqual([]);
  });

  it("a person who joins a second before the limit: no busy text, the server is not asked", async () => {
    const s = await asked();
    await vi.advanceTimersByTimeAsync(179_000);
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria", handoffRequestedAt: NOW, handoffEnded: null, handoffWaitingSince: null, handoffExpiresAt: null }) }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(s.chat.human.mode).toBe("human");
    expect(s.chat.human.pending).toBe(false);
    expect(s.client.getConversation).not.toHaveBeenCalled();
    expect(busy(s)).toEqual([]);
  });

  it("the device's clock 10 minutes ahead of the server's: the server is asked after the server's limit, not at once", async () => {
    const SKEW = 10 * 60_000;
    vi.setSystemTime(Date.parse(NOW) + SKEW);
    const s = setup({ cfg: cfg() });
    // The server's time, as its answers tell (client.ts: their Date header).
    Object.assign(s.client, { now: () => Date.now() - SKEW });
    s.client.handoff.mockResolvedValueOnce({ message: "A person will answer here.", url: null, requestedAt: NOW, expiresAt: at(180_000) } as never);
    const waiting = conv({ mode: "assistant", handoffRequestedAt: NOW, handoffEnded: null, handoffWaitingSince: NOW, handoffExpiresAt: at(180_000) });
    // Until the server's limit it says the visitor waits; after it, that the wait ended.
    s.client.getConversation.mockImplementation(async () => (Date.now() - SKEW < Date.parse(NOW) + 180_000 ? waiting : ended("expired")));
    await s.chat.human.request();
    expect(s.chat.human.waitingSince).toBe(Date.now() - SKEW);
    await vi.advanceTimersByTimeAsync(170_000);
    expect(s.client.getConversation).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.client.getConversation).toHaveBeenCalledTimes(1);
    expect({ pending: s.chat.human.pending, busy: busy(s).length }).toEqual({ pending: false, busy: 1 });
  });

  it("a check at the limit answered after a newer event (a person joined): its older answer changes nothing", async () => {
    const s = await asked();
    let answer!: (c: Conversation) => void;
    s.client.getConversation.mockImplementationOnce(() => new Promise<Conversation>((r) => (answer = r)));
    await vi.advanceTimersByTimeAsync(180_000 + EXPIRY_CHECK_MS);
    expect(s.client.getConversation).toHaveBeenCalledTimes(1);
    // The server read the conversation (still waiting) just before a person joined; the join's event arrives first.
    s.conversation.push(cev("conversation.updated", { conversation: conv({ mode: "human", agentName: "Maria", handoffRequestedAt: NOW, handoffEnded: null, handoffWaitingSince: null, handoffExpiresAt: null }) }));
    answer(conv({ mode: "assistant", handoffRequestedAt: NOW, handoffEnded: null, handoffWaitingSince: NOW, handoffExpiresAt: at(180_000) }));
    await vi.advanceTimersByTimeAsync(60_000);
    const notices = s.chat.messages.filter((m) => m.role === "notice" && m.content).map((m) => m.content);
    expect({ mode: s.chat.human.mode, notices }).toEqual({ mode: "human", notices: [T.agentJoined.replace("{name}", "Maria")] });
    expect(s.client.getConversation).toHaveBeenCalledTimes(1);
  });

  it("the end at the limit while the chat is closed: one unread item, read out as the busy text", async () => {
    const s = await asked();
    s.conversation.push(cev("conversation.updated", { conversation: ended("expired") }));
    expect(s.view.unread).toHaveBeenCalledExactlyOnceWith(BUSY);
    // A cancel is the visitor's own doing: nothing unread.
    const c = await asked();
    c.conversation.push(cev("conversation.updated", { conversation: ended("cancelled") }));
    expect(c.view.unread).not.toHaveBeenCalled();
  });

  it("cancelled: the visitor is told once, also when the server's event follows", async () => {
    const s = await asked();
    const cancelHandoff = vi.fn(async () => ended("cancelled"));
    Object.assign(s.client, { cancelHandoff });
    await s.chat.human.cancel();
    expect(cancelHandoff).toHaveBeenCalledWith("conv_1");
    expect(s.chat.human.pending).toBe(false);
    s.conversation.push(cev("conversation.updated", { conversation: ended("cancelled") }));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(s.chat.messages.filter((m) => m.content === T.handoffCancelled)).toHaveLength(1);
    expect(busy(s)).toEqual([]);
    expect(s.client.getConversation).not.toHaveBeenCalled();
  });
});
