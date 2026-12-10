/**
 * A person on the team: asking for one (handoff), following the conversation while they join and
 * answer, and sending them the visitor's messages. No DOM.
 */
import type { Conversation, ConversationEvent } from "@m-ai-a/protocol";
import { ApiError, needsSignIn, notTheirs } from "../client.js";
import { errorText } from "../format.js";
import { plainText } from "../markdown.js";
import type { ChatController, ChatDeps } from "./controller.js";
import { fromMessage, handoffOf, handoffParts, localMessage } from "./model.js";

/** A notice's text, or its text and what is read out after it. */
type Notice = string | [text: string, more: string];

/** After this long without a person, a line says the visitor can keep asking the assistant meanwhile. */
const HANDOFF_WAIT_MS = 120_000;

/** An open request kept this long after its last activity (the request, a message, a change) is forgotten; page views do not count. */
export const HANDOFF_NOTE_MAX_MS = 24 * 3600_000;

/**
 * An open request for a person, kept in the browser for the next pages: the loader then starts the chat
 * UI, which follows the conversation for the unread badge. `e`: the last event seen; `u`: unread replies;
 * `w`: the long-wait line was shown; `t`: the last activity (ms), not updated by this bookkeeping.
 */
export interface HandoffNote {
  c: string;
  e?: string;
  u?: number;
  w?: 1;
  t?: number;
}

export class Human {
  /** `human` while a person on the team handles the conversation. */
  mode: "assistant" | "human" = "assistant";
  agentName: string | null = null;
  private waiting = false;
  /** How the latest request ended, as last seen (so a repeated update adds no second notice). */
  private lastEnded: Conversation["handoffEnded"] = null;
  /** When the wait started (ms). */
  private since = 0;
  private waitTimer = 0;
  /** The long-wait line was shown for this request. */
  private longShown = false;
  private following: { id: string; abort: AbortController } | null = null;
  /** Where the conversation's events were last read: following it again picks up from there. */
  private at: { c: string; e: string } | null = null;
  /** The visitor looks at the chat (open, page shown). */
  looking = false;
  /** A notice still waiting for its text (a hand-back's, see setMode): the notices after it wait, so all keep their order. */
  private waitingNotice: Promise<void> | null = null;

  constructor(
    private readonly chat: ChatController,
    private readonly d: ChatDeps,
  ) {}

  /** A person was asked for and nobody has joined yet (also after a hand back: the request stays in the queue). */
  get pending(): boolean {
    return this.waiting;
  }

  /** A new request for a person, by the visitor or the assistant. */
  asked() {
    if (this.mode === "human") return;
    this.waiting = true;
    this.lastEnded = null;
    this.since = Date.now();
    this.longShown = false;
    const id = this.chat.conversationId;
    const n = this.note();
    if (id) this.saveNote({ ...(n?.c === id ? n : {}), c: id, w: undefined });
    this.sync();
  }

  /** Listen for a person joining and their replies (after a handoff, or while the visitor looks at the chat). */
  follow(id: string) {
    // Never after the widget is removed (a load or a request still under way then): nothing could stop it.
    if (this.following?.id === id || this.chat.destroyed) return;
    this.following?.abort.abort();
    const abort = new AbortController();
    this.following = { id, abort };
    const from = this.at?.c === id ? this.at.e : null;
    this.d.client
      .followConversation(id, (e) => this.onEvent(id, e), abort.signal, from, (e) => {
        this.at = { c: id, e };
        if (this.note()?.c === id) this.keep({ e });
      })
      .catch((err: unknown) => {
        if (this.following?.abort !== abort) return;
        this.following = null;
        // The server says it is gone or not this visitor's: nothing to follow on the next pages either.
        if (notTheirs(err) && this.note()?.c === id) this.clearNote();
        // The assistant is now for signed-in users only: the sign-in screen instead of retrying.
        if (needsSignIn(err)) this.d.view.signIn();
      });
  }

  unfollow() {
    this.following?.abort.abort();
    this.following = null;
  }

  /**
   * While the visitor looks at the chat, its conversation is followed, so a person taking it over shows at once,
   * also when nobody asked for one. Otherwise it is followed only while a person is asked for or answering;
   * looking again picks up what came meanwhile.
   */
  look(on: boolean) {
    this.looking = on;
    const id = this.chat.conversationId;
    if (on && id && this.chat.messages.length) this.follow(id);
    else if (!on && !this.waiting && this.mode !== "human") this.unfollow();
  }

  private onEvent(id: string, e: ConversationEvent) {
    const { chat } = this;
    if (id !== chat.conversationId) return;
    // A message or a change: the open request is active (kept for another day).
    if (this.note()?.c === id) this.keep({}, true);
    if (e.type === "conversation.updated") {
      const conv = e.data.conversation;
      // Its notice is kept once per event, also when two tabs follow the conversation.
      this.setMode(conv.mode ?? "assistant", conv.agentName ?? null, true, conv.handoffEnded, `e${e.id}`);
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
      if (m.author) this.d.view.unread();
    }
  }

  /**
   * Who answers now; `ended`: how the request for a person ended, if it did (closed, or handed back).
   * `notify` adds a notice when this changes something for the visitor; `key`: the event it comes from.
   */
  setMode(mode: "assistant" | "human", agentName: string | null, notify: boolean, ended: Conversation["handoffEnded"] = null, key?: string) {
    const joined = mode === "human" && (mode !== this.mode || agentName !== this.agentName);
    // Back to the assistant: a person handed it back, or the request ended while the visitor was waiting.
    const left = mode === "assistant" && this.mode === "human";
    const back = left || (mode === "assistant" && this.waiting && !!ended && ended !== this.lastEnded);
    if (mode === "human") this.lastEnded = null;
    else if (ended) this.lastEnded = ended;
    // Handed back ("released"): the request stays in the queue, a person can still reply. Else no longer waiting.
    if (mode === "human" || back) this.waiting = back && ended === "released";
    this.mode = mode;
    this.agentName = agentName;
    this.sync();
    this.d.view.modeChanged();
    if ((joined || back) && notify) {
      const t = this.d.env.t;
      const text = joined
        ? t.agentJoined.replace("{name}", agentName ?? "")
        : ended === "resolved"
          ? t.handoffClosed
          : ended === "released"
            ? t.handoffReleased
            : t.backToAssistant;
      this.notice(
        joined
          ? text
          : !key
            ? // A message that found the person gone (no event): as the view shows now (paused, by the settings last read).
              this.d.view.pausedOnScreen() ? t.handoffLeft : text
            : // Back to the assistant (closed, handed back): unless the widget was paused meanwhile, which its settings, read
              // when the chat opened, may not say yet. Then the paused view takes the input's place and says what can be done
              // (the request stays in the queue, or try again later); the notice says only what happened, read out with it
              // (nothing for a request nobody took, handed back: the paused text says it all).
              this.d.view.readPaused().then((said): Notice => (said === null ? text : [ended === "resolved" ? t.handoffClosedPaused : left ? t.handoffLeft : "", said])),
        key,
      );
    }
  }

  /**
   * A notice in the conversation (none when empty), read out with `more` after it, if given; after the one still waiting
   * for its text, if any (none once it was left).
   */
  private notice(text: Notice | Promise<Notice>, key?: string) {
    const id = this.chat.conversationId;
    const say = (notice: Notice) => {
      if (id !== this.chat.conversationId || this.chat.destroyed) return;
      const [text, more] = typeof notice === "string" ? [notice] : notice;
      if (text) this.chat.append(localMessage("notice", text), key);
      const all = [text, more].filter(Boolean).join(" ");
      if (all) this.d.view.announce(all);
    };
    if (typeof text === "string" && !this.waitingNotice) return say(text);
    const next: Promise<void> = (this.waitingNotice ?? Promise.resolve())
      .then(() => text)
      .then(say)
      .finally(() => {
        if (this.waitingNotice === next) this.waitingNotice = null;
      });
    this.waitingNotice = next;
  }

  /** A loaded conversation: its mode, and whether a person was asked for and has not joined yet. */
  resume(id: string, conv: Conversation) {
    const ended = conv.handoffEnded;
    this.mode = conv.mode ?? "assistant";
    this.agentName = conv.agentName ?? null;
    this.lastEnded = ended ?? null;
    // Servers before 1.0.42 do not say how a request ended: still waiting while nobody has written.
    this.waiting =
      !!conv.handoffRequestedAt &&
      this.mode !== "human" &&
      (ended === undefined ? !this.chat.messages.some((m) => m.author) : ended !== "resolved");
    this.since = Date.parse(conv.handoffRequestedAt ?? "") || Date.now();
    const n = this.note();
    this.longShown = n?.c === id && !!n.w;
    this.sync();
    this.d.view.modeChanged();
    this.d.view.syncHandoff();
    if (conv.handoffRequestedAt || conv.mode === "human") this.follow(id);
  }

  /** A new conversation: the assistant answers, nobody asked for. */
  reset() {
    this.unfollow();
    this.waiting = false;
    this.lastEnded = null;
    this.setMode("assistant", null, false);
  }

  // ---------------------------------------------------------------- the open request, kept in the browser
  /** The open request kept in the browser (any conversation of this widget); one idle too long is forgotten. */
  note(): HandoffNote | null {
    let n: HandoffNote | null = null;
    try {
      n = JSON.parse(this.d.client.get("handoff") ?? "null") as HandoffNote | null;
    } catch {
      /* unreadable: forgotten below */
    }
    if (n && typeof n.c === "string" && Date.now() - (n.t ?? 0) < HANDOFF_NOTE_MAX_MS) return n;
    if (this.d.client.get("handoff") !== null) this.clearNote();
    return null;
  }

  /** Updates the kept request, if any; `active`: a message or a change (not bookkeeping), so it is kept longer. */
  keep(patch: Partial<HandoffNote>, active = false) {
    const n = this.note();
    if (n) this.saveNote({ ...n, ...patch }, active);
  }

  clearNote() {
    this.saveNote(null);
  }

  private saveNote(n: HandoffNote | null, active = true) {
    this.d.client.set("handoff", n ? JSON.stringify({ ...n, t: active || !n.t ? Date.now() : n.t }) : null);
  }

  /** Keeps the request for the next pages while it is open, and plans the long-wait line. */
  private sync() {
    const id = this.chat.conversationId;
    const n = this.note();
    if (id && (this.waiting || this.mode === "human")) {
      if (n?.c !== id) this.saveNote({ c: id });
    } else if (n) this.clearNote();
    clearTimeout(this.waitTimer);
    if (this.waiting && this.mode !== "human" && this.lastEnded !== "released" && !this.longShown) {
      this.waitTimer = setTimeout(() => this.waitedLong(), Math.max(0, this.since + HANDOFF_WAIT_MS - Date.now()));
    }
  }

  /** Nobody joined for a while: the visitor can keep asking the assistant; a reply will appear here (not while paused). */
  private waitedLong() {
    if (!this.waiting || this.mode === "human" || !this.chat.conversationId || this.longShown || this.d.view.pausedOnScreen()) return;
    this.longShown = true;
    // Shown already for this request, e.g. in another tab.
    if (this.note()?.w) return;
    this.keep({ w: 1 });
    this.chat.append(localMessage("notice", this.d.env.t.handoffWaitLong));
  }

  /** In human mode messages go to the person; no AI answer is generated. */
  async sendToPerson(content: string): Promise<void> {
    const { chat } = this;
    const { client, view } = this.d;
    const user = localMessage("user", content);
    const conv = chat.conversationId!;
    // A new chat or another conversation opened meanwhile (also while the acknowledgement is sent): the message, sent
    // to the person in this one, still goes there, but nothing of its outcome shows in the chat open now.
    const left = () => chat.conversationId !== conv;
    chat.append(user);
    try {
      const m = await chat.withAck(conv, () => client.sendMessage(conv, content));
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
      if (left()) return;
      if (err instanceof ApiError && err.status === 409) {
        // The person handed the conversation back in the meantime: to the assistant, unless another message went there
        // already, or the widget is paused (the paused view shows): then it stays, marked as not sent, its text in the box.
        this.setMode("assistant", null, true);
        if (view.pausedOnScreen()) {
          user.unsent = true;
          chat.append(user);
        } else if (!chat.answering && !chat.sendWaiting) return chat.send(content);
      } else if (needsSignIn(err)) view.signIn();
      // Not acknowledged (a newer notice, or asked again after some days): the notice shows.
      else if (!chat.ackRefused(err)) view.banner(errorText(this.d.env.t, err));
      // Not sent: back in the box, to send again (or next, after the other message).
      view.putBack(content);
    }
  }

  /** The visitor asks for a person, once the privacy notice is acknowledged. Rejects when the request fails. */
  async request() {
    const { chat } = this;
    const { client, ctx, view } = this.d;
    await this.d.ready();
    if (!view.inChat()) view.showChat();
    if (view.ackNeeded()) return view.askAck();
    const conversationId = await chat.ensureConversation();
    // A new chat started meanwhile (also while the acknowledgement is sent): nobody is asked, nothing is shown in it.
    const left = () => chat.conversationId !== conversationId;
    if (left()) return;
    const r = await chat.withAck(conversationId, async () => (left() ? null : client.handoff(conversationId)));
    if (!r) return;
    // A person was asked for: the page hears it, also when the visitor opened another chat meanwhile (then nothing shows there).
    ctx.emit("handoff", { conversationId, trigger: "visitor", message: r.message, url: r.url });
    if (left()) return;
    const handoff = handoffOf(r);
    chat.append(localMessage("notice", "", { handoff }));
    // As the box shows it: each part in its language.
    view.announce(handoffParts(handoff));
    this.asked();
    this.follow(conversationId);
  }
}
