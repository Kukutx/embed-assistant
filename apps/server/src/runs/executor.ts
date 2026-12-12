import { withSpan } from "../lib/telemetry.js";
import type { Logger } from "pino";
import type { ClientToolDef, PageContext } from "@m-ai-a/protocol";
import { listActions } from "../actions/actions.js";
import type { Sql } from "../db/pool.js";
import { finishMessage, guardrailsOf, handoffOf, insertMessage, recordProposal, styleOf, toMessage, VISITOR_WAITING, widgetPausedNow, type AssistantRow, type MessageRow } from "../db/store.js";
import { retrieve, type SearchModels } from "../knowledge/retrieve.js";
import { readSecret } from "../lib/storedSecrets.js";
import { newId } from "../lib/ids.js";
import { validateArguments } from "../lib/jsonSchema.js";
import { metrics } from "../lib/metrics.js";
import { quoteSettingsOf } from "../models/extractive.js";
import type { ModelRegistry } from "../models/registry.js";
import { ModelError, type ChatTurn, type SourcePassage, type ToolCall, type ToolResult } from "../models/types.js";
import { emitWebhook } from "../webhooks/webhooks.js";
import { auxAlias, contextualQuery, helperModels, quotesQueryOf, suggestFollowUps, turnPassages } from "./assist.js";
import { filesForModel, forModel, pageForModel, placeholdersGiven, visitorText, type ModelText } from "./visitorText.js";
import { knowledgeSearch } from "./answer.js";
import { AnswerWatch, checkQuestion, TermMatcher, type GuardrailVerdict } from "./guardrails.js";
import { listMemories, memorySession, touchMemories } from "../memory/memories.js";
import { isImage, loadFileTexts, loadImages } from "../attachments/attachments.js";
import { listPlaybooks, openPlaybook, PLAYBOOK_TOOL, playbookToolDef } from "../playbooks/playbooks.js";
import { requestHandoff } from "./handoff.js";
import { asksForPerson, onlyAsksForPerson } from "./personRequest.js";
import { answerTimeZone, buildSystemPrompt, buildUserTurn, citedAnswer, filesCharBudget, streamedMarks, toCitation, trimHistory, withAnswerLanguage, withoutCitationMarks } from "./prompt.js";
import {
  actionTool,
  clientTool,
  handoffEventData,
  handoffResult,
  handoffToolFor,
  HANDOFF_TOOL,
  proposalResult,
  maskedArgumentRefusal,
  SEARCH_TOOL,
  searchToolDef,
  stringifyOutput,
  type RunTool,
} from "./tools.js";
import type { RunEventBus, SendRunEvent } from "./events.js";
import { listMcpServers, mcpRunTools } from "../mcp/servers.js";
import { answerLanguage, handoffForeign, handoffMessage, languageOf, localizedDefault, messages, ownVersion, statedLanguage, visitorLanguage, type FailureCode } from "../i18n/messages.js";
import { helperTotals, newTimings, timedReranker, timeInto, withRunTimings, type RunTimings } from "./timings.js";
import { maskSecrets } from "../lib/secrets.js";
import { addUsageOfDeletedRun } from "../lib/usageLedger.js";
import { unansweredAnswer } from "../insights/unanswered.js";

export interface RunSubject {
  id: string;
  kind: "anonymous" | "user";
  name: string | null;
  email?: string | null | undefined;
}

export interface RunJob {
  runId: string;
  tenantId: string;
  widgetId: string;
  conversationId: string;
  userMessage: MessageRow;
  assistant: AssistantRow;
  access: string[];
  subject: RunSubject;
  context?: PageContext | undefined;
  clientTools?: ClientToolDef[] | undefined;
  /** The session's locale, else the widget's default: the answer language when the question does not show one. */
  locale?: string | null | undefined;
  /** Answer with the built-in extractive mode only (no language model), e.g. once the daily token budget is used up. */
  extractiveOnly?: boolean | undefined;
  /** The request that asked the question, for the log line written when the run ends. */
  requestId?: string | undefined;
}

export interface ExecutorOptions {
  /** Key that decrypts stored secrets (action headers, widget identity secrets). */
  secretsKey: Buffer;
  allowPrivateNetworks: boolean;
  /** Server version, sent as the MCP client version. */
  version?: string;
  /** Runs executing at once; more wait in a queue of `queueMax`. Unset = no limit. */
  maxConcurrent?: number;
  queueMax?: number;
  /** Runs (executing or waiting) per client IP. */
  perIpMax?: number;
}

/** A place for one run, taken before the run is stored and released when it ends. */
export interface RunTicket {
  readonly ip: string;
  release(): void;
}

/** Why a run could not get a place: the queue is full, the client IP has too many, or the server is stopping. */
export type RefusedRun = "busy" | "ip" | "draining";

/** The reason runs are stopped with when the server shuts down: they end as interrupted (executor_lost). */
export class RunInterrupted extends Error {
  constructor() {
    super("server shutting down");
  }
}

/**
 * The widget was paused after the question was taken: the run ends (`widget_paused`) before its next model call or
 * tool, so nothing new starts after a pause. A model's answer already streaming finishes (and keeps what it wrote).
 */
export class WidgetPaused extends Error {
  constructor() {
    super("widget paused");
  }
}

/**
 * The run was ended elsewhere while this executor still ran it (marked lost by another instance
 * after a database stall, or deleted): it stops without writing anything more.
 */
export class RunTakenOver extends Error {
  constructor(readonly status: string) {
    super(`run ended elsewhere (${status})`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Why the built-in extractive mode answered: the token budget is used up, no language model could, or it did not. */
function extractiveReason(job: RunJob, builtin: boolean): RunTimings["extractive"] {
  if (job.extractiveOnly) return "budget";
  return builtin ? "model" : "none";
}

/** The answer's tokens plus those of the run's helper calls. */
const withHelpers = (usage: { inputTokens: number; outputTokens: number }, t: RunTimings) => {
  const h = helperTotals(t);
  return { inputTokens: usage.inputTokens + h.inputTokens, outputTokens: usage.outputTokens + h.outputTokens };
};

/**
 * Text is sent at once for the first piece, then every FLUSH_MS during the answer's first FLUSH_FAST_FOR_MS and
 * every FLUSH_LATER_MS after that, or at FLUSH_CHARS, whichever comes first. Each piece is a database write;
 * once the first lines are shown, the visitor reads while the rest arrives.
 */
const FLUSH_MS = 150;
const FLUSH_FAST_FOR_MS = 1000;
const FLUSH_LATER_MS = 250;
const FLUSH_CHARS = 400;
const HEARTBEAT_MS = 2000;
/** Default of RUN_REAPER_STALE_MS: a run without a heartbeat for this long lost its executor. */
const LOST_AFTER_MS = 12_000;
const MAX_RUN_MS = 6 * 60_000;
const MAX_TOOL_STEPS = 6;
/** Longest answer a model may write in one step to a visitor (the readiness check reads it: readiness/checks.ts). */
export const ANSWER_MAX_OUTPUT_TOKENS = 4096;
const INPUT_TIMEOUT_MS = 120_000;
const INPUT_POLL_MS = 400;

/** The run.failed text for a run whose executor was lost, in the run's language. */
export function lostRunMessage(question: string | null, locale: string | null | undefined, defaultLocale: string | null | undefined): string {
  return messages(answerLanguage(question ?? "", locale, defaultLocale)).failed.executor_lost;
}

/** The run.cancelled text for a question cut off by a pause of the widget, in the run's language. */
export function pausedRunMessage(question: string | null, locale: string | null | undefined, defaultLocale: string | null | undefined): string {
  return messages(answerLanguage(question ?? "", locale, defaultLocale)).paused;
}

/** What a past question carried, for the history: images are not sent again; files are in <user_files>. */
function attachedNote(atts: { mediaType: string; name: string | null }[]): string {
  const images = atts.filter((a) => isImage(a.mediaType)).length;
  const files = atts.filter((a) => !isImage(a.mediaType)).map((a) => `"${(a.name ?? "file").replace(/"/g, "'")}"`);
  return (
    (images ? `\n\n[The user attached ${images} image(s) to this message; they are no longer visible.]` : "") +
    (files.length ? `\n\n[The user attached ${files.join(", ")} to this message; the text is in <user_files> while it fits.]` : "")
  );
}

/**
 * Executes runs in-process. Each run has exactly one writer (this executor),
 * so event sequence numbers are assigned locally without contention.
 */
export class RunExecutor {
  private readonly active = new Map<string, AbortController>();
  /** Tickets alive (runs waiting or executing), runs executing, and runs waiting for a slot. */
  private admitted = 0;
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly perIp = new Map<string, number>();
  private draining = false;

  constructor(
    private readonly sql: Sql,
    private readonly bus: RunEventBus,
    private readonly models: ModelRegistry,
    private readonly log: Logger,
    private readonly opts: ExecutorOptions,
  ) {}

  get activeCount(): number {
    return this.active.size;
  }

  /** Runs waiting for a free slot. */
  get queuedCount(): number {
    return this.waiting.length;
  }

  /** False once the server is shutting down: no new runs. */
  get accepting(): boolean {
    return !this.draining;
  }

  /** Take a place for a new run from this client IP, or say why there is none. Release it if the run is not started. */
  reserve(ip: string): RunTicket | RefusedRun {
    if (this.draining) return "draining";
    if (this.admitted >= (this.opts.maxConcurrent ?? Infinity) + (this.opts.queueMax ?? Infinity)) return "busy";
    if ((this.perIp.get(ip) ?? 0) >= (this.opts.perIpMax ?? Infinity)) return "ip";
    return this.ticket(ip);
  }

  private ticket(ip: string): RunTicket {
    this.admitted++;
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);
    let released = false;
    return {
      ip,
      release: () => {
        if (released) return;
        released = true;
        this.admitted--;
        const n = (this.perIp.get(ip) ?? 1) - 1;
        if (n > 0) this.perIp.set(ip, n);
        else this.perIp.delete(ip);
      },
    };
  }

  /** Wait for an execution slot (first come, first served). */
  private acquire(signal: AbortSignal): Promise<void> {
    if (this.running < (this.opts.maxConcurrent ?? Infinity)) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const go = () => {
        signal.removeEventListener("abort", stop);
        this.running++;
        resolve();
      };
      const stop = () => {
        const i = this.waiting.indexOf(go);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(signal.reason ?? new Error("cancelled"));
      };
      signal.addEventListener("abort", stop, { once: true });
      this.waiting.push(go);
    });
  }

  private releaseSlot(): void {
    this.running--;
    this.waiting.shift()?.();
  }

  /** Fire and forget; errors are recorded on the run. Without a ticket the run takes a place regardless of limits. */
  start(job: RunJob, ticket: RunTicket = this.ticket("internal")): void {
    const controller = new AbortController();
    this.active.set(job.runId, controller);
    void withSpan(
      "invoke_agent",
      {
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.id": job.assistant.id,
          "gen_ai.agent.name": job.assistant.name,
          "gen_ai.conversation.id": job.conversationId,
          "m_ai_a.run_id": job.runId,
          "m_ai_a.tenant_id": job.tenantId,
        },
      },
      () => {
        const timings = newTimings();
        return withRunTimings(timings, () => this.execute(job, controller, timings));
      },
    )
      .catch((err) => this.log.error({ err, run: job.runId }, "run crashed"))
      .finally(() => {
        this.active.delete(job.runId);
        ticket.release();
      });
  }

  /** Cancel locally if running here; other instances notice via the heartbeat poll. */
  cancelLocal(runId: string): boolean {
    const c = this.active.get(runId);
    if (!c) return false;
    c.abort(new Error("cancelled"));
    return true;
  }

  /** Stop taking new runs (readiness fails and new questions get 503); runs in progress go on. */
  drain(): void {
    this.draining = true;
  }

  /**
   * Stop taking new runs, let those in progress finish for up to `graceMs`, then stop the rest:
   * they end with run.failed `executor_lost` ("the answer was interrupted") in their own language.
   */
  async shutdown(graceMs = 10_000): Promise<void> {
    this.draining = true;
    const deadline = Date.now() + graceMs;
    while (this.active.size && Date.now() < deadline) await sleep(100);
    for (const c of this.active.values()) c.abort(new RunInterrupted());
    // A moment for the stopped runs to record how they ended.
    const recorded = Date.now() + 5000;
    while (this.active.size && Date.now() < recorded) await sleep(50);
  }

  /**
   * End runs whose executor died (no heartbeat for `staleMs`): runs in progress are marked failed
   * (executor_lost); runs cancelled from another instance whose executor never confirmed it are
   * closed as cancelled. Safe on every instance: each run is updated by one of them only.
   */
  async reapStale(staleMs = LOST_AFTER_MS): Promise<number> {
    const rows = await this.sql<{ id: string; status: string; assistant_message_id: string | null; question: string | null; locale: string | null; default_locale: string | null }[]>`
      UPDATE runs SET
        status = CASE WHEN status = 'cancelled' THEN 'cancelled' ELSE 'failed' END,
        error_code = CASE WHEN status = 'cancelled' THEN 'cancelled' ELSE 'executor_lost' END,
        error_message = CASE WHEN status = 'cancelled' THEN error_message ELSE 'run interrupted' END,
        finished_at = now()
      WHERE finished_at IS NULL AND status IN ('queued', 'running', 'cancelled')
        AND coalesce(heartbeat_at, created_at) < now() - make_interval(secs => ${staleMs / 1000})
      RETURNING id, status, assistant_message_id, context->>'locale' AS locale,
        (SELECT content FROM messages WHERE id = user_message_id) AS question,
        (SELECT default_locale FROM widgets WHERE id = widget_id) AS default_locale`;
    // One run at a time, each on its own: a failure leaves the others unaffected. A run left without
    // its final event is still ended for the visitor by its stream (status already set above).
    for (const r of rows) {
      try {
        if (r.assistant_message_id) await this.sql`UPDATE messages SET status = ${r.status === "cancelled" ? "cancelled" : "failed"} WHERE id = ${r.assistant_message_id} AND status = 'streaming'`;
        if (r.status === "cancelled") await this.bus.appendNext(r.id, "run.cancelled", {});
        else await this.bus.appendNext(r.id, "run.failed", { code: "executor_lost", message: lostRunMessage(r.question, r.locale, r.default_locale) });
      } catch (err) {
        this.log.error({ err, run: r.id }, "failed to record a lost run's end");
      }
    }
    return rows.length;
  }

  /** Wait for the widget's answer to a tool.input_required event. */
  private async waitForInput(runId: string, callId: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const deadline = Date.now() + INPUT_TIMEOUT_MS;
    while (!signal.aborted && Date.now() < deadline) {
      const rows = await this.sql<{ data: Record<string, unknown> }[]>`
        SELECT data FROM run_inputs WHERE run_id = ${runId} AND call_id = ${callId}`;
      if (rows[0]) return rows[0].data;
      await new Promise((r) => setTimeout(r, INPUT_POLL_MS));
    }
    if (signal.aborted) throw signal.reason ?? new Error("cancelled");
    return null;
  }

  private async buildTools(
    job: RunJob,
    models: ModelRegistry,
    onSearch: (q: string) => Promise<string>,
    onHandoff: (reason: string) => Promise<string>,
    /** The tool offers a person (the card) instead of handing over (1.0.47). */
    confirm: boolean,
  ): Promise<Map<string, RunTool>> {
    const a = job.assistant;
    const tools = new Map<string, RunTool>();
    if (!models.hasLanguageModel(a.model_alias)) return tools;
    if (a.agentic_search && a.source_ids.length) {
      tools.set(SEARCH_TOOL, {
        def: searchToolDef,
        title: "Searching the knowledge base",
        kind: "builtin",
        confirm: false,
        run: async (input) => ({ content: await onSearch(String(input.query ?? "")), isError: false }),
      });
    }
    if (a.handoff.enabled) {
      tools.set(HANDOFF_TOOL, {
        def: handoffToolFor(confirm),
        title: "Contacting the team",
        kind: "builtin",
        confirm: false,
        run: async (input) => ({ content: await onHandoff(String(input.reason ?? "")), isError: false }),
      });
    }
    if (a.action_ids.length) {
      const actions = (await listActions(this.sql, job.tenantId, a.action_ids)).filter(
        (x) => x.enabled && (!x.require_user || job.subject.kind === "user"),
      );
      if (actions.length) {
        const w = await this.sql<{ identity_secret: string }[]>`SELECT identity_secret FROM widgets WHERE id = ${job.widgetId}`;
        const sealed = w[0]?.identity_secret;
        const signingSecret = sealed ? readSecret(this.opts.secretsKey, sealed, { kind: "widget", id: job.widgetId, tenantId: job.tenantId }, this.log) : null;
        // A secret saved under another SECRET_KEY (logged once): no action is called, as none could be signed.
        const signingUnreadable = Boolean(sealed) && signingSecret === null;
        const caller = {
          subjectId: job.subject.id.replace(/^(user|anon):/, ""),
          subjectKind: job.subject.kind,
          name: job.subject.name,
          email: job.subject.email ?? null,
          groups: job.access.filter((g) => g !== "public" && g !== "users"),
          conversationId: job.conversationId,
        };
        for (const x of actions) {
          if (tools.has(x.name)) continue;
          tools.set(x.name, actionTool(x, { key: this.opts.secretsKey, signingSecret, signingUnreadable, caller, allowPrivate: this.opts.allowPrivateNetworks, log: this.log }));
        }
      }
    }
    if (a.mcp_server_ids.length) {
      const servers = await listMcpServers(this.sql, job.tenantId, a.mcp_server_ids);
      const deps = { sql: this.sql, key: this.opts.secretsKey, allowPrivate: this.opts.allowPrivateNetworks, version: this.opts.version ?? "1", log: this.log };
      for (const t of mcpRunTools(deps, servers, job.subject.kind === "user")) if (!tools.has(t.def.name)) tools.set(t.def.name, t);
    }
    if (a.client_tools) for (const t of job.clientTools ?? []) if (!tools.has(t.name)) tools.set(t.name, clientTool(t));
    return tools;
  }

  private async execute(job: RunJob, controller: AbortController, timings: RunTimings): Promise<void> {
    const { sql, bus } = this;
    const started = Date.now();
    let seq = 0;
    // One append at a time, in call order: streams rely on a run's events committing in sequence.
    // After a failed append (its number may be taken by another writer) nothing more is appended.
    let appending: Promise<unknown> = Promise.resolve();
    let appendFailed: unknown = null;
    const send: SendRunEvent = (type, data) => {
      const n = ++seq;
      const p = appending.then(() => {
        if (appendFailed) throw appendFailed;
        return bus.append(job.runId, n, type, data as never);
      });
      appending = p.catch((err: unknown) => {
        appendFailed ??= err;
      });
      return p;
    };
    const timeout = setTimeout(() => controller.abort(new Error("run timed out")), MAX_RUN_MS);
    const signal = controller.signal;

    // Heartbeat; it also notices a cancel from another instance, and a run ended elsewhere.
    let beating = true;
    const heartbeat = setInterval(() => {
      void sql<{ status: string; finished: boolean }[]>`
        UPDATE runs SET heartbeat_at = now() WHERE id = ${job.runId} RETURNING status, finished_at IS NOT NULL AS finished`
        .then(([r]) => {
          if (!beating) return;
          if (r && !r.finished && r.status === "cancelled") controller.abort(new Error("cancelled"));
          else if (!r || r.finished || (r.status !== "queued" && r.status !== "running")) controller.abort(new RunTakenOver(r?.status ?? "deleted"));
        })
        .catch(() => {});
    }, HEARTBEAT_MS);
    const stopHeartbeat = () => {
      beating = false;
      clearInterval(heartbeat);
    };

    let assistantMsg: MessageRow | null = null;
    /** The answer is stored as complete. */
    let answered = false;
    let text = "";
    /** The passages the answer is given, once found (the same array as `sources` below). */
    let passages: SourcePassage[] = [];
    let deploymentId: string | null = null;
    /** The deployment that answered is the built-in extractive mode (as the router reports it: also its stand-in). */
    let builtin = false;
    const usage = { inputTokens: 0, outputTokens: 0 };
    /** When the run was created (its day in the usage ledger), known once it started. */
    let createdAt: Date | null = null;
    /** The run's tokens are in the usage ledger: written onto the run (its triggers count them), or counted after its deletion. */
    let usageCounted = false;
    let firstTokenMs: number | null = null;
    const toolLog: { name: string; isError: boolean }[] = [];
    const a = job.assistant;
    // The tenant's console-connected models first, then the server's; only the extractive mode when asked.
    const tenantModels = this.models.forTenant(job.tenantId);
    const models = job.extractiveOnly ? tenantModels.extractiveOnly() : tenantModels;
    const language = answerLanguage(job.userMessage.content, job.context?.locale, job.locale);
    const t = messages(language);
    let slot = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    /** Sends the text held back for its source numbers, while it may still go (not after a blocked term). */
    let sendRest: (() => Promise<void>) | null = null;
    // Knowledge search with the reranker's time counted.
    const searchModels = models.reranker ? (Object.create(models, { reranker: { value: timedReranker(models.reranker, timings) } }) as ModelRegistry) : models;

    try {
      // Waiting for a slot keeps the run queued (the heartbeat above keeps it alive).
      const queued = Date.now();
      await this.acquire(signal);
      slot = true;
      timings.queueMs = Date.now() - queued;
      // Paused while the question waited for a place: it ends here, no model is called.
      await this.endIfPaused(job);
      const [run] = await sql<{ status: string; created_at: Date }[]>`
        UPDATE runs SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END, started_at = now(), heartbeat_at = now()
        WHERE id = ${job.runId} RETURNING status, created_at`;
      createdAt = run?.created_at ?? null;
      if (run?.status === "cancelled") controller.abort(new Error("cancelled"));
      else if (run?.status !== "running") controller.abort(new RunTakenOver(run?.status ?? "deleted"));
      signal.throwIfAborted();
      await send("run.started", { modelAlias: a.model_alias });

      const historyRows = await sql<{ role: "user" | "assistant"; content: string; author_name: string | null; attachments: { mediaType: string; name: string | null }[] }[]>`
        SELECT role, CASE WHEN author_name IS NOT NULL THEN '[' || author_name || ', a person on the support team, wrote:] ' || content ELSE content END AS content,
          author_name, attachments
        FROM messages
        WHERE conversation_id = ${job.conversationId} AND id <> ${job.userMessage.id} AND status = 'complete'
        ORDER BY created_at DESC, id DESC LIMIT 40`;
      // For texts written per language (handoff message, refusals): the language of the visitor's latest messages, as for the handoff button.
      const latest = [job.userMessage.content, ...historyRows.filter((r) => r.role === "user").slice(0, 2).map((r) => r.content)];
      const spoken = { language, found: visitorLanguage(latest, job.context?.locale, job.locale).found };
      // What the models see of what people wrote (the visitor, the team): masked when the assistant masks personal data.
      const visitor = visitorText(
        a,
        job.userMessage.content,
        historyRows.reverse().map((r) => ({
          role: r.role,
          // Earlier answers lose their citation markers: the numbers belonged to their own search.
          content: (r.role === "assistant" && !r.author_name ? withoutCitationMarks(r.content) : r.content) + attachedNote(r.attachments ?? []),
          author_name: r.author_name,
        })),
      );
      // Masked turn by turn, before an answer and a team reply that follow each other are merged.
      const history = trimHistory(visitor.history.map(({ role, content }) => ({ role, content })));
      // The question's language for the model, when the question shows one (also repeated after tool results).
      const answerIn = statedLanguage(visitor.question, job.context?.locale, job.locale);
      const aux = auxAlias(models, a.model_alias);
      const helpers = helperModels(models, a.model_alias, aux);
      // Paused meanwhile: no model call goes on to another deployment after one failed (the run ends instead).
      const beforeFailover = () => this.endIfPaused(job);

      // Guardrails: the term list is checked locally; the classifier runs in parallel with retrieval.
      const g = guardrailsOf(a);
      const terms = new TermMatcher(g.blockedTerms);
      const termHit = terms.find(job.userMessage.content) !== null;
      let handedOff = false;
      // Ask the visitor before passing them to a person (1.0.47): the run offers one (handoff.proposed, the card) and
      // the visitor's "yes" asks for them; nothing reaches the team before. Not while they already wait for one: asking
      // again then keeps their place and reminds the team, as without asking first (there is nothing to confirm). That
      // is read here for the prompt and the tool, and decided again on the locked conversation when the run hands over
      // or offers a person: the visitor may have asked (the person button) or stopped waiting meanwhile.
      const askFirst = a.handoff.enabled && handoffOf(a.handoff).confirm!;
      const confirm =
        askFirst && !(await sql`SELECT 1 FROM conversations WHERE tenant_id = ${job.tenantId} AND id = ${job.conversationId} AND ${sql.unsafe(VISITOR_WAITING)}`).length;
      /** The offer of a person this answer makes, with the request's reason (one per answer). */
      const offer: { proposal: { reason: string | null } | null } = { proposal: null };
      const propose = async (reason: string | null): Promise<void> => {
        if (offer.proposal || !assistantMsg) return;
        offer.proposal = { reason };
        // Stored before the client hears of it: "yes" works from the card's first moment, also if the run fails later.
        await recordProposal(sql, { tenantId: job.tenantId, conversationId: job.conversationId, messageId: assistantMsg.id, reason });
        // The card's texts in the visitor's language (a language the server has texts for).
        const card = messages(spoken.language).handoffCard;
        await send("handoff.proposed", { messageId: assistantMsg.id, question: card.question, line: card.line, yes: card.yes, no: card.no, lang: spoken.language });
      };
      const onHandoff = async (reason: string): Promise<string> => {
        const asked = { tenantId: job.tenantId, conversationId: job.conversationId, assistant: a, reason: reason || null, trigger: "assistant" as const, subject: job.subject, context: job.context ?? null, language: spoken };
        // Asking first, nothing reaches the team before «Sì»: an open request on the locked conversation (the visitor
        // waits now, also when they pressed the person button while this answer was written) is only reminded. Without
        // one (none, or it ended meanwhile: cancelled, at the limit, closed) the visitor is offered a person instead.
        const r = askFirst
          ? await requestHandoff({ sql, models, log: this.log, bus: this.bus }, { ...asked, onlyOpen: true })
          : await requestHandoff({ sql, models, log: this.log, bus: this.bus }, asked);
        if (!r) {
          await propose(reason || null);
          return proposalResult(answerIn);
        }
        if (!handedOff) {
          handedOff = true;
          await send("handoff.requested", handoffEventData(r));
        }
        return handoffResult(r, answerIn, handoffForeign(a, spoken, r.message));
      };

      // A message that only asks for a person is handled at once, as the handoff tool would handle it: no safety check,
      // search or model call (see onlyAsksForPerson). Asking first, the visitor is offered a person (the card; no
      // tokens) unless their request is open then (it is reminded), else handed over. Not with a blocked term (refused
      // below), with attachments (a model reads them), or when the card or the handoff message would be in another
      // language than the visitor's (the model writes in theirs). Asking first, the card may be shown, also to a visitor
      // who waited when the run started (when their request ended meanwhile).
      const foreign = (askFirst && spoken.found !== null && languageOf(spoken.found) !== spoken.language) || (!confirm && handoffForeign(a, spoken, handoffMessage(a, spoken)));
      if (!termHit && a.handoff.enabled && !job.userMessage.attachments?.length && onlyAsksForPerson(job.userMessage.content) && !foreign) {
        await this.endIfPaused(job);
        assistantMsg = await this.beginAnswer(job);
        await send("message.started", { messageId: assistantMsg.id });
        await onHandoff(visitor.question.slice(0, 500));
        const answer = toMessage(await finishMessage(sql, job.tenantId, assistantMsg.id, "", [], "complete", null, offer.proposal && { ...offer.proposal, only: true }));
        answered = true;
        // No model was asked (answerMode null): the client's start screen stays as it is.
        await send("message.completed", { message: answer, answerMode: null });
        stopHeartbeat();
        this.finishTimings(job, timings, builtin, firstTokenMs, started);
        // Only the summary written for the team, if any, used tokens (none for an offer). A request for a person is no
        // question without an answer; an offer alone is no answer either (offer_only: Insights leave it out).
        const total = withHelpers(usage, timings);
        const [done] = await sql`
          UPDATE runs SET status = 'completed', finished_at = now(), input_tokens = ${total.inputTokens}, output_tokens = ${total.outputTokens},
            timings = ${sql.json(timings as never)}, unanswered = false
          WHERE id = ${job.runId} AND tenant_id = ${job.tenantId} AND finished_at IS NULL RETURNING id`;
        if (!done) throw new RunTakenOver("finished");
        usageCounted = true;
        await this.endCompleted(job, send, { usage: total, answerMode: null });
        this.logEnd(job, "completed", null, null, timings);
        void emitWebhook(sql, job.tenantId, "message.completed", {
          conversationId: job.conversationId,
          widgetId: job.widgetId,
          assistantId: a.id,
          runId: job.runId,
          subject: job.subject,
          question: { id: job.userMessage.id, content: job.userMessage.content },
          answer,
          tools: [],
          sourceCount: 0,
          deploymentId: null,
          usage: total,
          guardrail: null,
        }).catch((err) => this.log.warn({ err }, "webhook enqueue failed"));
        metrics.runs.inc({ status: "completed", deployment: "none" });
        return;
      }
      const guard = checkQuestion(
        { models: helpers, log: this.log },
        { alias: aux, question: visitor.question, previous: [...history].reverse().find((t) => t.role === "user")?.content, guardrails: g, terms, signal, language, own: { assistant: a, visitor: spoken }, beforeFailover },
      );
      guard.catch(() => {}); // awaited below; this only avoids an unhandled rejection if the run ends first (e.g. paused)

      // Playbooks the model may open, loaded while retrieval runs.
      const playbooksLoad =
        a.playbook_ids.length && models.hasLanguageModel(a.model_alias)
          ? listPlaybooks(sql, job.tenantId, a.playbook_ids)
              .then((rows) => rows.filter((r) => r.enabled))
              .catch((err: unknown) => {
                this.log.warn({ err, runId: job.runId }, "could not load playbooks");
                return [];
              })
          : null;
      // Images attached to this question, loaded while retrieval runs.
      const attached = (job.userMessage.attachments ?? []).filter((x) => isImage(x.mediaType));
      const imagesLoad = attached.length ? loadImages(sql, job.tenantId, job.userMessage.id, attached.map((x) => x.id)) : null;
      imagesLoad?.catch(() => {}); // awaited below; this only avoids an unhandled rejection if the question is refused first
      // Text of the files shared in this conversation, so later questions can still refer to them.
      const filesLoad = loadFileTexts(sql, job.tenantId, job.conversationId, job.userMessage.id).catch((err: unknown) => {
        this.log.warn({ err, runId: job.runId }, "could not load attached files");
        return [];
      });
      // Long-term memory (signed-in users only), loaded while retrieval runs.
      const memoryRows =
        a.memory && job.subject.kind === "user" && models.hasLanguageModel(a.model_alias)
          ? Promise.all([listMemories(sql, job.tenantId, job.subject.id), touchMemories(sql, job.tenantId, job.subject.id)]).then(([rows]) => rows).catch((err: unknown) => {
              this.log.warn({ err, runId: job.runId }, "could not load memories");
              return [];
            })
          : null;

      const query = a.source_ids.length && !termHit
        ? await timeInto(timings, "rewriteMs", () => contextualQuery(helpers, { alias: aux, question: visitor.question, history, useModel: a.query_rewrite, signal, beforeFailover }))
        : visitor.question;
      // Paused meanwhile (e.g. while the question was rewritten): the search (its embedding model) is not started.
      if (a.source_ids.length && !termHit) await this.endIfPaused(job);
      const retrieveWith = (m: SearchModels, q: string, exclude: string[] = []) =>
        withSpan("retrieval", { attributes: { "m_ai_a.source_count": a.source_ids.length } }, async (span) => {
          const r = await retrieve(sql, m, this.log, { tenantId: job.tenantId, sourceIds: a.source_ids, access: job.access, query: q, exclude });
          span.setAttribute("m_ai_a.passages", r.length);
          return r;
        });
      const retrieveFor = (q: string, exclude: string[] = []) => timeInto(timings, "retrievalMs", () => retrieveWith(searchModels.searchFor(a.model_alias), q, exclude));
      // A short follow-up is searched with the previous question too, by its words only (no model called).
      const turn =
        a.source_ids.length && !termHit
          ? await timeInto(timings, "retrievalMs", () =>
              turnPassages((q) => retrieveWith(searchModels.searchFor(a.model_alias), q), (q) => retrieveWith({ embeddings: null }, q), { query, question: visitor.question, history, log: this.log }),
            )
          : null;
      const sources: SourcePassage[] = turn?.sources ?? [];
      /** What the search looked for, as shown with the run: both texts when the previous question was searched too. */
      const searched = turn?.also ? `${query} | ${turn.also}` : query;
      passages = sources;
      const blocked: GuardrailVerdict | null = await guard;
      if (blocked) {
        sources.length = 0;
        await sql`UPDATE runs SET retrieval_query = ${searched}, source_count = 0, guardrail = ${blocked.kind}, guardrail_detail = ${blocked.detail} WHERE id = ${job.runId}`;
      } else {
        await sql`UPDATE runs SET retrieval_query = ${searched}, source_count = ${sources.length} WHERE id = ${job.runId}`;
        await send("retrieval.completed", { sources: sources.map(toCitation) });
      }

      const now = { date: new Date(), timeZone: answerTimeZone(styleOf(a).timeZone, job.context?.timeZone) };
      const search = knowledgeSearch(sources, retrieveFor, { now });
      const onSearch = async (q: string): Promise<string> => {
        const { text: found, fresh } = await search(q);
        if (fresh.length) {
          await send("retrieval.completed", { sources: sources.map(toCitation) });
          await sql`UPDATE runs SET source_count = ${sources.length} WHERE id = ${job.runId}`;
        }
        return withAnswerLanguage(found, answerIn);
      };
      const tools = blocked ? new Map<string, RunTool>() : await this.buildTools(job, models, onSearch, onHandoff, confirm);
      const playbooks = playbooksLoad && !blocked ? await playbooksLoad : [];
      if (playbooks.length && !tools.has(PLAYBOOK_TOOL)) {
        tools.set(PLAYBOOK_TOOL, {
          def: playbookToolDef(playbooks),
          title: "Reading the playbook",
          kind: "builtin",
          confirm: false,
          run: async (input) => {
            const r = openPlaybook(playbooks, String(input.name ?? ""));
            return { ...r, content: withAnswerLanguage(r.content, answerIn) };
          },
        });
      }
      let memory: ModelText[] | undefined;
      if (memoryRows && !blocked) {
        const mem = memorySession(sql, { tenantId: job.tenantId, subjectId: job.subject.id, conversationId: job.conversationId, redact: a.redact_pii, rows: await memoryRows });
        memory = mem.facts;
        for (const t of mem.tools) if (!tools.has(t.def.name)) tools.set(t.def.name, t);
      }

      // Loaded meanwhile; awaited here, so the check below comes right before the answer begins.
      const filesBudget = filesCharBudget(models.contextTokens(a.model_alias));
      const files = blocked ? undefined : filesForModel(a, await filesLoad, filesBudget);
      const images = imagesLoad && !blocked ? await imagesLoad : undefined;
      // Paused while the question was prepared (its search, the guardrail check): the model is not called, no answer begun.
      await this.endIfPaused(job);
      assistantMsg = await this.beginAnswer(job);
      await send("message.started", { messageId: assistantMsg.id });

      const page = pageForModel(a, job.context);
      // Also with masking off now, text masked earlier (stored messages, memory, files) can hold placeholders:
      // the model is told what they are and tool arguments are checked for them.
      const placeholders = placeholdersGiven(visitor.masked, { history, memory, files, page });
      const system = buildSystemPrompt({
        assistantName: a.name,
        instructions: a.instructions,
        groundedOnly: a.grounded_only,
        tools: tools.size
          ? { search: tools.has(SEARCH_TOOL), handoff: tools.has(HANDOFF_TOOL), actions: [...tools.values()].some((t) => t.kind !== "builtin") }
          : undefined,
        handoffConfirm: confirm,
        memory: memory !== undefined,
        style: styleOf(a),
        playbooks,
        masked: placeholders,
      });
      const transcript: ChatTurn[] = [
        ...history,
        {
          role: "user",
          content: buildUserTurn({
            question: visitor.question,
            sources,
            context: page,
            memory,
            images: attached.length,
            files,
            filesBudget,
            now,
            answerIn,
          }),
          ...(images ? { images } : {}),
        },
      ];

      let pending = "";
      let lastFlush = 0;
      /** When the first piece of text was sent. */
      let firstFlush = 0;
      const messageId = assistantMsg.id;
      // Sent with the source numbers it will be stored with (one per page), so the numbers shown do not change at the end.
      // Read again from each step: the answer stored is the text after the last tool call.
      let marks = streamedMarks(() => cited ?? sources);
      /** `all`: also a tail whose numbers can still change (the step or the answer ends). */
      const flush = async (all = false) => {
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = null;
        const chunk = marks.take(pending, all);
        pending = "";
        if (!chunk) return;
        lastFlush = Date.now();
        firstFlush ||= lastFlush;
        await send("message.delta", { messageId, text: chunk });
      };
      sendRest = () => flush(true);
      const push = async (t: string) => {
        firstTokenMs ??= Date.now() - started;
        text += t;
        pending += t;
        // The first piece goes out at once (lastFlush = 0); text that waits is sent by a timer if no more comes.
        const waited = Date.now() - lastFlush;
        const every = firstFlush && Date.now() - firstFlush >= FLUSH_FAST_FOR_MS ? FLUSH_LATER_MS : FLUSH_MS;
        if (pending.length >= FLUSH_CHARS || waited >= every) await flush();
        else flushTimer ??= setTimeout(() => void flush().catch(() => {}), every - waited);
      };

      let refused = false;
      // The extractive mode (no language model, budget used up, or a fallback) cannot call the handoff tool:
      // a visitor who asks for a person gets one.
      const wantsPerson = !blocked && a.handoff.enabled && asksForPerson(job.userMessage.content);
      let quotedHandoff = false;
      /** The passages an answer that only quotes cites, when it says (a copy may stand in for a passage). */
      let cited: SourcePassage[] | null = null;
      const watch = new AnswerWatch(terms);
      let answerTerm: string | null = null;
      /** Where the text after the last tool call starts: what the model wrote before calling a tool is not the answer. */
      let answerStart = 0;
      for (let step = 0; step < MAX_TOOL_STEPS && !blocked && !answerTerm; step++) {
        const lastStep = step === MAX_TOOL_STEPS - 1;
        let stepText = "";
        const calls: ToolCall[] = [];
        let raw: { provider: string; content: unknown } | undefined;
        const sep = text && !text.endsWith("\n") ? "\n\n" : "";
        let sepSent = false;
        for await (const { deploymentId: dep, builtin: quotes, chunk } of models.stream(a.model_alias, {
          system,
          messages: transcript,
          question: visitor.question,
          sources,
          ...quoteSettingsOf(styleOf(a), models),
          // The previous question's words too when they were searched with a question as written: passages about its topic fit.
          quotesQuery: quotesQueryOf(turn, query, visitor.question),
          maxOutputTokens: ANSWER_MAX_OUTPUT_TOKENS,
          signal,
          language,
          ...(tools.size && !lastStep ? { tools: [...tools.values()].map((t) => t.def) } : {}),
          beforeFailover,
          // A call that ends early (stopped, deleted, cut off, failed over) still used tokens: they count.
          onPartialUsage: (u) => {
            usage.inputTokens += u.inputTokens;
            usage.outputTokens += u.outputTokens;
          },
        })) {
          deploymentId = dep;
          builtin = quotes;
          if (wantsPerson && quotes) {
            quotedHandoff = true;
            break;
          }
          if (chunk.type === "text") {
            const piece = (!sepSent && sep ? sep : "") + chunk.text;
            // Check before sending, so a blocked term in this chunk never reaches the visitor.
            if (g.checkAnswers && (answerTerm = watch.push(piece))) {
              // Nor what was held back before it.
              sendRest = null;
              break;
            }
            sepSent = true;
            stepText += chunk.text;
            await push(piece);
          } else if (chunk.type === "usage") {
            usage.inputTokens += chunk.inputTokens;
            usage.outputTokens += chunk.outputTokens;
          } else if (chunk.type === "refusal") {
            refused = true;
          } else if (chunk.type === "tool_call") {
            calls.push(chunk.call);
          } else if (chunk.type === "raw") {
            raw = { provider: chunk.provider, content: chunk.content };
          } else if (chunk.type === "sources") {
            cited = chunk.sources;
          }
        }
        if (!calls.length || refused || answerTerm) break;
        await flush(true);
        marks = streamedMarks(() => cited ?? sources);
        transcript.push({ role: "assistant", content: stepText, toolCalls: calls, ...(raw ? { raw } : {}) });
        const results: ToolResult[] = [];
        for (const call of calls) {
          const r = await this.runTool(job, tools, call, signal, send, placeholders);
          toolLog.push({ name: call.name, isError: r.isError });
          results.push({ callId: call.id, name: call.name, content: r.content, isError: r.isError });
        }
        transcript.push({ role: "tool", results });
        answerStart = text.length;
        // Paused meanwhile (e.g. while a page tool ran): the model is not called again.
        await this.endIfPaused(job);
      }
      // "Let me look that up." before a search reads oddly in the saved answer; keep it only
      // when nothing followed the tool call (e.g. a handoff after the answer).
      if (answerStart && !answerTerm && text.slice(answerStart).trim()) text = text.slice(answerStart).replace(/^\s+/, "");
      if (quotedHandoff) await onHandoff(visitor.question.slice(0, 500));
      if (blocked) await push(blocked.message);
      else if (answerTerm) {
        // Text already streamed is replaced: message.completed carries the final content.
        pending = "";
        text = ownVersion(a, "refusalMessage", spoken) ?? localizedDefault(g.refusalMessage, language, "guardrailRefusal");
        sources.length = 0;
        await sql`UPDATE runs SET guardrail = 'answer_term', guardrail_detail = ${answerTerm} WHERE id = ${job.runId}`;
        metrics.guardrails.inc({ result: "blocked", rule: "answer_term" });
      } else if (refused && !text.trim()) await push(t.refusal);
      // Stopped by a blocked term: nothing more of the text goes out.
      await flush(!answerTerm);
      const guardrail = blocked ? { kind: blocked.kind, detail: blocked.detail } : answerTerm ? { kind: "answer_term" as const, detail: answerTerm } : null;

      // Refusals cite nothing, even when the model numbered sources in them. Stored, sent and shown with loose numbers
      // as markers and without markers that name no citation (message.completed replaces the streamed text).
      const cleaned = citedAnswer(text, cited ?? sources, !(refused || guardrail));
      text = cleaned.text;
      const citations = cleaned.citations;
      if (toolLog.length) await sql`UPDATE messages SET tool_calls = ${sql.json(toolLog)} WHERE id = ${assistantMsg.id}`;
      // Stored with the answer: it only quotes the sources, and why.
      const why = quotedHandoff ? "none" : extractiveReason(job, builtin);
      const mode = why === "none" ? null : why === "budget" ? "quotes_budget" : "quotes_fallback";
      // Quotes that found no passage fitting the question: counted as unanswered, like a search that found
      // nothing (stored with the run's completion below, so a run that does not complete is not counted).
      const noFit = !!mode && !citations.length && sources.length > 0;
      if (noFit) sources.length = 0;
      // Whether Insights counts it as a question without an answer (stored with the run's completion below).
      // An offer of a person with no text is no answer: neither a question without one (offer_only, with the answer).
      const proposalOnly = !!offer.proposal && !text.trim();
      const unanswered = !proposalOnly && unansweredAnswer({
        passages: sources.length,
        earlier: Math.min(turn?.earlierOnly ?? 0, sources.length),
        cited: citations.length,
        guardrail: !!guardrail,
        refused,
        grounded: a.grounded_only,
        searched: toolLog.some((x) => x.name === SEARCH_TOOL),
        otherMaterial: toolLog.some((x) => x.name !== SEARCH_TOOL && x.name !== HANDOFF_TOOL) || !!files?.length || attached.length > 0 || !!memory?.length,
      });
      const finished = await finishMessage(sql, job.tenantId, assistantMsg.id, text, citations, "complete", mode, offer.proposal && { ...offer.proposal, only: proposalOnly });
      // From here the conversation takes new questions (see the run_active check); this run only adds suggestions.
      answered = true;
      const answer = toMessage(finished);
      // How answers are written now, for the client: null when no model was asked (refused before), also while only
      // quotes answer (e.g. the daily budget used up).
      const answerMode = !deploymentId ? null : job.extractiveOnly || builtin ? "quotes" : "model";
      await send("message.completed", { message: answer, answerMode });

      // Paused while the answer was written: it stays complete, and no model is asked for follow-up questions.
      if (a.follow_ups && !refused && !handedOff && !offer.proposal && !guardrail && !(await widgetPausedNow(sql, job.tenantId, job.widgetId))) {
        // Paused while they are asked for: none (the answer stays complete, the run completes).
        const suggestions = await suggestFollowUps(helpers, { alias: aux, question: visitor.question, answer: text, sources, signal, beforeFailover }).catch((err: unknown) => {
          if (err instanceof WidgetPaused) return [];
          throw err;
        });
        if (suggestions.length) {
          await sql`UPDATE messages SET suggestions = ${sql.json(suggestions)} WHERE id = ${assistantMsg.id}`;
          await send("message.suggestions", { messageId: assistantMsg.id, suggestions });
        }
      }

      stopHeartbeat();
      this.finishTimings(job, timings, builtin, firstTokenMs, started);
      // Every model call of the run counts: the answer and its helper calls (budget, usage, cost).
      const total = withHelpers(usage, timings);
      // Unless another instance already ended the run (then it wrote the final event).
      const [done] = await sql`
        UPDATE runs SET status = 'completed', finished_at = now(), deployment_id = ${deploymentId},
          input_tokens = ${total.inputTokens}, output_tokens = ${total.outputTokens}, first_token_ms = ${firstTokenMs},
          timings = ${sql.json(timings as never)}, unanswered = ${unanswered}${noFit ? sql`, source_count = 0` : sql``}
        WHERE id = ${job.runId} AND tenant_id = ${job.tenantId} AND finished_at IS NULL RETURNING id`;
      if (!done) throw new RunTakenOver("finished");
      usageCounted = true;
      await this.endCompleted(job, send, { usage: total, answerMode });
      this.logEnd(job, "completed", null, deploymentId, timings);
      void emitWebhook(sql, job.tenantId, "message.completed", {
        conversationId: job.conversationId,
        widgetId: job.widgetId,
        assistantId: a.id,
        runId: job.runId,
        subject: job.subject,
        question: { id: job.userMessage.id, content: job.userMessage.content },
        answer,
        tools: toolLog,
        sourceCount: sources.length,
        deploymentId,
        usage: total,
        guardrail,
      }).catch((err) => this.log.warn({ err }, "webhook enqueue failed"));
      if (guardrail) {
        void emitWebhook(sql, job.tenantId, "guardrail.triggered", {
          conversationId: job.conversationId,
          widgetId: job.widgetId,
          assistantId: a.id,
          runId: job.runId,
          subject: job.subject,
          rule: guardrail.kind,
          detail: guardrail.detail,
          question: { id: job.userMessage.id, content: job.userMessage.content },
        }).catch((err) => this.log.warn({ err }, "webhook enqueue failed"));
      }
      metrics.runs.inc({ status: "completed", deployment: deploymentId ?? "none" });
      metrics.tokens.inc({ direction: "input", deployment: deploymentId ?? "none" }, usage.inputTokens);
      metrics.tokens.inc({ direction: "output", deployment: deploymentId ?? "none" }, usage.outputTokens);
      if (firstTokenMs !== null) metrics.ttft.observe(firstTokenMs, { deployment: deploymentId ?? "none" });
    } catch (err) {
      stopHeartbeat();
      if (flushTimer) clearTimeout(flushTimer);
      this.finishTimings(job, timings, builtin, firstTokenMs, started);
      let takenOver = err instanceof RunTakenOver ? err : signal.aborted && signal.reason instanceof RunTakenOver ? signal.reason : null;
      // Cut off by a pause: an administrator's act, so stopped (cancelled, with its own code), not failed.
      const paused = !takenOver && err instanceof WidgetPaused;
      const cancelled = paused || (!takenOver && signal.aborted && String(signal.reason?.message) === "cancelled");
      const status = cancelled ? "cancelled" : "failed";
      if (!takenOver) {
        // Stable codes for clients that show their own text; the message is in the run's language.
        const interrupted = signal.aborted && signal.reason instanceof RunInterrupted;
        const failure: FailureCode = interrupted
          ? "executor_lost"
          : err instanceof ModelError
            ? "model_error"
            : signal.aborted
              ? "timeout"
              : "internal_error";
        const code = paused ? "widget_paused" : cancelled ? "cancelled" : failure;
        try {
          // Only while no other instance ended the run (e.g. marked it lost after a database stall).
          const total = withHelpers(usage, timings);
          const [ended] = await sql`
            UPDATE runs SET status = ${status}, finished_at = now(), error_code = ${code},
              error_message = ${(err as Error).message?.slice(0, 1000) ?? null}, deployment_id = ${deploymentId},
              input_tokens = ${total.inputTokens}, output_tokens = ${total.outputTokens}, first_token_ms = ${firstTokenMs},
              timings = ${sql.json(timings as never)}
            WHERE id = ${job.runId} AND finished_at IS NULL RETURNING id`;
          if (ended) {
            usageCounted = true;
            this.logEnd(job, status, code, deploymentId, timings, cancelled ? undefined : err);
            // The text held back for its numbers goes out first: the widget keeps what is stored.
            if (assistantMsg && !answered) await sendRest?.().catch(() => {});
            // A complete answer stays as it is (the run ended while adding suggestions).
            // Stored without citations, so without their markers too.
            if (assistantMsg && !answered) await finishMessage(sql, job.tenantId, assistantMsg.id, citedAnswer(text, passages, false).text, [], cancelled ? "cancelled" : "failed");
            // After the run's real last event, whatever failed before.
            await appending;
            if (cancelled) await bus.appendNext(job.runId, "run.cancelled", paused ? { reason: "widget_paused", message: t.paused } : {});
            else await bus.appendNext(job.runId, "run.failed", { code, message: t.failed[failure] });
          } else {
            takenOver = new RunTakenOver("finished");
          }
        } catch (inner) {
          this.logEnd(job, status, code, deploymentId, timings, err);
          this.log.error({ err: inner, run: job.runId }, "failed to record run failure");
        }
      }
      // Another instance ended this run and wrote its last event: nothing more is written.
      if (takenOver) this.logEnd(job, "failed", "taken_over", deploymentId, timings, err);
      // Deleted with its conversation while it ran: its tokens still count (daily budget, usage).
      if (!usageCounted && createdAt) await this.countDeletedRun(job, createdAt, withHelpers(usage, timings));
      metrics.runs.inc({ status, deployment: deploymentId ?? "none" });
    } finally {
      if (slot) this.releaseSlot();
      stopHeartbeat();
      if (flushTimer) clearTimeout(flushTimer);
      clearTimeout(timeout);
      metrics.duration.observe(Date.now() - started);
    }
  }

  /** The answer's message, created and linked together, only while the run is not ended: the reaper then sees the message, or none exists. */
  private beginAnswer(job: RunJob): Promise<MessageRow> {
    return this.sql.begin(async (tx) => {
      const m = await insertMessage(tx, {
        tenantId: job.tenantId,
        conversationId: job.conversationId,
        role: "assistant",
        content: "",
        status: "streaming",
        runId: job.runId,
      });
      const [linked] = await tx`UPDATE runs SET assistant_message_id = ${m.id} WHERE id = ${job.runId} AND finished_at IS NULL RETURNING id`;
      if (!linked) throw new RunTakenOver("finished");
      return m;
    });
  }

  /** The run is stored as completed: its final event must follow, so a failed append is tried once more. */
  private async endCompleted(job: RunJob, send: SendRunEvent, data: { usage: { inputTokens: number; outputTokens: number }; answerMode: "quotes" | "model" | null }): Promise<void> {
    try {
      await send("run.completed", data);
    } catch (err) {
      this.log.warn({ err, run: job.runId }, "run.completed append failed; retrying");
      try {
        await this.bus.appendNext(job.runId, "run.completed", data);
      } catch (again) {
        // The run's streams still end it (they see the run ended without a final event).
        this.log.error({ err: again, run: job.runId }, "failed to record run.completed");
      }
    }
  }

  /**
   * Ends the run (WidgetPaused) when its widget is paused now, read on the database whatever caches say. Called before
   * each model call and each tool, and before a model call goes on to another deployment (beforeFailover): once a pause
   * has returned, nothing new starts.
   */
  private async endIfPaused(job: RunJob): Promise<void> {
    if (await widgetPausedNow(this.sql, job.tenantId, job.widgetId)) throw new WidgetPaused();
  }

  /** Adds a deleted run's tokens to the usage ledger (nothing when the run is still stored: then it was ended elsewhere). */
  private async countDeletedRun(job: RunJob, createdAt: Date, total: { inputTokens: number; outputTokens: number }): Promise<void> {
    try {
      await addUsageOfDeletedRun(this.sql, { runId: job.runId, tenantId: job.tenantId, widgetId: job.widgetId, createdAt, ...total });
    } catch (err) {
      this.log.error({ err, run: job.runId }, "failed to count a deleted run's tokens");
    }
  }

  /** Fill in what is known when the run ends: first token, total, and why the extractive mode answered. */
  private finishTimings(job: RunJob, timings: RunTimings, builtin: boolean, firstTokenMs: number | null, started: number): void {
    timings.firstTokenMs = firstTokenMs;
    timings.totalMs = Date.now() - started;
    timings.extractive = extractiveReason(job, builtin);
  }

  /** One line per run when it ends: how it ended, with which model, and where the time went. */
  private logEnd(job: RunJob, status: string, code: string | null, deploymentId: string | null, timings: RunTimings, err?: unknown): void {
    const error = err === undefined ? undefined : maskSecrets((err as Error)?.message ?? String(err));
    const detail = err instanceof ModelError ? err.detail : undefined;
    const line = {
      requestId: job.requestId ?? null,
      tenantId: job.tenantId,
      runId: job.runId,
      status,
      code,
      modelAlias: job.assistant.model_alias,
      model: deploymentId,
      timings,
      ...(error ? { error } : {}),
      ...(detail ? { detail } : {}),
    };
    if (status === "failed") this.log.warn(line, "run ended");
    else this.log.info(line, "run ended");
  }

  /** Validate, confirm or delegate, run, and report one tool call. */
  private async runTool(
    job: RunJob,
    tools: Map<string, RunTool>,
    call: ToolCall,
    signal: AbortSignal,
    send: SendRunEvent,
    /** Text given to the model may hold placeholders (see placeholdersGiven): tool arguments are checked for them. */
    placeholders: boolean,
  ): Promise<{ content: string; isError: boolean }> {
    const tool = tools.get(call.name);
    if (!tool) return { content: `Unknown tool "${call.name}".`, isError: true };
    const invalid = validateArguments(tool.def.parameters, call.input);
    if (invalid) return { content: `Invalid arguments: ${invalid}`, isError: true };
    // With masking on, a masked detail never reaches an action, MCP server or the page.
    const refusal = maskedArgumentRefusal(tool, call.input, placeholders);
    if (refusal) {
      metrics.tools.inc({ tool: tool.kind === "action" || tool.kind === "mcp" ? tool.kind : call.name, status: "error" });
      return refusal;
    }
    // Tool-call ids come from the model provider; namespace them for the public API.
    const callId = `call_${call.id.replace(/[^A-Za-z0-9_-]/g, "").slice(-40) || newId("call")}`;
    // Paused: no tool starts (a search, an action, a page tool), and nobody is asked to confirm one.
    await this.endIfPaused(job);

    if (tool.kind === "client" || tool.confirm) {
      const kind = tool.kind === "client" ? "client" : "confirmation";
      await send("tool.input_required", {
        callId,
        name: call.name,
        title: tool.title,
        kind,
        input: call.input,
        timeoutMs: INPUT_TIMEOUT_MS,
      });
      const answer = await this.waitForInput(job.runId, callId, signal);
      if (!answer) {
        await send("tool.completed", { callId, name: call.name, isError: true });
        return {
          content: kind === "client" ? "The page did not respond (the visitor may have left)." : "The user did not confirm the action in time; it was not performed.",
          isError: true,
        };
      }
      if (kind === "client") {
        const isError = answer.isError === true;
        await send("tool.completed", { callId, name: call.name, isError });
        // The page runs in the visitor's browser: what it returns (a form they filled in, say) is masked like their messages.
        return { content: forModel(job.assistant, stringifyOutput(answer.output)) || (isError ? "error" : "(no content)"), isError };
      }
      if (answer.approved !== true) {
        await send("tool.completed", { callId, name: call.name, isError: false });
        return { content: "The user declined this action. It was not performed. Ask how else you can help.", isError: false };
      }
      // Approved after a pause: the action is not performed.
      await this.endIfPaused(job);
    } else {
      await send("tool.started", { callId, name: call.name, title: tool.title });
    }
    let out: { content: string; isError: boolean };
    try {
      out = await withSpan(
        `execute_tool ${call.name}`,
        { attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": call.name, "gen_ai.tool.call.id": callId, "gen_ai.tool.type": tool.kind } },
        async (span) => {
          const r = await tool.run!(call.input, signal);
          if (r.isError) span.setAttribute("error.type", "tool_error");
          return r;
        },
      );
    } catch (err) {
      if (signal.aborted) throw err;
      out = { content: `Tool failed: ${(err as Error).message}`, isError: true };
    }
    metrics.tools.inc({ tool: tool.kind === "action" || tool.kind === "mcp" ? tool.kind : call.name, status: out.isError ? "error" : "ok" });
    await send("tool.completed", { callId, name: call.name, isError: out.isError });
    return out;
  }
}
