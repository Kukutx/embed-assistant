// The conversation logic without a DOM (Node environment): a scripted client and a recording view.
import type { Conversation, ConversationEvent, Message, RunEvent } from "@embed-assistant/protocol";
import { describe, expect, it, vi } from "vitest";
import { ChatController, type ChatDeps, type ChatView } from "../src/chat/controller.js";
import { ApiError, type Client } from "../src/client.js";
import { stringsFor } from "../src/i18n.js";
import type { ToolRegistration } from "../src/shared.js";

const T = stringsFor("en").t;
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
}

function setup(o: Setup = {}) {
  const store = new Map<string, string>(o.stored ? [["conversation", o.stored]] : []);
  const emitted: [string, unknown][] = [];
  const stream = { events: o.events ?? ANSWER, push: (_e: RunEvent) => {}, end: () => {} };
  const conversation = { push: (_e: ConversationEvent) => {} };
  const client = {
    get: (k: string) => store.get(k) ?? null,
    set: (k: string, v: string | null) => void (v === null ? store.delete(k) : store.set(k, v)),
    newIdempotencyKey: () => "key_1",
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
  } satisfies ChatView;
  const ctx = {
    emit: (e: string, d?: unknown) => void emitted.push([e, d]),
    options: { pageContext: false, messageContent: o.messageContent ?? true },
    tools: new Map((o.tools ?? []).map((t) => [t.name, t])),
  } as unknown as ChatDeps["ctx"];
  const chat = new ChatController({ client: client as unknown as Client, ctx, env: { t: T }, ready: async () => {}, view }, {});
  return { chat, client, view, emitted, store, stream, conversation };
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

  it("stopping the waiting question cancels only that question", async () => {
    const s = setup({ hold: true, events: ANSWERED });
    const first = s.chat.send("Q1");
    await vi.waitFor(() => expect(s.chat.messages[1]!.status).toBe("complete"));
    const second = s.chat.send("Q2");
    await vi.waitFor(() => expect(s.chat.answering).toBe(true));
    await s.chat.stop();
    await second;
    expect(s.client.createRun).toHaveBeenCalledOnce();
    expect(s.chat.running?.runId).toBe("run_1"); // still open for its follow-up questions
    s.stream.end();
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
    expect(s.client.createRun).toHaveBeenCalledOnce();
    open[0]!();
    await first;
    await vi.waitFor(() => expect(s.chat.messages.at(-1)!.status).toBe("complete"));
    open[1]!();
    await third;
    expect(s.client.createRun).toHaveBeenCalledTimes(2);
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
});

describe("page tools and approvals", () => {
  const cart: ToolRegistration = { name: "read_cart", description: "Reads the cart. Use it for orders.", handler: (args) => ({ items: args.n }) };
  const broken: ToolRegistration = { name: "broken", description: "Fails", handler: () => Promise.reject(new Error("no cart here")) };

  it("runs the page's tool and sends back what it returned", async () => {
    const s = setup({
      tools: [cart, broken],
      events: [
        ev("tool.input_required", { callId: "c1", name: "read_cart", title: "read_cart", kind: "client", input: { n: 2 }, timeoutMs: 60000 }),
        ev("tool.input_required", { callId: "c2", name: "broken", title: "broken", kind: "client", input: {}, timeoutMs: 60000 }),
        ev("tool.input_required", { callId: "c3", name: "missing", title: "Missing tool", kind: "client", input: {}, timeoutMs: 60000 }),
      ],
    });
    await s.chat.send("What is in my cart?");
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

  it("the visitor asks for a person", async () => {
    const s = setup();
    await s.chat.human.request();
    expect(s.client.handoff).toHaveBeenCalledWith("conv_1");
    expect(s.chat.messages).toMatchObject([{ role: "notice", handoff: { message: "A person will answer here.", url: null } }]);
    expect(events(s, "handoff")).toEqual([{ conversationId: "conv_1", trigger: "visitor", message: "A person will answer here.", url: null }]);
    expect(s.chat.human.pending).toBe(true);
    expect(s.view.announce).toHaveBeenCalledWith("A person will answer here.");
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
    expect(s.client.handoff).toHaveBeenCalledWith("conv_1");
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
    expect(s.client.handoff).toHaveBeenCalledWith("conv_1");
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
    expect(s.chat.messages.at(-1)).toMatchObject({ role: "notice", content: T.backToAssistant });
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
