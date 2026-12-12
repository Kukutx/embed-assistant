/**
 * A person on the team: asking for one (handoff), following the conversation while they join and
 * answer, and sending them the visitor's messages. No DOM.
 */
import type { Conversation, ConversationEvent, HandoffResult, PublicLanguage, PublicWidgetConfig } from "@m-ai-a/protocol";
import { ApiError, needsSignIn, notTheirs } from "../client.js";
import { errorText } from "../format.js";
import { plainText } from "../markdown.js";
import type { ChatController, ChatDeps } from "./controller.js";
import { fromMessage, handoffOf, handoffParts, localMessage, type ProposalTexts, type ViewMessage } from "./model.js";

/** A notice's text, or its text and what is read out after it. */
type Notice = string | [text: string, more: string];

/** When the visitor last asked for a person, as the server says (1.0.47; older servers: the request's time, or the hand-back's). */
const askedAt = (c: Conversation) => c.handoffAskedAt ?? c.handoffRequestedAt ?? null;

/** An open request kept this long after its last activity (the request, a message, a change) is forgotten; page views do not count. */
export const HANDOFF_NOTE_MAX_MS = 24 * 3600_000;

/** How long after the server's limit on a wait the widget asks the server, when no event said the wait ended (1.0.47). */
export const EXPIRY_CHECK_MS = 6000;

/** The visitor's answers to offers of a person in this browser (1.0.47), by message id: the latest few. */
const ANSWERS_KEPT = 20;

/** The settings' entry of the language in use (texts of a request for a person, availability), else the main language's. */
function language(env: { cfg?: PublicWidgetConfig | null; lang?: string }): PublicLanguage | undefined {
  const langs = env.cfg?.languages;
  return langs?.[env.lang ?? ""] ?? langs?.[env.cfg?.mainLocale ?? ""];
}

/**
 * The card's texts (1.0.47): the run's (`own`), else the settings' in the language in use; null without either (an
 * older server). Outside operator hours `back` says when the team is back (in the language in use).
 */
export function cardTexts(env: { cfg?: PublicWidgetConfig | null; lang?: string }, own?: ProposalTexts): (ProposalTexts & { back?: string }) | null {
  const l = language(env);
  const x = own ?? l?.handoff;
  if (!x) return null;
  const back = env.cfg?.handoff?.availability?.open === false ? l?.availability : undefined;
  return { question: x.question, line: x.line, yes: x.yes, no: x.no, ...(own?.lang ? { lang: own.lang } : {}), ...(back ? { back } : {}) };
}

/** The settings' texts of a request for a person in the language in use (1.0.47): `cancel`, `busy`; absent on older servers. */
export const handoffTexts = (env: { cfg?: PublicWidgetConfig | null; lang?: string }) => language(env)?.handoff;

/**
 * An open request for a person, kept in the browser for the next pages: the loader then starts the chat
 * UI, which follows the conversation for the unread badge. `e`: the last event seen; `u`: unread replies;
 * `t`: the last activity (ms), not updated by this bookkeeping.
 */
export interface HandoffNote {
  c: string;
  e?: string;
  u?: number;
  t?: number;
}

export class Human {
  /** `human` while a person on the team handles the conversation. */
  mode: "assistant" | "human" = "assistant";
  agentName: string | null = null;
  private waiting = false;
  /** How the latest request ended, as last seen (so a repeated update adds no second notice). */
  private lastEnded: Conversation["handoffEnded"] = null;
  /** Since when the visitor waits, as the server says (ms, 1.0.47): the minutes waited, the same in every tab; null when it does not say. */
  waitingSince: number | null = null;
  /** When the server ends the wait (ms, 1.0.47); null: no limit, or an older server. */
  private expiresAt: number | null = null;
  /** When the visitor last asked for a person, as the server says (see askedAt): offers before it are answered. */
  private askedAt: string | null = null;
  /** The server is asked at the limit (`checking`: which limit) when no event said the wait ended. */
  private checkTimer = 0;
  private checking: number | null = null;
  /** Updates of the conversation from its events: a check's answer older than one of them is left out. */
  private seen = 0;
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

  /** A person was asked for and nobody has joined yet (servers before 1.0.47: also after a hand back). */
  get pending(): boolean {
    return this.waiting;
  }

  /** A new request for a person, by the visitor or the assistant; `r`: the server's answer, when this page asked. */
  asked(r?: Pick<HandoffResult, "expiresAt">) {
    if (this.mode === "human") return;
    this.waiting = true;
    this.lastEnded = null;
    // Servers from 1.0.47 say when the wait ends (null: never). It waits from now, by the server's clock (from the
    // previous start when it waited already); the conversation's update that follows says both exactly.
    if (r?.expiresAt !== undefined) {
      this.waitingSince ??= this.d.client.now();
      this.expiresAt = Date.parse(r.expiresAt ?? "") || null;
    }
    // Asked: no offer of a person is open any more.
    this.closeOffers();
    const id = this.chat.conversationId;
    const n = this.note();
    if (id) this.saveNote({ ...(n?.c === id ? n : {}), c: id });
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
      this.seen++;
      // Its notice is kept once per event, also when two tabs follow the conversation.
      this.updated(e.data.conversation, `e${e.id}`);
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
   * The conversation as the server says now: from its events, the answer to a cancel, or a check at the limit of a wait.
   * How a request ended at its limit or by the visitor is told once per request (`end:` and when it was made), also when
   * another tab, a check or a reload sees it too; `key` otherwise.
   */
  private updated(conv: Conversation, key?: string) {
    const ended = conv.handoffEnded;
    const once = (ended === "expired" || ended === "cancelled") && conv.handoffRequestedAt ? `end:${askedAt(conv)}` : key;
    const was = this.waiting;
    this.setMode(conv.mode ?? "assistant", conv.agentName ?? null, true, ended, once);
    this.track(conv);
    // An offer made as the wait ended (the server offers once nothing waits; its event may come first): open now.
    if (was && !this.waiting)
      for (const m of this.chat.messages)
        if (m.proposal && !m.proposal.open && this.offered(m)) {
          m.proposal.open = true;
          this.d.view.changed(m);
        }
  }

  /**
   * The wait as the server says (1.0.47): waiting or not, since when, until when; also a request made in another tab.
   * Older servers do not say: as before.
   */
  private track(conv: Conversation) {
    if (conv.handoffRequestedAt) this.askedAt = askedAt(conv);
    if (conv.handoffWaitingSince === undefined) return;
    const waiting = !!conv.handoffWaitingSince && (conv.mode ?? "assistant") === "assistant";
    if (waiting && !this.waiting) {
      this.lastEnded = null;
      this.closeOffers();
    }
    this.waiting = waiting;
    this.times(conv);
    this.sync();
    this.d.view.syncHandoff();
  }

  /** Since when the visitor waits and until when, as the server says (none: not waiting, or no limit). */
  private times(conv: Conversation) {
    this.waitingSince = Date.parse(conv.handoffWaitingSince ?? "") || null;
    this.expiresAt = Date.parse(conv.handoffExpiresAt ?? "") || null;
  }

  /** The text when nobody joined within the limit (the server's, in the language in use). */
  private busyText(): string {
    return handoffTexts(this.d.env)?.busy || this.d.env.t.backToAssistant;
  }

  /**
   * Who answers now; `ended`: how the request for a person ended, if it did (closed, handed back, at its limit, cancelled).
   * `notify` adds a notice when this changes something for the visitor; `key`: the event it comes from.
   */
  setMode(mode: "assistant" | "human", agentName: string | null, notify: boolean, ended: Conversation["handoffEnded"] = null, key?: string) {
    const joined = mode === "human" && (mode !== this.mode || agentName !== this.agentName);
    // Back to the assistant: a person handed it back, or the request ended while the visitor was waiting.
    const left = mode === "assistant" && this.mode === "human";
    const back = left || (mode === "assistant" && this.waiting && !!ended && ended !== this.lastEnded);
    if (mode === "human") this.lastEnded = null;
    else if (ended) this.lastEnded = ended;
    // A person joined: no offer of one stays open.
    if (mode === "human") this.closeOffers();
    // Handed back ("released"): servers before 1.0.47 keep the request waiting (track() follows newer ones). Else no longer waiting.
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
            : ended === "expired"
              ? this.busyText()
              : ended === "cancelled"
                ? t.handoffCancelled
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
        // At the limit: the office's contacts after the text.
        !joined && ended === "expired" ? { contacts: true } : undefined,
      );
      // Its text is news like a person's reply: a badge on the closed chat's button.
      if (!joined && ended === "expired") this.d.view.unread(this.busyText());
    }
  }

  /**
   * A notice in the conversation (none when empty), read out with `more` after it, if given; after the one still waiting
   * for its text, if any (none once it was left).
   */
  private notice(text: Notice | Promise<Notice>, key?: string, extra?: Partial<ViewMessage>) {
    const id = this.chat.conversationId;
    const say = (notice: Notice) => {
      if (id !== this.chat.conversationId || this.chat.destroyed) return;
      const [text, more] = typeof notice === "string" ? [notice] : notice;
      if (text) this.chat.append(localMessage("notice", text, extra), key);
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
    // From 1.0.47 the server says whether the visitor waits. Before: a request not ended, or handed back (an unknown end
    // counts as ended); servers before 1.0.42 do not say how a request ended: still waiting while nobody has written.
    this.waiting =
      conv.handoffWaitingSince !== undefined
        ? !!conv.handoffWaitingSince && this.mode !== "human"
        : !!conv.handoffRequestedAt &&
          this.mode !== "human" &&
          (ended === undefined ? !this.chat.messages.some((m) => m.author) : ended === null || ended === "released");
    this.askedAt = askedAt(conv);
    this.times(conv);
    for (const m of this.chat.messages) if (m.proposal) Object.assign(m.proposal, { open: this.offered(m), said: this.said(m) });
    this.missedEnd(conv);
    this.sync();
    this.d.view.modeChanged();
    this.d.view.syncHandoff();
    if (conv.handoffRequestedAt || conv.mode === "human") this.follow(id);
  }

  /**
   * A wait that ended at its limit while no page of this browser showed the conversation: its text and the contacts at the
   * end, unless the conversation went on after that end (the visitor moved on), as the server says. Once per request.
   */
  private missedEnd(conv: Conversation) {
    const key = `end:${askedAt(conv)}`;
    if (conv.handoffEnded !== "expired" || !conv.handoffRequestedAt || this.chat.noted(key)) return;
    // Older servers do not say when it ended: as if nothing came after.
    const end = Date.parse(conv.handoffEndedAt ?? "");
    if (this.chat.messages.some((m) => m.role !== "notice" && Date.parse(m.createdAt) > end)) return;
    this.chat.messages.push(localMessage("notice", this.busyText(), { contacts: true }));
    this.chat.noteLast(key);
  }

  // ---------------------------------------------------------------- offers of a person (1.0.47)
  /**
   * Whether an offer is still open: it is the newest message, nobody was asked for after it (or is being waited for),
   * nobody handles the conversation, and the visitor did not answer it in this browser. Both times are the server's; an
   * offer still being written (its time is this device's until it is complete) is newer than any request.
   */
  offered(vm: ViewMessage): boolean {
    const newest = [...this.chat.messages].reverse().find((m) => m.role !== "notice");
    const askedSince = vm.status !== "streaming" && !!this.askedAt && Date.parse(this.askedAt) >= Date.parse(vm.createdAt);
    return newest === vm && !this.waiting && this.mode !== "human" && !askedSince && !this.said(vm);
  }

  /** Whether the person button asks first (1.0.47): the settings say so and give the card's texts. */
  confirming(): boolean {
    return !!this.d.env.cfg?.handoff?.confirm && !!cardTexts(this.d.env);
  }

  /** The person button's card in the conversation (nothing sent), or the card already open, which takes the focus again. */
  offer() {
    const open = this.chat.messages.find((m) => m.proposal?.open);
    if (open) {
      open.proposal!.focus = true;
      this.d.view.changed(open);
      return;
    }
    this.chat.append(localMessage("notice", "", { proposal: { open: true, focus: true } }));
  }

  /**
   * The visitor said No to an offer (or pressed Escape): nothing is sent. A Yes another tab kept for it stays: a person
   * was asked (its event may not be here yet).
   */
  decline(vm: ViewMessage) {
    this.closeOffer(vm, this.said(vm) || "n");
  }

  /** The visitor's answers to offers kept in this browser: `y` or `n`, then the message's id. */
  private answers(): string[] {
    try {
      const v: unknown = JSON.parse(this.d.client.get("offers") ?? "[]");
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  /** How the visitor answered an offer in this browser: Yes (`y`), No (`n`), or not. */
  private said(vm: ViewMessage): "y" | "n" | undefined {
    return this.answers().find((x) => x.slice(1) === vm.id)?.[0] as "y" | "n" | undefined;
  }

  /**
   * An offer answered (`said`: No, or Yes once a person was asked) or gone by. The visitor's answer stays as a line, kept
   * in this browser so a reload shows it and offers it no more: in the person button's card's place, or in the
   * assistant's card (a card gone by shows its question). The person button's card gone by goes.
   */
  closeOffer(vm: ViewMessage, said?: "y" | "n") {
    const p = vm.proposal;
    if (!p) return;
    if (said && vm.id) this.d.client.set("offers", JSON.stringify([...this.answers().filter((x) => x.slice(1) !== vm.id), said + vm.id].slice(-ANSWERS_KEPT)));
    if (vm.role === "notice") {
      this.chat.remove(vm);
      if (said) this.chat.append(localMessage("notice", this.d.env.t[said === "y" ? "offerYes" : "offerNo"]));
      return;
    }
    Object.assign(p, { open: false, busy: false, focus: false, said: said ?? this.said(vm) });
    this.d.view.changed(vm);
  }

  /** Every open offer closes: a person was asked for or joined, or the visitor moved on. */
  closeOffers() {
    for (const m of [...this.chat.messages]) if (m.proposal?.open) this.closeOffer(m);
  }

  /**
   * Another tab kept an answer: an offer answered there shows that answer here too, open, gone by meanwhile (that tab's
   * wait may come first) or answered No (that tab's Yes, sent before, was taken). A Yes taken stays, and is kept again
   * over a No: a person was asked. An offer whose answer is not kept (none, or pushed out by newer ones) keeps what it shows.
   */
  answersKept() {
    for (const m of this.chat.messages) if (m.proposal && this.said(m) && this.said(m) !== m.proposal.said) this.closeOffer(m, m.proposal.said === "y" ? "y" : undefined);
  }

  /** A new conversation: the assistant answers, nobody asked for. */
  reset() {
    this.unfollow();
    this.waiting = false;
    this.lastEnded = null;
    this.waitingSince = this.expiresAt = this.askedAt = null;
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

  /** Keeps the request for the next pages while it is open, and plans a check at the wait's limit. */
  private sync() {
    const id = this.chat.conversationId;
    const n = this.note();
    if (id && (this.waiting || this.mode === "human")) {
      if (n?.c !== id) this.saveNote({ c: id });
    } else if (n) this.clearNote();
    const limit = this.waiting && this.mode !== "human" ? this.expiresAt : null;
    // The server ends the wait at its limit and says so; should nothing say it, the server is asked a little after (by
    // the server's clock).
    if (!limit) {
      clearTimeout(this.checkTimer);
      this.checking = null;
    } else if (limit !== this.checking) {
      clearTimeout(this.checkTimer);
      this.checking = limit;
      this.checkTimer = setTimeout(() => this.check(limit, 0), Math.max(0, limit + EXPIRY_CHECK_MS - this.d.client.now()));
    }
  }

  /** The wait's state from the server, past its limit `limit` (a few tries, while it still says the visitor waits). */
  private check(limit: number, tries: number) {
    const id = this.chat.conversationId;
    if (!id || !this.waiting || this.mode === "human" || this.expiresAt !== limit || this.chat.destroyed) return;
    const seen = this.seen;
    this.d.client.getConversation(id).then(
      (conv) => {
        if (id !== this.chat.conversationId || this.chat.destroyed) return;
        // An update came meanwhile (a person joined, the end itself): it is newer than this answer.
        if (seen === this.seen) this.updated(conv);
        if (this.waiting && this.expiresAt === limit && tries < 3) this.checkTimer = setTimeout(() => this.check(limit, tries + 1), 2 * EXPIRY_CHECK_MS);
      },
      () => {
        if (tries < 3) this.checkTimer = setTimeout(() => this.check(limit, tries + 1), 2 * EXPIRY_CHECK_MS);
      },
    );
  }

  /** The visitor cancels their waiting request (1.0.47); its end shows as the server tells it. Rejects when refused. */
  async cancel() {
    const id = this.chat.conversationId;
    if (!id || !this.waiting) return;
    const conv = await this.chat.withAck(id, () => this.d.client.cancelHandoff(id));
    if (id === this.chat.conversationId && !this.chat.destroyed) this.updated(conv);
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

  /**
   * The visitor asks for a person, once the privacy notice is acknowledged; `offer`: the card they answered Yes (1.0.47;
   * the assistant's is sent by its id). True when asked; rejects when the request fails.
   */
  async request(offer?: ViewMessage): Promise<boolean> {
    const { chat } = this;
    const { client, ctx, view } = this.d;
    await this.d.ready();
    if (!view.inChat()) view.showChat();
    if (view.ackNeeded()) {
      view.askAck();
      return false;
    }
    const conversationId = await chat.ensureConversation();
    // A new chat started meanwhile (also while the acknowledgement is sent): nobody is asked, nothing is shown in it.
    const left = () => chat.conversationId !== conversationId;
    if (left()) return false;
    const r = await chat.withAck(conversationId, async () => (left() ? null : client.handoff(conversationId, offer?.role === "notice" ? undefined : (offer?.id ?? undefined))));
    if (!r) return false;
    // A person was asked for: the page hears it, also when the visitor opened another chat meanwhile (then nothing shows there).
    ctx.emit("handoff", { conversationId, trigger: "visitor", message: r.message, url: r.url });
    if (left()) return true;
    // Asked: the card answered Yes becomes its line, also when something closed it while the request was sent (only now,
    // a request that failed asked nobody); other offers go by. Before the request's notice.
    if (offer) this.closeOffer(offer, "y");
    this.closeOffers();
    const handoff = handoffOf(r);
    chat.append(localMessage("notice", "", { handoff }));
    // As the box shows it, each part in its language, then that the visitor waits (the strip's first line).
    view.announce(this.mode === "human" ? handoffParts(handoff) : [...handoffParts(handoff), { text: `${this.d.env.t.handoffWaiting}.` }]);
    this.asked(r);
    this.follow(conversationId);
    return true;
  }
}
