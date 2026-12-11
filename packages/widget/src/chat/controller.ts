/**
 * The conversation and its answers: loading it, asking a question and streaming the answer, stopping it,
 * approvals and the page's own tools. No DOM: what the visitor sees goes through ChatView.
 */
import type { ClientToolDef, Conversation, PageContext, PublicWidgetConfig, RunEvent } from "@m-ai-a/protocol";
import { ApiError, needsSignIn, pause, privacyAckVersion, type Client } from "../client.js";
import { errorText, maskedData, uploadCode, uploadErrorText } from "../format.js";
import type { Strings } from "../i18n/types.js";
import { plainText } from "../markdown.js";
import { QUESTION_MAX_CHARS, type MountContext, type PageContextInput } from "../shared.js";
import { cardTexts, Human } from "./human.js";
import { fromMessage, handoffOf, localMessage, quotesOnly, writtenBy, type Handoff, type Part, type PendingFile, type ViewMessage } from "./model.js";

/** What the conversation asks of the UI. */
export interface ChatView {
  /** A message was added at the end of the list. */
  added(vm: ViewMessage): void;
  /** A message was taken out of the list. */
  removed(vm: ViewMessage): void;
  /** A message changed: draw it again. */
  changed(vm: ViewMessage): void;
  /** Show the conversation. */
  showChat(): void;
  /** The conversation is the view on screen. */
  inChat(): boolean;
  /** The conversation is gone: the list of conversations, if on screen, is loaded again. */
  refreshHistory(): void;
  /** An answer started or ended (the send button turns into stop, and back). */
  busy(): void;
  /** Keep the new answer in view while it streams. */
  follow(): void;
  /** A question that went nowhere: back in the input box, if it is empty. */
  restore(text: string): void;
  /** A message the person on the team did not get: back in the input box. */
  putBack(text: string): void;
  /** Read out by screen readers; parts each in their language. */
  announce(text: string | Part[]): void;
  /** An error above the composer. */
  banner(text: string): void;
  /** The handoff button and the header subtitle. */
  syncHandoff(): void;
  /** Assistant or person answering: placeholder, handoff button, attachments. */
  modeChanged(): void;
  /** The conversation was left; `focus` puts the visitor in the input box. */
  cleared(focus: boolean): void;
  /** The assistant is for signed-in users only and the page identifies nobody: the sign-in screen. */
  signIn(): void;
  /**
   * The widget is paused (the server refused the question): the paused view, or a banner while a person handles the
   * conversation; `keep`: an answer the pause stopped stays on screen, the pause's notice under it.
   */
  paused(keep?: boolean): void;
  /**
   * The settings read again from the server now (else as last known), the view following them: null when the widget is
   * not paused, else what the paused view says ("" when it is not on screen, or its text has the focus).
   */
  readPaused(): Promise<string | null>;
  /** The paused view is on screen: nothing can be asked. */
  pausedOnScreen(): boolean;
  /** The server took a question: a pause the widget assumed from a refusal or a stopped answer is over. */
  taken(): void;
  /** The privacy notice must be acknowledged before the visitor writes anything (the block above the input box, drawn now). */
  ackNeeded(): boolean;
  /** The visitor acknowledged this version of the notice in this browser, recently enough (`days`: that version's, from the server). */
  ackGiven(version: string, days: number | null | undefined): boolean;
  /** The version of the notice the visitor acknowledged, while the widget asks for one; else null. */
  ackVersion(): string | null;
  /** Asks for the acknowledgement; `details`: the notice the server sent with its refusal. */
  askAck(details?: unknown): void;
  /** A person on the team wrote, or nobody joined in time (`text`, read out): an unread badge while the panel is closed. */
  unread(text?: string): void;
  /**
   * Files the server did not take: back in the tray with the reason, and the question back in the box.
   * `off`: files cannot be attached in this chat at all.
   */
  filesBack(files: PendingFile[], text: string, off: boolean): void;
  /** The pictures of a question removed unsent, freed unless `files` (sent now) or the tray still use them. */
  free(m: ViewMessage, files: PendingFile[]): void;
}

export interface ChatDeps {
  client: Client;
  /** The host page: events, embed options, registered tools. */
  ctx: Pick<MountContext, "emit" | "options" | "tools">;
  /**
   * The texts in force (read at use time: they change when the config arrives), and how answers are written now; the
   * settings and the language in use, once known.
   */
  env: { t: Strings; answers?: "quotes" | "model"; cfg?: PublicWidgetConfig | null; lang?: string };
  /** Resolves once the widget's settings are loaded. */
  ready(): Promise<void>;
  view: ChatView;
  /** The visitor's language, sent with each question unless the page sets one (default: the browser's). */
  locale?(): string | undefined;
  /** The language the visitor chose in the menu, sent with each question over the page's. */
  chosen?(): string | undefined;
}

/** Longest wait for the answer before a question (one at a time per conversation; a run lasts at most 6 minutes). */
const PREVIOUS_RUN_WAIT_MS = 7 * 60_000;
/** How often an answer this page cannot follow is checked. */
const POLL_MS = 3000;
/** Notices kept per conversation, and conversations kept. */
const NOTES_PER_CONVERSATION = 20;
const NOTES_CONVERSATIONS = 5;
/** How long the browser keeps what it handled of a run (a run lasts at most a few minutes). */
const MARK_MS = 3600_000;
/** Told to the model when the page that asked for a page tool was closed or reloaded before answering (never run twice). */
const PAGE_TOOL_INTERRUPTED = "The page that asked for this tool was closed or reloaded: whether the tool ran is unknown.";

/** Waits for `p`, at most `ms`, or until `signal` aborts. */
function settled(p: Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  let timer = 0;
  let stop = () => {};
  const limit = new Promise<void>((r) => {
    timer = setTimeout(r, Math.max(0, ms));
    stop = r;
    signal.addEventListener("abort", stop, { once: true });
  });
  return Promise.race([p, limit]).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  });
}

/** The answer being generated. */
interface Running {
  runId: string | null;
  abort: AbortController;
  vm: ViewMessage;
  cancelTimer?: number;
  /** Resolves when its stream has ended (a few seconds after the answer, with the follow-up questions). */
  ended: Promise<void>;
  /** False once its stream has ended. */
  open: boolean;
  /** The previous run, still open, that this question may wait for. */
  waitingFor: Running | null;
  /** Written where this page cannot follow it (only checked now and then): nothing to stop here. */
  passive?: boolean;
  /** This page holds the run's lock (it answers the page tools). */
  held?: boolean;
  /** Its page tool calls that wait for the lock. */
  calls?: (() => void)[];
}

/** A notice the server does not store (a request for a person, someone joining), kept in the browser. */
interface Note {
  /** The message it follows (null: the start). */
  a: string | null;
  t?: string;
  h?: Handoff;
  /** The handoff belongs to message `a` itself (an assistant's handoff). */
  m?: 1;
  /** The event it comes from: kept once, also when two tabs see it. */
  k?: string;
  /** The office's contacts follow its text (a wait that ended at its limit, 1.0.47). */
  x?: 1;
}

/** A refused upload: the files go back to the tray. */
class UploadFailed extends Error {
  constructor(readonly reason: unknown) {
    super("upload failed");
  }
}

export class ChatController {
  conversationId: string | null;
  messages: ViewMessage[] = [];
  running: Running | null = null;
  /** A question is waiting for a conversation load: a second one is not taken meanwhile. */
  sendWaiting = false;
  /** Context from the host page (setContext), sent with each question. */
  context: PageContextInput;
  /** A person on the team: handoff, human mode. */
  readonly human: Human;
  /** Counts conversation loads, so a slower, older one cannot overwrite a newer one. */
  private loadSeq = 0;
  /** The conversation load under way, which a question waits for so it lands after that history. */
  private pendingLoad: Promise<void> | null = null;
  /** Counts resets (a new chat, another identity), so a waiting question knows it was left behind. */
  private resets = 0;
  /** A new conversation being created, shared by everyone who needs one meanwhile. */
  private creating: { resets: number; id: Promise<string> } | null = null;
  /** Object URLs of stored attachments shown in the current conversation, by attachment id. */
  private readonly imageUrls = new Map<string, Promise<string | null>>();
  /** The page tools this page is running (each ends within its time limit, with a result sent). */
  private pageTools: Promise<unknown> = Promise.resolve();
  /** Resolves when the page is put away (back/forward cache): its run locks are released, and its waits for them end. */
  private gone!: Promise<void>;
  private away!: () => void;
  /** An answer was followed when the page was put away. */
  private following = false;
  /** The page tool calls this page is running. */
  private readonly mine = new Set<string>();
  /** Aborted when the widget is removed: its page listeners go. */
  private readonly off = new AbortController();

  constructor(
    private readonly d: ChatDeps,
    context: PageContextInput,
  ) {
    this.context = { ...context };
    this.conversationId = d.client.get("conversation");
    this.human = new Human(this, d);
    this.back();
    d.client.sweep("mark:", MARK_MS);
    // Put away in the back/forward cache (or closed: it may still get events for a moment): the other tabs may take
    // over its page tools, so it stops following an answer under way and waits for no lock (see claim). Shown again,
    // it follows that answer as after a reload. A question still being sent, or waiting for the answer before it, goes on.
    const on = { signal: this.off.signal };
    globalThis.addEventListener?.(
      "pagehide",
      () => {
        this.following = !!this.running?.runId;
        if (this.following) this.disconnect();
        this.away();
      },
      on,
    );
    globalThis.addEventListener?.(
      "pageshow",
      (e) => {
        if (!(e as PageTransitionEvent).persisted) return;
        this.back();
        const id = this.following && this.conversationId;
        this.following = false;
        if (id) void this.load(id);
      },
      on,
    );
  }

  /** The widget was removed. */
  get destroyed(): boolean {
    return this.off.signal.aborted;
  }

  /** The widget is removed: nothing more is followed or listened to. */
  destroy() {
    this.off.abort();
    this.disconnect();
  }

  private back() {
    this.gone = new Promise((r) => (this.away = r));
  }

  /** How long this page holds a run's lock: while it follows the run and a tool it started runs, unless put away. */
  private hold(run: Running) {
    return Promise.race([run.ended.then(() => this.pageTools), this.gone]);
  }

  /**
   * The visitor is waiting for an answer (and can stop it). Once its text is complete the run stays
   * open a few seconds for the follow-up questions; the visitor can already ask the next one.
   */
  get answering(): boolean {
    const r = this.running;
    return !!r && !r.passive && r.vm.status === "streaming";
  }

  /** The widget's storage setting applies once the config is loaded: the stored conversation is read again. */
  reread() {
    if (!this.running && !this.messages.length) this.conversationId = this.d.client.get("conversation");
  }

  /** Another visitor: the stored conversation is not theirs (a load of it under way is dropped). */
  forget() {
    this.loadSeq++;
    this.setConversation(null); // also releases its attachments' object URLs
  }

  /**
   * Load a conversation; `show` false keeps the current view (Home shows it as "continue"),
   * a function decides once the conversation has loaded (the visitor may have moved meanwhile).
   */
  load(id: string, show: boolean | (() => boolean) = true): Promise<void> {
    if (this.answering) return Promise.resolve();
    const p = this.fetch(id, show);
    this.pendingLoad = p;
    void p.finally(() => {
      if (this.pendingLoad === p) this.pendingLoad = null;
    });
    return p;
  }

  private async fetch(id: string, show: boolean | (() => boolean)) {
    const { client, view } = this.d;
    const seq = ++this.loadSeq;
    try {
      // The session first: it may find the conversation kept is someone else's (then it is forgotten).
      await client.canStart();
      if (seq !== this.loadSeq) return;
      const [page, conv] = await Promise.all([client.listMessages(id), client.getConversation(id)]);
      if (seq !== this.loadSeq || this.answering) return; // superseded by a newer load or a new question
      // An answer only checked now and then belongs to the list being replaced.
      if (this.running?.passive) this.disconnect();
      this.setConversation(id);
      this.messages = this.withNotes(id, page.items.map(fromMessage));
      this.human.resume(id, conv);
      // The latest answer still being written (e.g. the page was reloaded meanwhile): followed again.
      const last = this.messages.filter((m) => m.role !== "notice").at(-1);
      const active = conv.activeRunId ?? null;
      if (last?.role === "assistant" && last.status === "streaming") {
        last.runId ??= active;
        this.resume(last);
      } else if (last?.role === "user" && active) {
        // The question's answer has not started yet (still queued): followed from its first event.
        const vm = localMessage("assistant", "", { status: "streaming", phase: "searching", runId: active });
        this.messages.push(vm);
        this.resume(vm);
      }
      if (typeof show === "function" ? show() : show) view.showChat();
    } catch (err) {
      if (seq !== this.loadSeq) return;
      if (err instanceof ApiError && err.status === 404) {
        this.reset(false);
        view.refreshHistory();
      } else if (needsSignIn(err)) view.signIn();
      else view.banner(errorText(this.d.env.t, err));
    }
  }

  setConversation(id: string | null) {
    if (id !== this.conversationId) {
      for (const u of this.imageUrls.values()) void u.then((x) => x && URL.revokeObjectURL(x));
      this.imageUrls.clear();
    }
    this.conversationId = id;
    this.d.client.set("conversation", id);
    // Loaded or created here: followed while the visitor looks at it.
    if (id && this.human.looking) this.human.follow(id);
  }

  /**
   * The current conversation's id, created when there is none yet. A question and a handoff asked
   * at the same time get the same one; a failed creation is not kept, so the next try starts again.
   */
  async ensureConversation(): Promise<string> {
    // The session first: it may find the conversation kept is someone else's (then it is forgotten).
    await this.d.client.canStart();
    if (this.conversationId) {
      // Also one whose load failed: followed while the visitor looks at it.
      if (this.human.looking) this.human.follow(this.conversationId);
      return this.conversationId;
    }
    const resets = this.resets;
    if (this.creating?.resets !== resets) {
      const id = this.created().then((c) => {
        // Not attached to a new chat started meanwhile.
        if (this.resets === resets) this.setConversation(c.id);
        return c.id;
      });
      const done = () => {
        if (this.creating?.id === id) this.creating = null;
      };
      id.then(done, done);
      this.creating = { resets, id };
    }
    return this.creating.id;
  }

  /** A stored attachment of this conversation as an object URL (fetched with the session token; a failure is tried again next time). */
  attachmentUrl(id: string): Promise<string | null> | null {
    if (!this.conversationId) return null;
    let p = this.imageUrls.get(id);
    if (!p) {
      p = this.d.client
        .attachmentBlob(this.conversationId, id)
        .then((b) => URL.createObjectURL(b))
        .catch(() => {
          this.imageUrls.delete(id);
          return null;
        });
      this.imageUrls.set(id, p);
    }
    return p;
  }

  /** Leaves the conversation for a new, empty one. */
  reset(focus = true) {
    this.loadSeq++; // a load still under way belongs to the conversation being left
    this.resets++;
    this.disconnect();
    const had = this.conversationId !== null || this.messages.length > 0;
    this.human.reset();
    this.setConversation(null);
    this.messages = [];
    this.d.view.cleared(focus);
    if (had) this.d.ctx.emit("reset");
  }

  /** Stops listening to the runs under way (the conversation is left, or the widget removed). */
  disconnect() {
    this.running?.waitingFor?.abort.abort();
    this.running?.abort.abort();
    this.running = null;
  }

  /**
   * A message at the end (the one before it loses its follow-up questions; an offer of a person open before a question or
   * an answer closes). Notices are kept in the browser (`key`: see Note.k), but for the person button's own card.
   */
  append(vm: ViewMessage, key?: string) {
    const prev = this.messages.at(-1);
    if (vm.role === "notice" && !vm.proposal) this.keepNote({ a: this.anchor(), t: vm.content || undefined, h: vm.handoff ?? undefined, k: key, x: vm.contacts ? 1 : undefined });
    if (vm.role !== "notice") this.human.closeOffers();
    this.messages.push(vm);
    if (prev?.suggestions.length) this.d.view.changed(prev);
    this.d.view.added(vm);
  }

  remove(vm: ViewMessage) {
    this.messages = this.messages.filter((m) => m !== vm);
    this.d.view.removed(vm);
  }

  /** Asks again after a failed answer: the failed one goes away once the question goes; its question's files go again too. */
  retry(vm: ViewMessage) {
    // One question at a time.
    if (!this.answering && !this.sendWaiting) void this.send(vm.retryText!, vm, vm.retryFiles ?? []);
  }

  /** Conversations told of the visitor's acknowledgement of the privacy notice by this page, with its version. */
  private readonly acked = new Map<string, string>();

  /** A new conversation, with the visitor's acknowledgement of the privacy notice when they gave one (then it holds it already). */
  private async created(): Promise<Conversation> {
    const ack = this.d.view.ackVersion();
    const c = await this.d.client.createConversation(ack);
    if (ack && c.privacyAcknowledgedAt) this.acked.set(c.id, ack);
    return c;
  }

  /**
   * Sends what the visitor wrote (a question, a request for a person, a message to them) to a conversation that holds
   * their acknowledgement of the privacy notice: the one given in this browser goes first, once per conversation from
   * this page, and again when the server asks for one this browser gave (a config read before a change).
   */
  async withAck<T>(conv: string, send: () => Promise<T>): Promise<T> {
    const { client, view } = this.d;
    const tell = async (v: string | null) => {
      if (!v || this.acked.get(conv) === v) return;
      await client.privacyAck(conv, v);
      this.acked.set(conv, v);
    };
    try {
      // Refused too when the notice changed meanwhile: then the newer one may be given already (another tab).
      await tell(view.ackVersion());
      return await send();
    } catch (err) {
      const v = privacyAckVersion(err);
      // Given here recently enough by the server's days (a config read earlier may have none, or others).
      if (!v || !view.ackGiven(v, ((err as ApiError).details as { reaskDays?: number | null }).reaskDays)) throw err;
      this.acked.delete(conv);
      await tell(v);
      return send();
    }
  }

  /** The server refused because the privacy notice is not acknowledged: its notice is shown. */
  ackRefused(err: unknown): boolean {
    const refused = privacyAckVersion(err) !== null;
    if (refused) this.d.view.askAck((err as ApiError).details);
    return refused;
  }

  /** Asks a question (or, while a person handles the conversation, sends them a message). `retried`: the failed answer asked again. */
  async send(text: string, retried: ViewMessage | false = false, files: PendingFile[] = []): Promise<void> {
    if (this.answering || this.sendWaiting || this.d.view.pausedOnScreen()) return;
    const { client, ctx, env, view } = this.d;
    // A question asked while the conversation is still loading waits for it, so it shows after
    // the history it continues; anything loading after that is then out of date.
    if (this.pendingLoad) {
      const conversation = this.conversationId;
      const resets = this.resets;
      this.sendWaiting = true;
      try {
        await this.pendingLoad;
      } finally {
        this.sendWaiting = false;
      }
      if (this.answering) return;
      if (this.resets !== resets || (this.conversationId !== conversation && this.conversationId)) {
        // The visitor left that conversation meanwhile (a new chat, another one, another identity from the
        // page): the question goes nowhere else; it is put back in the box to send again. A conversation found
        // to be someone else's (see forget) is left for a new one, with the question.
        if (!retried) view.restore(text);
        return;
      }
      view.showChat();
    }
    this.loadSeq++;
    if (!view.inChat()) view.showChat();
    const content = text.slice(0, QUESTION_MAX_CHARS);
    /** Nothing was sent: the files back in the tray, the question back in the box. */
    const back = () => (files.length ? view.filesBack(files, content, false) : view.restore(content));
    if (view.ackNeeded()) {
      // Nothing is sent before the visitor acknowledges the privacy notice, to the assistant or to a person: it waits in
      // the box, or a failed answer asked again stays, with its Retry button.
      if (!retried) back();
      view.askAck();
      return;
    }
    if (retried) this.remove(retried);
    // A question not sent because of a pause gives way to this one (its text was put back in the box for it): its
    // pictures are freed unless they go again now, or wait in the tray.
    for (const m of this.messages)
      if (m.unsent) {
        this.remove(m);
        view.free(m, files);
      }
    if (this.human.mode === "human" && this.conversationId) return this.human.sendToPerson(content);
    const user = localMessage(
      "user",
      content,
      files.length
        ? { images: files.map((p) => (p.image ? { url: p.url ?? undefined, name: p.name } : { blob: p.blob, name: p.name, file: true, size: p.blob.size })) }
        : undefined,
    );
    // A failed answer asked again: its question is shown already.
    const shown = retried && this.messages.at(-1)?.content === content ? this.messages.at(-1)! : user;
    if (shown === user) this.append(user);
    const vm = localMessage("assistant", "", { status: "streaming", phase: "searching" });
    this.append(vm);
    // The previous answer is complete, but its run may still be sending the follow-up questions.
    const waitingFor = this.running?.open ? this.running : null;
    const abort = new AbortController();
    let end!: () => void;
    const run: Running = { runId: null, abort, vm, ended: new Promise<void>((r) => (end = r)), open: true, waitingFor };
    this.running = run;
    // When this question ends, a previous run still open is again the one under way.
    const handBack = () => (waitingFor?.open ? waitingFor : null);
    // A reset meanwhile (new chat, another identity) leaves this question behind: it then touches nothing.
    const gen = this.resets;
    const left = () => this.resets !== gen;
    view.follow();
    view.busy();

    try {
      await this.d.ready();
      if (left()) return;
      let conversationId = await this.ensureConversation();
      if (left()) return;
      const key = client.newIdempotencyKey();
      /** Uploads what is not on the server yet; a refusal keeps the files for the tray. */
      const upload = async (conv: string): Promise<string[]> => {
        const ids: string[] = [];
        for (const p of files) {
          if (p.uploaded?.conversationId !== conv) {
            try {
              p.uploaded = { conversationId: conv, id: (await client.uploadAttachment(conv, p.blob, p.name)).id };
              p.error = undefined;
            } catch (err) {
              // The conversation is gone, the visitor must sign in, or acknowledge the privacy notice first (the file
              // waits in the tray meanwhile): handled like any other request.
              if (needsSignIn(err) || (err instanceof ApiError && err.status === 404) || privacyAckVersion(err) !== null) throw err;
              p.error = uploadErrorText(env.t, err);
              throw new UploadFailed(err);
            }
          }
          ids.push(p.uploaded.id);
        }
        return ids;
      };
      /**
       * Asks; while another answer is being written in this conversation (one at a time on the server), waits
       * for it and asks again. Its follow-up questions do not hold the question back where the server allows.
       */
      const ask = async (conv: string, attachmentIds: string[]) => {
        const until = Date.now() + PREVIOUS_RUN_WAIT_MS;
        for (let previous = waitingFor; ; previous = null) {
          try {
            return await client.createRun(conv, content, this.pageContext(), key, this.toolDefs(), attachmentIds);
          } catch (err) {
            if (!(err instanceof ApiError && err.status === 409 && (err.details as { mode?: string } | null)?.mode !== "human") || Date.now() > until) throw err;
            await this.answerWritten(conv, previous, vm, abort.signal, until);
            if (left() || abort.signal.aborted) return null;
            vm.phase = "searching";
            view.changed(vm);
          }
        }
      };
      /** Asks in `conv`, with the visitor's acknowledgement of the privacy notice (nothing, once left or stopped). */
      const asked = (conv: string) => this.withAck(conv, async () => (left() || abort.signal.aborted ? null : ask(conv, await upload(conv))));
      let created;
      try {
        created = await asked(conversationId);
      } catch (err) {
        if (left() || err instanceof UploadFailed) throw err;
        if (err instanceof ApiError && err.status === 409 && (err.details as { mode?: string } | null)?.mode === "human") {
          // A person took over in the meantime: deliver the message to them instead.
          const conv = await client.getConversation(conversationId);
          if (left()) return;
          this.running = handBack();
          this.remove(user);
          this.remove(vm);
          view.busy();
          this.human.setMode("human", conv.agentName ?? null, true);
          this.human.follow(conversationId);
          return this.human.sendToPerson(content);
        }
        if (!(err instanceof ApiError && err.status === 404)) throw err;
        // Conversation was deleted elsewhere: start a new one transparently.
        conversationId = (await this.created()).id;
        if (left()) return;
        this.setConversation(conversationId);
        created = await asked(conversationId);
      }
      if (!created) {
        // Stopped while waiting for the answer before it.
        if (!left()) Object.assign(vm, { status: "cancelled", phase: null });
        return;
      }
      if (left()) {
        // A run for the conversation that was left: stopped, best effort.
        void client.cancelRun(created.run.id).catch(() => {});
        return;
      }
      // Sent with the question: a retry uploads them again.
      for (const p of files) p.uploaded = undefined;
      if (created.userMessage.content !== user.content) {
        // The server masked personal data: show what was actually stored.
        user.content = created.userMessage.content;
        view.changed(user);
      }
      user.id = created.userMessage.id;
      run.runId = created.run.id;
      // Taken, so not paused (now): what an earlier pause left under a stopped answer goes.
      for (const m of this.messages)
        if (m.paused) {
          m.paused = false;
          view.changed(m);
        }
      view.taken();
      if (abort.signal.aborted) {
        // Stopped before the run was known: it is stopped on the server too, so the next question is taken.
        await client.cancelRun(created.run.id).catch(() => {});
        vm.status = "cancelled";
        vm.phase = null;
        return;
      }
      // This page asked: it runs the run's page tools once it holds the run's lock (at once, unless another tab took
      // over while this page was put away), and holds it while it follows the run and while a tool it started still
      // runs (also after the visitor left the conversation). Without Web Locks (or refused) it runs them at once.
      run.held = !navigator.locks;
      this.claim(run, run.runId, true);
      // Paused after the question was taken: stopped before its next model call or tool.
      let paused = false;
      await client.streamRun(
        created.run.id,
        (e) => {
          if (e.type === "run.cancelled" && e.data.reason === "widget_paused" && vm.status !== "complete") paused = true;
          this.onEvent(vm, e, false, run);
        },
        abort.signal,
        (lost) => this.connection(vm, lost),
      );
      if (paused && !left()) {
        // Something shown for it (text, a step done): the exchange stays, stopped, the pause's notice under it. Nothing: the
        // question stays (the server has it), without an answer; it (and its files) also wait in the box, behind the paused
        // view, to be asked again once the widget runs again.
        if (vm.content || vm.tools.some((x) => x.state !== "stopped")) {
          vm.paused = true;
          view.paused(true);
          return;
        }
        this.remove(vm);
        back();
        view.paused();
        return;
      }
      if (abort.signal.aborted && vm.status === "streaming") vm.status = "cancelled";
    } catch (err) {
      if (left()) return; // nothing to report for a question left behind
      if (vm.status === "complete") return; // the answer arrived: a later error only costs the follow-up questions
      if (this.ackRefused(err)) {
        // Nothing was asked: the notice (new, or never acknowledged here) is shown, the question waits in the box.
        this.remove(user);
        this.remove(vm);
        back();
        return;
      }
      if (needsSignIn(err)) {
        // Nothing was asked: the question waits in the box, behind the sign-in screen.
        this.remove(user);
        this.remove(vm);
        view.restore(content);
        view.signIn();
        return;
      }
      if (err instanceof ApiError && err.code === "widget_paused") {
        // Nothing was asked: the question stays in view (also a failed one asked again, unless the server has it), marked
        // as not sent; it (and its files) wait in the box, behind the paused view, to be sent once the widget runs again.
        this.remove(vm);
        if (this.messages.includes(shown) && !shown.id) {
          shown.unsent = true;
          view.changed(shown);
        }
        back();
        view.paused();
        return;
      }
      if (err instanceof UploadFailed) {
        // Nothing was asked: the files go back to the tray with the reason, the question back to the box.
        const code = uploadCode(err.reason);
        this.remove(user);
        this.remove(vm);
        view.filesBack(files, content, code === "files_unavailable");
        ctx.emit("error", { code: code ?? "unknown", message: files.find((p) => p.error)?.error ?? env.t.errorGeneric });
        return;
      }
      vm.status = "failed";
      vm.phase = null;
      vm.error = errorText(env.t, err);
      vm.retryText = content;
      if (files.length) vm.retryFiles = files;
      ctx.emit("error", {
        code: err instanceof ApiError ? err.code : "unknown",
        message: vm.error,
        ...(err instanceof ApiError && err.requestId ? { requestId: err.requestId } : {}),
      });
    } finally {
      run.open = false;
      end();
      if (run.cancelTimer) clearTimeout(run.cancelTimer);
      if (this.running === run) this.running = handBack();
      if (!left()) {
        if (vm.status === "streaming") vm.status = "failed";
        vm.offline = false;
        view.changed(vm);
        view.busy();
      }
    }
  }

  /**
   * Waits until the answer being written in the conversation has ended: this page's previous run when
   * it is the one, else by checking the conversation now and then (another tab, or before a reload).
   */
  private async answerWritten(conv: string, previous: Running | null, vm: ViewMessage, signal: AbortSignal, until: number) {
    // This page's previous answer, still sending its follow-up questions: a few seconds.
    if (previous?.open && !previous.passive) return settled(previous.ended, until - Date.now(), signal);
    vm.phase = "queued";
    this.d.view.changed(vm);
    while (!signal.aborted && Date.now() < until) {
      // An answer this page only checks now and then ends on its own; else the conversation is checked.
      if (previous?.open) await settled(previous.ended, until - Date.now(), signal);
      else await pause(POLL_MS, signal);
      if (signal.aborted) return;
      try {
        if (!(await this.d.client.listMessages(conv)).items.some((m) => m.status === "streaming")) return;
      } catch (err) {
        if (needsSignIn(err) || (err instanceof ApiError && err.status === 404)) throw err;
      }
    }
  }

  /**
   * Follows again an answer that was still being written when the conversation loaded (e.g. after a reload):
   * its stream when the server says which run writes it, else by checking the conversation until it ends.
   * Meanwhile a new question waits for it.
   */
  private resume(vm: ViewMessage) {
    const { client, view } = this.d;
    const abort = new AbortController();
    let end!: () => void;
    const run: Running = { runId: vm.runId ?? null, abort, vm, ended: new Promise<void>((r) => (end = r)), open: true, waitingFor: null, passive: !vm.runId };
    this.running = run;
    const conv = this.conversationId!;
    const gen = this.resets;
    const left = () => this.resets !== gen || this.conversationId !== conv;
    vm.phase = run.passive ? "elsewhere" : vm.content ? null : "searching";
    void (async () => {
      try {
        if (run.runId) {
          // The stream starts again from the first event: the text is written again from the start.
          // Events this browser already handled only rebuild the answer (no host events or read-outs).
          const seen = this.seen(run.runId);
          let first = true;
          let paused = false;
          try {
            await client.streamRun(
              run.runId,
              (e) => {
                if (first) Object.assign(vm, { content: "", tools: [] });
                first = false;
                if (e.type === "run.cancelled" && e.data.reason === "widget_paused" && vm.status !== "complete") paused = true;
                this.onEvent(vm, e, e.seq <= seen, run);
              },
              abort.signal,
              (lost) => this.connection(vm, lost),
            );
            // Stopped by a pause: the answer stays, stopped, the pause's notice under it (asked before the reload, the
            // question is not put back in the box).
            if (paused && !left()) {
              vm.paused = true;
              view.paused(true);
            }
            return;
          } catch (err) {
            // A run this session cannot follow: checked like an answer written elsewhere.
            if (!(err instanceof ApiError && err.status >= 400 && err.status < 500) || needsSignIn(err) || left()) throw err;
            run.passive = true;
            vm.phase = "elsewhere";
            view.changed(vm);
            view.busy();
          }
        }
        await this.poll(vm, conv, abort.signal);
      } catch (err) {
        if (left() || abort.signal.aborted || vm.status === "complete") return;
        if (needsSignIn(err)) return view.signIn();
        vm.status = "failed";
        vm.phase = null;
        vm.error = errorText(this.d.env.t, err);
        vm.retryText = this.precedingUserText(vm);
      } finally {
        run.open = false;
        end();
        if (this.running === run) this.running = null;
        if (!left()) {
          if (vm.status === "streaming" && !abort.signal.aborted) vm.status = "failed";
          vm.offline = false;
          view.changed(vm);
          view.busy();
        }
      }
    })();
    view.busy();
  }

  /** Checks an answer this page cannot follow until it is written (or fails), then shows it. */
  private async poll(vm: ViewMessage, conv: string, signal: AbortSignal) {
    const until = Date.now() + PREVIOUS_RUN_WAIT_MS;
    // An answer not started yet has no id: the first answer after its question.
    const asked = this.messages[this.messages.indexOf(vm) - 1]?.id;
    while (Date.now() < until) {
      await pause(POLL_MS, signal);
      if (signal.aborted) return;
      let m;
      try {
        const items = (await this.d.client.listMessages(conv)).items;
        if (signal.aborted) return; // left meanwhile
        const after = items.findIndex((x) => x.id === asked);
        m = vm.id ? items.find((x) => x.id === vm.id) : after >= 0 ? items.slice(after + 1).find((x) => x.role === "assistant") : undefined;
      } catch (err) {
        if (needsSignIn(err) || (err instanceof ApiError && err.status === 404)) throw err;
        continue; // offline for a moment: checked again later
      }
      if (!m) {
        if (vm.id) throw new ApiError(404, "not_found", "answer gone");
        continue;
      }
      if (m.status === "streaming") continue;
      vm.id = m.id;
      Object.assign(vm, { content: m.content, citations: m.citations, status: m.status, phase: null, suggestions: m.suggestions ?? [], quotes: quotesOnly(m) });
      if (m.status === "complete") this.answered(vm);
      return;
    }
    throw new ApiError(0, "timeout", "the answer did not end");
  }

  /** The answer's stream is down (`lost`) or back. */
  private connection(vm: ViewMessage, lost: boolean) {
    vm.offline = lost;
    if (lost) this.d.view.announce(this.d.env.t.reconnecting);
    this.d.view.changed(vm);
  }

  /**
   * `replay`: an event this browser already handled (before a reload): it rebuilds the answer only, so host
   * events, read-outs and a new request for a person do not happen twice. `run`: the run followed (asked here or
   * by another page); its page tools are run by the page holding the run's lock.
   */
  private onEvent(vm: ViewMessage, e: RunEvent, replay: boolean, run: Running) {
    const { ctx, view } = this.d;
    if (e.type !== "message.delta") this.markSeen(e.runId, e.seq);
    const emit: typeof ctx.emit = (...a) => replay || ctx.emit(...a);
    switch (e.type) {
      case "retrieval.completed":
        vm.phase = "thinking";
        break;
      case "message.started":
        vm.id = e.data.messageId;
        break;
      case "message.delta":
        vm.phase = null;
        vm.content += e.data.text;
        break;
      case "message.completed": {
        const m = e.data.message;
        Object.assign(vm, { id: m.id, content: m.content, citations: m.citations, status: m.status, phase: null, createdAt: m.createdAt, quotes: quotesOnly(m) });
        // An offer of a person (1.0.47), also one whose event this page did not see: open while it is the conversation's
        // latest and nobody was asked for since it began (by the server's times, known now; not while the visitor waits).
        if (m.handoffProposed) vm.proposal ??= { open: true };
        if (vm.proposal?.open) vm.proposal.open = this.human.offered(vm);
        // How answers are written now, as the server says; older servers say it only through the message (the default).
        if (vm.status === "complete") this.answered(vm, replay, e.data.answerMode);
        if (vm.handoff && vm.id) this.keepNote({ a: vm.id, h: vm.handoff, m: 1 });
        break;
      }
      case "run.completed":
        if (vm.status === "streaming") {
          vm.status = "complete";
          // Without message.completed: as the server says here; older servers say nothing (undefined: the default).
          this.answered(vm, replay, e.data.answerMode);
        }
        break;
      case "run.failed":
        if (vm.status === "complete") break; // the answer had arrived: it stays as it is
        vm.status = "failed";
        vm.phase = null;
        vm.error = e.data.message;
        vm.retryText = this.precedingUserText(vm);
        break;
      case "run.cancelled":
        if (vm.status === "complete") break;
        vm.status = "cancelled";
        vm.phase = null;
        vm.confirm = null;
        // A step waiting for the visitor was not done; nor one under way when a pause stopped it (the server ends the
        // run before it starts). Stopped by the visitor or a person taking over, a step under way may have been done.
        for (const x of vm.tools) if (x.state === "waiting" || (x.state === "running" && e.data.reason === "widget_paused")) x.state = "stopped";
        break;
      case "tool.started":
        vm.tools.push({ callId: e.data.callId, title: this.stepTitle(e.data.name, e.data.title), state: "running" });
        emit("tool", { name: e.data.name, title: e.data.title, state: "started" });
        break;
      case "tool.completed": {
        const chip = vm.tools.find((x) => x.callId === e.data.callId);
        if (chip && chip.state !== "declined") chip.state = e.data.isError ? "error" : "done";
        // Answered (also before a reload): nothing left to approve.
        if (vm.confirm?.callId === e.data.callId) vm.confirm = null;
        vm.phase = "thinking";
        emit("tool", { name: e.data.name, state: e.data.isError ? "failed" : "completed" });
        break;
      }
      case "tool.input_required":
        if (vm.tools.some((x) => x.callId === e.data.callId)) break; // replayed after a reconnect
        if (e.data.kind === "client") {
          vm.tools.push({ callId: e.data.callId, title: ctx.tools.get(e.data.name)?.description.split(/[.\n]/)[0]?.slice(0, 60) || e.data.title, state: "running" });
          const { runId } = e;
          const { callId, name, input } = e.data;
          // The page holding the run's lock runs its tools: the page that asked or, once it is gone, a page
          // following the run. A call that some page of this browser started is never run again: the model is
          // told "unknown", once. Without Web Locks the server answers for a page gone after its 2-minute wait.
          const answer = () => {
            const mark = this.called(runId, callId);
            // Answered already, the answer has ended, or this page runs it (shown again from the back/forward cache).
            if (vm.tools.find((x) => x.callId === callId)?.state !== "running" || mark === "a" || !run.open || this.mine.has(callId)) return;
            if (mark) void this.sendToolResult(runId, { callId, output: PAGE_TOOL_INTERRUPTED, isError: true });
            else {
              this.markCall(runId, callId, "r");
              this.pageTools = Promise.all([this.pageTools, this.runPageTool(runId, callId, name, input)]);
            }
          };
          if (run.held) answer();
          else {
            if (!run.calls) this.claim(run, runId);
            run.calls!.push(answer);
          }
        } else {
          vm.tools.push({ callId: e.data.callId, title: e.data.title, state: "waiting" });
          vm.confirm = { runId: e.runId, callId: e.data.callId, title: e.data.title, input: e.data.input, busy: false };
          if (!replay) view.announce(`${this.d.env.t.approvalNeeded} ${e.data.title}`);
        }
        break;
      case "message.suggestions":
        // Late, after the next question was asked: dropped.
        if (this.messages.at(-1) !== vm) break;
        vm.suggestions = e.data.suggestions.slice(0, 4);
        break;
      case "handoff.proposed": {
        // The assistant offers a person (1.0.47): nothing was sent to the team; the card asks the visitor. Its step is no
        // step of its own ("Contacting the team" would say what did not happen). It does not take the focus.
        const { messageId, ...texts } = e.data;
        vm.id ??= messageId;
        vm.tools = vm.tools.filter((x) => x.title !== this.d.env.t.stepHandoff);
        const open = this.human.offered(vm);
        vm.proposal = { open, texts };
        // The focus stays where the visitor types; the question is read out once, after the answer's words while they are
        // written (answered(): one announcement, two in a row would cut each other off).
        if (open && !replay && vm.status !== "streaming") view.announce(texts.question);
        break;
      }
      case "handoff.requested": {
        const { human } = this;
        vm.handoff = handoffOf(e.data);
        if (vm.id) this.keepNote({ a: vm.id, h: vm.handoff, m: 1 });
        // Already asked before the reload: the loaded conversation says so (wait clock, following).
        if (replay) break;
        emit("handoff", { conversationId: this.conversationId, trigger: "assistant", message: e.data.message, url: e.data.url });
        human.asked();
        view.syncHandoff();
        if (this.conversationId) human.follow(this.conversationId);
        break;
      }
    }
    view.changed(vm);
  }

  /**
   * The answer's text is final: read out, the host is told, and the visitor can ask the next question. `mode`: how
   * answers are written now, which the start screen follows (by default, as far as the message tells); null (not
   * known, e.g. a refusal) keeps it as it is.
   */
  private answered(vm: ViewMessage, replay = false, mode: "quotes" | "model" | null = writtenBy(vm)) {
    if (!replay) {
      if (mode) this.d.env.answers = mode;
      // No text (e.g. only a request for a person): its notice is read out on its own. An open offer's question follows.
      const said = vm.content ? `${this.d.env.t.answerReady}. ${plainText(maskedData(this.d.env.t, vm.content))}` : "";
      const ask = vm.proposal?.open ? cardTexts(this.d.env, vm.proposal.texts)?.question : "";
      if (said || ask) this.d.view.announce([said, ask].filter(Boolean).join(" "));
      this.emitMessage({ conversationId: this.conversationId, messageId: vm.id, content: vm.content, citations: vm.citations });
    }
    this.d.view.busy();
  }

  // ---------------------------------------------------------------- runs handled before a reload
  // One record per run and per page tool call, each written whole and only forward ("<value>,<time>"), so tabs
  // writing at once never undo each other's (the last write wins). Gone after MARK_MS (see Client.sweep).

  /** The last event of a run this tab handled (also before a reload), or a tab opened meanwhile: this browser. */
  private seen(runId: string): number {
    return Math.max(...[undefined, "session" as const].map((w) => parseInt(this.d.client.get(`mark:${runId}`, w) ?? "") || 0));
  }

  /** Notes an event handled, here and for this tab (only ever higher). */
  private markSeen(runId: string, seq: number) {
    for (const w of [undefined, "session"] as const)
      if (seq > (parseInt(this.d.client.get(`mark:${runId}`, w) ?? "") || 0)) this.d.client.set(`mark:${runId}`, `${seq},${Date.now()}`, w);
  }

  /** A page tool call a page of this browser started ("r") or answered ("a"); kept in local storage whatever the setting. */
  private called(runId: string, callId: string): string | undefined {
    return this.d.client.get(`mark:${runId}:${callId}`, "local")?.[0];
  }

  private markCall(runId: string, callId: string, mark: "r" | "a") {
    this.d.client.set(`mark:${runId}:${callId}`, `${mark},${Date.now()}`, "local");
  }

  /**
   * This page takes a run's lock (at once if free, else once the page holding it is gone), then answers its calls.
   * It stops waiting once it stops following the run or is put away, so no tab waits behind a frozen page.
   * A browser that refuses the lock (e.g. site data blocked) counts as one without Web Locks: only the page that
   * `asked` runs them.
   */
  private claim(f: Running, runId: string, asked?: boolean) {
    f.calls = [];
    const wait = new AbortController();
    const stop = () => wait.abort();
    const take = () => {
      f.held = true;
      f.calls!.forEach((c) => c());
    };
    f.abort.signal.addEventListener("abort", stop);
    void this.gone.then(stop);
    void navigator.locks
      ?.request(this.runLock(runId), { signal: wait.signal }, () => {
        take();
        return this.hold(f);
      })
      .catch(() => {
        if (asked && !wait.signal.aborted) take();
      });
  }

  /** The lock of a run: its holder runs the page tools (the page that asked, while it follows the run). */
  private runLock(runId: string): string {
    return this.d.client.key(`run:${runId}`);
  }

  /** The visitor approves or declines a step that asked for it. */
  async decide(vm: ViewMessage, approved: boolean) {
    const c = vm.confirm!;
    const { client, env, view } = this.d;
    c.busy = true;
    view.changed(vm);
    try {
      await client.toolResult(c.runId, { callId: c.callId, approved });
      const chip = vm.tools.find((x) => x.callId === c.callId);
      // Unless the answer was stopped meanwhile (e.g. by a pause): the step then stays stopped.
      if (chip && vm.status !== "cancelled") chip.state = approved ? "running" : "declined";
      vm.confirm = null;
      view.announce(approved ? env.t.approved : env.t.declined);
    } catch (err) {
      c.busy = false;
      view.banner(errorText(env.t, err));
    }
    view.changed(vm);
  }

  async stop() {
    const r = this.running;
    if (!r || !this.answering) return; // a complete answer has nothing left to stop
    if (r.runId) {
      // Ask the server to stop; the stream then ends with run.cancelled. Fall back to a local abort.
      r.cancelTimer = setTimeout(() => r.abort.abort(), 4000);
      try {
        await this.d.client.cancelRun(r.runId);
      } catch {
        r.abort.abort();
      }
    } else r.abort.abort();
  }

  /** The "message" event: the answer's text is left out when the site asks for it (`messageContent: false`). */
  emitMessage(detail: { content: string } & Record<string, unknown>) {
    const { ctx } = this.d;
    ctx.emit("message", ctx.options.messageContent === false ? { ...detail, content: undefined } : detail);
  }

  // ---------------------------------------------------------------- notices kept in the browser
  /** The last message with an id: where a new notice goes on a reload. */
  private anchor(): string | null {
    for (let i = this.messages.length - 1; i >= 0; i--) if (this.messages[i]!.id) return this.messages[i]!.id;
    return null;
  }

  /** A notice with this key is kept for the current conversation (see Note.k). */
  noted(key: string): boolean {
    return !!this.conversationId && (this.notes()[this.conversationId] ?? []).some((n) => n.k === key);
  }

  /** Keeps the last message, a notice put there while the conversation loads, under `key`. */
  noteLast(key: string) {
    const vm = this.messages.at(-1);
    const before = this.messages.slice(0, -1);
    const a = [...before].reverse().find((m) => m.id)?.id ?? null;
    if (vm?.role === "notice") this.keepNote({ a, t: vm.content || undefined, k: key, x: vm.contacts ? 1 : undefined });
  }

  private notes(): Record<string, Note[]> {
    try {
      const v: unknown = JSON.parse(this.d.client.get("notices") ?? "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Note[]>) : {};
    } catch {
      return {};
    }
  }

  /** Keeps a notice of the current conversation (the latest few conversations only). */
  private keepNote(note: Note) {
    const id = this.conversationId;
    if (!id) return;
    const { [id]: own = [], ...others } = this.notes();
    // Kept once per event (or per message, for an assistant's handoff), also when another tab keeps it too.
    const key = (n: Note) => (n.m ? `m${n.a}` : n.k);
    if (key(note) && own.some((n) => key(n) === key(note))) return;
    const all = { ...others, [id]: [...own, note].slice(-NOTES_PER_CONVERSATION) };
    const ids = Object.keys(all);
    for (const k of ids.slice(0, Math.max(0, ids.length - NOTES_CONVERSATIONS))) delete all[k];
    this.d.client.set("notices", JSON.stringify(all));
  }

  /** The stored messages with the notices kept for them put back in place. */
  private withNotes(id: string, list: ViewMessage[]): ViewMessage[] {
    const own = this.notes()[id];
    if (!Array.isArray(own)) return list;
    for (const n of own) {
      const at = n.a === null ? -1 : list.findIndex((m) => m.id === n.a);
      if (n.a !== null && at < 0) continue; // its message is not on this page of the history
      if (n.m) {
        if (at >= 0 && n.h) list[at]!.handoff = n.h;
        continue;
      }
      let i = at + 1;
      while (i < list.length && list[i]!.role === "notice") i++;
      list.splice(i, 0, localMessage("notice", typeof n.t === "string" ? n.t : "", { ...(n.h ? { handoff: n.h } : {}), ...(n.x ? { contacts: true } : {}) }));
    }
    return list;
  }

  private precedingUserText(vm: ViewMessage): string | undefined {
    const i = this.messages.indexOf(vm);
    for (let j = i - 1; j >= 0; j--) if (this.messages[j]!.role === "user") return this.messages[j]!.content;
    return undefined;
  }

  /** Built-in steps in the widget's language; the server's titles are in English. */
  private stepTitle(name: string, title: string): string {
    const t = this.d.env.t;
    const builtin: Record<string, string> = { search_knowledge: t.stepSearch, handoff_to_human: t.stepHandoff, open_playbook: t.stepPlaybook, remember: t.memoryUpdated, forget: t.memoryUpdated };
    return builtin[name] ?? title;
  }

  private pageContext(): PageContext | undefined {
    // Without the query string: on many portals it carries ids and tokens.
    const auto: PageContextInput = this.d.ctx.options.pageContext ? { url: location.origin + location.pathname, title: document.title } : {};
    const merged: PageContextInput = { ...auto, ...this.context, locale: this.d.chosen?.() ?? this.context.locale ?? this.d.locale?.() ?? navigator.language };
    const clip = (s: string | undefined, n: number) => (s ? s.slice(0, n) : undefined);
    const ctx: PageContext = {};
    if (merged.url) ctx.url = clip(merged.url, 2048);
    if (merged.title) ctx.title = clip(merged.title, 300);
    if (merged.locale) ctx.locale = clip(merged.locale, 35);
    // Always sent (not page data): lets the assistant say what "today" is for this visitor.
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) ctx.timeZone = tz.slice(0, 64);
    } catch {
      /* very old browser: the server falls back to UTC */
    }
    if (merged.attributes) {
      ctx.attributes = Object.fromEntries(
        Object.entries(merged.attributes)
          .slice(0, 20)
          .map(([k, v]) => [k.slice(0, 64), String(v).slice(0, 500)]),
      );
    }
    return Object.keys(ctx).length ? ctx : undefined;
  }

  /** Definitions of the page's registered tools, sent with each question. */
  private toolDefs(): ClientToolDef[] | undefined {
    const defs = [...this.d.ctx.tools.values()].slice(0, 20).map((tool) => ({
      name: tool.name,
      description: String(tool.description).slice(0, 1024),
      parameters: tool.parameters ?? { type: "object", properties: {} },
    }));
    return defs.length ? defs : undefined;
  }

  private async runPageTool(runId: string, callId: string, name: string, input: Record<string, unknown>) {
    const tool = this.d.ctx.tools.get(name);
    let body: { callId: string; output: unknown; isError?: boolean };
    this.mine.add(callId);
    if (!tool) body = { callId, output: `The tool "${name}" is not available on this page.`, isError: true };
    else {
      try {
        let timer = 0;
        const output = await Promise.race([
          Promise.resolve().then(() => tool.handler(input)),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), 60_000))),
        ]).finally(() => clearTimeout(timer));
        body = { callId, output: output === undefined ? null : JSON.parse(JSON.stringify(output)) };
      } catch (err) {
        body = { callId, output: err instanceof Error ? err.message : String(err), isError: true };
      }
    }
    await this.sendToolResult(runId, body);
    this.mine.delete(callId);
  }

  /** Sends a page tool's result; once sent, a reload does not send another. */
  private async sendToolResult(runId: string, body: { callId: string; output: unknown; isError?: boolean }) {
    try {
      await this.d.client.toolResult(runId, body);
      this.markCall(runId, body.callId, "a");
    } catch (err) {
      // 409: answered already, or the run no longer waits for it.
      if (!(err instanceof ApiError && err.status === 409)) console.warn("[m-ai-a] could not send tool result", err);
    }
  }
}
