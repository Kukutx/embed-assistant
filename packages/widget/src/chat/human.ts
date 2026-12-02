/**
 * A person on the team: asking for one (handoff), following the conversation while they join and
 * answer, and sending them the visitor's messages. No DOM.
 */
import type { Conversation, ConversationEvent } from "@embed-assistant/protocol";
import { ApiError } from "../client.js";
import { errorText } from "../format.js";
import { plainText } from "../markdown.js";
import type { ChatController, ChatDeps } from "./controller.js";
import { fromMessage, localMessage } from "./model.js";

export class Human {
  /** `human` while a person on the team handles the conversation. */
  mode: "assistant" | "human" = "assistant";
  agentName: string | null = null;
  /** The visitor asked for a person and nobody has joined yet. */
  pending = false;
  private following: { id: string; abort: AbortController } | null = null;

  constructor(
    private readonly chat: ChatController,
    private readonly d: ChatDeps,
  ) {}

  /** Listen for a person joining and their replies (after a handoff). */
  follow(id: string) {
    if (this.following?.id === id) return;
    this.following?.abort.abort();
    const abort = new AbortController();
    this.following = { id, abort };
    void this.d.client.followConversation(id, (e) => this.onEvent(id, e), abort.signal);
  }

  unfollow() {
    this.following?.abort.abort();
    this.following = null;
  }

  private onEvent(id: string, e: ConversationEvent) {
    const { chat } = this;
    if (id !== chat.conversationId) return;
    if (e.type === "conversation.updated") {
      this.setMode(e.data.conversation.mode ?? "assistant", e.data.conversation.agentName ?? null, true);
      return;
    }
    const m = e.data.message;
    if (chat.messages.some((x) => x.id === m.id)) return;
    // Our own message, echoed before the send request returned its id.
    const pending = m.role === "user" ? chat.messages.find((x) => x.role === "user" && x.id === null && x.content === m.content) : undefined;
    if (pending) {
      pending.id = m.id;
      return;
    }
    chat.append(fromMessage(m));
    if (m.role === "assistant") {
      this.d.view.announce(m.author ? `${m.author.name}: ${plainText(m.content)}` : plainText(m.content));
      chat.emitMessage({ conversationId: id, messageId: m.id, content: m.content, citations: m.citations, ...(m.author ? { author: m.author } : {}) });
    }
  }

  setMode(mode: "assistant" | "human", agentName: string | null, notify: boolean) {
    const changed = mode !== this.mode || (mode === "human" && agentName !== this.agentName);
    // A person joined, or handed the conversation back: no longer waiting either way.
    if (mode === "human" || (this.mode === "human" && mode === "assistant")) this.pending = false;
    this.mode = mode;
    this.agentName = agentName;
    this.d.view.modeChanged();
    if (changed && notify) {
      const t = this.d.env.t;
      const text = mode === "human" ? t.agentJoined.replace("{name}", agentName ?? "") : t.backToAssistant;
      this.chat.append(localMessage("notice", text));
      this.d.view.announce(text);
    }
  }

  /** A loaded conversation: its mode, and whether a person was asked for and has not written yet. */
  resume(id: string, conv: Conversation) {
    this.setMode(conv.mode ?? "assistant", conv.agentName ?? null, false);
    // Asked for a person, and nobody has written yet: still waiting.
    this.pending = !!conv.handoffRequestedAt && conv.mode !== "human" && !this.chat.messages.some((m) => m.author);
    this.d.view.syncHandoff();
    if (conv.handoffRequestedAt || conv.mode === "human") this.follow(id);
  }

  /** A new conversation: the assistant answers, nobody asked for. */
  reset() {
    this.unfollow();
    this.pending = false;
    this.setMode("assistant", null, false);
  }

  /** In human mode messages go to the person; no AI answer is generated. */
  async sendToPerson(content: string): Promise<void> {
    const { chat } = this;
    const { client, view } = this.d;
    const user = localMessage("user", content);
    chat.append(user);
    try {
      const m = await client.sendMessage(chat.conversationId!, content);
      // The echo on the event stream may have arrived first and appended a copy.
      const echo = chat.messages.find((x) => x !== user && x.id === m.id);
      if (echo) chat.remove(echo);
      user.id = m.id;
      if (m.content !== content) {
        user.content = m.content;
        view.changed(user);
      }
    } catch (err) {
      chat.remove(user);
      if (err instanceof ApiError && err.status === 409) {
        // The person handed the conversation back in the meantime.
        this.setMode("assistant", null, true);
        // Another message already went to the assistant: this one goes back to the box, to send next.
        if (chat.answering || chat.sendWaiting) return view.putBack(content);
        return chat.send(content);
      }
      view.banner(errorText(this.d.env.t, err));
      view.putBack(content);
    }
  }

  /** The visitor asks for a person. Rejects when the request fails. */
  async request() {
    const { chat } = this;
    const { client, ctx, view } = this.d;
    await this.d.ready();
    if (!view.inChat()) view.showChat();
    let conversationId = chat.conversationId;
    if (!conversationId) {
      conversationId = (await client.createConversation()).id;
      chat.setConversation(conversationId);
    }
    const r = await client.handoff(conversationId);
    chat.append(localMessage("notice", "", { handoff: { message: r.message, url: r.url } }));
    view.announce(r.message);
    ctx.emit("handoff", { conversationId, trigger: "visitor", message: r.message, url: r.url });
    if (this.mode !== "human") this.pending = true;
    this.follow(conversationId);
  }
}
