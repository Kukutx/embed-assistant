/**
 * The conversation and its answers: loading it, asking a question and streaming the answer, stopping it,
 * approvals and the page's own tools. No DOM: what the visitor sees goes through ChatView.
 */
import type { ClientToolDef, PageContext, RunEvent } from "@embed-assistant/protocol";
import { ApiError, type Client } from "../client.js";
import { errorText, maskedData } from "../format.js";
import type { Strings } from "../i18n.js";
import { plainText } from "../markdown.js";
import type { MountContext, PageContextInput } from "../shared.js";
import { Human } from "./human.js";
import { fromMessage, localMessage, type PendingFile, type ViewMessage } from "./model.js";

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
  /** Read out by screen readers. */
  announce(text: string): void;
  /** An error above the composer. */
  banner(text: string): void;
  /** The handoff button and the header subtitle. */
  syncHandoff(): void;
  /** Assistant or person answering: placeholder, handoff button, attachments. */
  modeChanged(): void;
  /** The conversation was left; `focus` puts the visitor in the input box. */
  cleared(focus: boolean): void;
}

export interface ChatDeps {
  client: Client;
  /** The host page: events, embed options, registered tools. */
  ctx: Pick<MountContext, "emit" | "options" | "tools">;
  /** The texts in force (read at use time: they change when the config arrives). */
  env: { t: Strings };
  /** Resolves once the widget's settings are loaded. */
  ready(): Promise<void>;
  view: ChatView;
}

/** Longest wait for the previous answer's run to end (its follow-up questions time out after 6 s by default, more on slow local models). */
const PREVIOUS_RUN_WAIT_MS = 30_000;

/** Waits for `p`, at most `ms`, or until `signal` aborts. */
function settled(p: Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
  let timer = 0;
  let stop = () => {};
  const limit = new Promise<void>((r) => {
    timer = setTimeout(r, ms);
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
  /** The previous run, still open, that this question waits for. */
  waitingFor: Running | null;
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

  constructor(
    private readonly d: ChatDeps,
    context: PageContextInput,
  ) {
    this.context = { ...context };
    this.conversationId = d.client.get("conversation");
    this.human = new Human(this, d);
  }

  /**
   * The visitor is waiting for an answer (and can stop it). Once its text is complete the run stays
   * open a few seconds for the follow-up questions; the visitor can already ask the next one.
   */
  get answering(): boolean {
    return this.running?.vm.status === "streaming";
  }

  /** The widget's storage setting applies once the config is loaded: the stored conversation is read again. */
  reread() {
    if (!this.running && !this.messages.length) this.conversationId = this.d.client.get("conversation");
  }

  /** Another visitor: the stored conversation is not theirs. */
  forget() {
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
      const [page, conv] = await Promise.all([client.listMessages(id), client.getConversation(id)]);
      if (seq !== this.loadSeq || this.answering) return; // superseded by a newer load or a new question
      this.setConversation(id);
      this.messages = page.items.map(fromMessage);
      this.human.resume(id, conv);
      // An answer still streaming elsewhere (e.g. after a reload) shows as interrupted; refresh to see the final text.
      if (typeof show === "function" ? show() : show) view.showChat();
    } catch (err) {
      if (seq !== this.loadSeq) return;
      if (err instanceof ApiError && err.status === 404) {
        this.reset(false);
        view.refreshHistory();
      } else view.banner(errorText(this.d.env.t, err));
    }
  }

  setConversation(id: string | null) {
    if (id !== this.conversationId) {
      for (const u of this.imageUrls.values()) void u.then((x) => x && URL.revokeObjectURL(x));
      this.imageUrls.clear();
    }
    this.conversationId = id;
    this.d.client.set("conversation", id);
  }

  /**
   * The current conversation's id, created when there is none yet. A question and a handoff asked
   * at the same time get the same one; a failed creation is not kept, so the next try starts again.
   */
  ensureConversation(): Promise<string> {
    if (this.conversationId) return Promise.resolve(this.conversationId);
    const resets = this.resets;
    if (this.creating?.resets !== resets) {
      const id = this.d.client.createConversation().then((c) => {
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

  /** A stored attachment of this conversation as an object URL (fetched once, with the session token). */
  attachmentUrl(id: string): Promise<string | null> | null {
    if (!this.conversationId) return null;
    let p = this.imageUrls.get(id);
    if (!p) {
      p = this.d.client
        .attachmentBlob(this.conversationId, id)
        .then((b) => URL.createObjectURL(b))
        .catch(() => null);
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

  /** A message at the end (the one before it loses its follow-up questions). */
  append(vm: ViewMessage) {
    const prev = this.messages.at(-1);
    this.messages.push(vm);
    if (prev?.suggestions.length) this.d.view.changed(prev);
    this.d.view.added(vm);
  }

  remove(vm: ViewMessage) {
    this.messages = this.messages.filter((m) => m !== vm);
    this.d.view.removed(vm);
  }

  /** Asks again after a failed answer: the failed one goes away. */
  retry(vm: ViewMessage) {
    if (this.answering || this.sendWaiting) return; // one question at a time
    const text = vm.retryText!;
    this.remove(vm);
    void this.send(text, true);
  }

  /** Asks a question (or, while a person handles the conversation, sends them a message). */
  async send(text: string, isRetry = false, images: PendingFile[] = []): Promise<void> {
    if (this.answering || this.sendWaiting) return;
    const { client, ctx, view } = this.d;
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
      if (this.resets !== resets || this.conversationId !== conversation) {
        // The visitor left that conversation meanwhile (a new chat, another one, another identity):
        // the question goes nowhere else; it is put back in the box to send again.
        if (!isRetry) view.restore(text);
        return;
      }
      view.showChat();
    }
    this.loadSeq++;
    if (!view.inChat()) view.showChat();
    const content = text.slice(0, 4000);
    if (this.human.mode === "human" && this.conversationId) return this.human.sendToPerson(content);
    const user = localMessage(
      "user",
      content,
      images.length
        ? { images: images.map((p) => (p.image ? { url: p.url ?? undefined, name: p.name } : { blob: p.blob, name: p.name, file: true, size: p.blob.size })) }
        : undefined,
    );
    if (!isRetry || this.messages.at(-1)?.content !== content) this.append(user);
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
      // One run at a time per conversation: the server takes the next question once the previous run has ended.
      if (waitingFor) await settled(waitingFor.ended, PREVIOUS_RUN_WAIT_MS, abort.signal);
      if (left()) return;
      if (abort.signal.aborted) {
        vm.status = "cancelled";
        vm.phase = null;
        return;
      }
      let conversationId = await this.ensureConversation();
      if (left()) return;
      const key = client.newIdempotencyKey();
      let attachmentIds: string[] = [];
      const upload = async (conv: string) => {
        attachmentIds = [];
        for (const p of images) attachmentIds.push((await client.uploadAttachment(conv, p.blob, p.name)).id);
      };
      let created;
      try {
        await upload(conversationId);
        created = await client.createRun(conversationId, content, this.pageContext(), key, this.toolDefs(), attachmentIds);
      } catch (err) {
        if (left()) return;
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
        conversationId = (await client.createConversation()).id;
        if (left()) return;
        this.setConversation(conversationId);
        await upload(conversationId);
        created = await client.createRun(conversationId, content, this.pageContext(), key, this.toolDefs(), attachmentIds);
      }
      if (left()) {
        // A run for the conversation that was left: stopped, best effort.
        void client.cancelRun(created.run.id).catch(() => {});
        return;
      }
      if (created.userMessage.content !== user.content) {
        // The server masked personal data: show what was actually stored.
        user.content = created.userMessage.content;
        view.changed(user);
      }
      user.id = created.userMessage.id;
      run.runId = created.run.id;
      if (abort.signal.aborted) {
        // Stopped before the run was known: it is stopped on the server too, so the next question is taken.
        await client.cancelRun(created.run.id).catch(() => {});
        vm.status = "cancelled";
        vm.phase = null;
        return;
      }
      await client.streamRun(created.run.id, (e) => this.onEvent(vm, e), abort.signal);
      if (abort.signal.aborted && vm.status === "streaming") vm.status = "cancelled";
    } catch (err) {
      if (left()) return; // nothing to report for a question left behind
      if (vm.status === "complete") return; // the answer arrived: a later error only costs the follow-up questions
      vm.status = "failed";
      vm.phase = null;
      vm.error = errorText(this.d.env.t, err);
      vm.retryText = content;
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
        view.changed(vm);
        view.busy();
      }
    }
  }

  private onEvent(vm: ViewMessage, e: RunEvent) {
    const { ctx, view } = this.d;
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
        Object.assign(vm, { id: m.id, content: m.content, citations: m.citations, status: m.status, phase: null, createdAt: m.createdAt });
        if (vm.status === "complete") this.answered(vm);
        break;
      }
      case "run.completed":
        if (vm.status === "streaming") {
          vm.status = "complete";
          this.answered(vm);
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
        break;
      case "tool.started":
        vm.tools.push({ callId: e.data.callId, title: this.stepTitle(e.data.name, e.data.title), state: "running" });
        ctx.emit("tool", { name: e.data.name, title: e.data.title, state: "started" });
        break;
      case "tool.completed": {
        const chip = vm.tools.find((x) => x.callId === e.data.callId);
        if (chip && chip.state !== "declined") chip.state = e.data.isError ? "error" : "done";
        vm.phase = "thinking";
        ctx.emit("tool", { name: e.data.name, state: e.data.isError ? "failed" : "completed" });
        break;
      }
      case "tool.input_required":
        if (vm.tools.some((x) => x.callId === e.data.callId)) break; // replayed after a reconnect
        if (e.data.kind === "client") {
          vm.tools.push({ callId: e.data.callId, title: ctx.tools.get(e.data.name)?.description.split(/[.\n]/)[0]?.slice(0, 60) || e.data.title, state: "running" });
          void this.runPageTool(e.runId, e.data.callId, e.data.name, e.data.input);
        } else {
          vm.tools.push({ callId: e.data.callId, title: e.data.title, state: "waiting" });
          vm.confirm = { runId: e.runId, callId: e.data.callId, title: e.data.title, input: e.data.input, busy: false };
          view.announce(`${this.d.env.t.approvalNeeded} ${e.data.title}`);
        }
        break;
      case "message.suggestions":
        vm.suggestions = e.data.suggestions.slice(0, 4);
        break;
      case "handoff.requested": {
        const { human } = this;
        vm.handoff = { message: e.data.message, url: e.data.url };
        ctx.emit("handoff", { conversationId: this.conversationId, trigger: "assistant", ...vm.handoff });
        if (human.mode !== "human") human.pending = true;
        view.syncHandoff();
        if (this.conversationId) human.follow(this.conversationId);
        break;
      }
    }
    view.changed(vm);
  }

  /** The answer's text is final: read out, the host is told, and the visitor can ask the next question. */
  private answered(vm: ViewMessage) {
    this.d.view.announce(`${this.d.env.t.answerReady}. ${plainText(maskedData(this.d.env.t, vm.content))}`);
    this.emitMessage({ conversationId: this.conversationId, messageId: vm.id, content: vm.content, citations: vm.citations });
    this.d.view.busy();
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
      if (chip) chip.state = approved ? "running" : "declined";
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
    const merged: PageContextInput = { ...auto, ...this.context, locale: this.context.locale ?? navigator.language };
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
    try {
      await this.d.client.toolResult(runId, body);
    } catch (err) {
      console.warn("[embed-assistant] could not send tool result", err);
    }
  }
}
