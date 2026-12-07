/**
 * The readiness check of a widget: one list of checks, each with a stable id, a severity and, when it
 * concerns only some audiences or sectors, tags. A new check is one entry in CHECKS (and its words in the
 * console and docs/operations.md). Checks read a snapshot (ReadinessContext) and never call a model.
 *
 * Manual checks are decided by a person only: they stay open until an admin confirms them, and the
 * confirmation records who and when. Confirmable checks are computed, but an admin may accept the open
 * state as intended (for example answers with quotes only).
 */
import { marksOutput, type ModelAvailability, type ReadinessConfirmation, type ReadinessItem, type ReadinessSeverity } from "@embed-assistant/protocol";

export interface ReadinessSource {
  id: string;
  name: string;
  status: string;
  lastIngestedAt: Date | null;
}

/** A model connected in the console that may answer the assistant. */
export interface ReadinessConnection {
  id: string;
  name: string;
  model: string;
  enabled: boolean;
  availableUntil: string | null;
  availability: ModelAvailability;
  daysLeft: number | null;
  /** When what answers through it last changed (models/connections.ts modelChanged). */
  modelChangedAt: Date | null;
}

/** A language model that may write the assistant's answers, in the order they are tried (models/registry.ts writers). */
export interface ReadinessWriter {
  id: string;
  /** The connection's name, or the model of a deployment in the server's configuration. */
  name: string;
  /** Connected in the console (fixed under AI models), otherwise in the server's configuration. */
  connected: boolean;
  /** How it marks its answers as AI-generated (OUTPUT_MARKINGS), as stated; null = not stated. */
  marking: string | null;
}

export interface ReadinessSuite {
  id: string;
  name: string;
  caseCount: number;
  /**
   * The latest run of the suite on this assistant's current configuration (not a pinned version), with the
   * model alias the assistant had at that run (null when its version is no longer known).
   */
  lastRun: { status: string; total: number; passed: number; createdAt: Date; modelAlias: string | null } | null;
}

/** What the checks read about one widget. */
export interface ReadinessContext {
  widget: { id: string; allowedOrigins: string[]; privacyUrl: string | null };
  assistant: {
    id: string;
    modelAlias: string;
    disclaimer: string | null;
    sourceIds: string[];
    groundedOnly: boolean;
    handoff: { enabled: boolean; url: string | null };
    moderation: boolean;
    promptInjection: boolean;
    redactPii: boolean;
  };
  /** The template the assistant was created from, if it still exists. */
  template: { id: string; moderation?: boolean; promptInjection?: boolean; redactPii?: boolean } | null;
  /** Audience and sector tags that apply (the template's). */
  tags: Set<string>;
  /** Conversations are deleted after this many days; null = kept forever. */
  retentionDays: number | null;
  /** The assistant's knowledge sources. */
  sources: ReadinessSource[];
  /** A language model answers the assistant's alias now (otherwise quotes only). */
  languageModel: boolean;
  /** The language models that may write its answers, first one first (empty with quotes only). */
  writers: ReadinessWriter[];
  /** The console connections among them. */
  connections: ReadinessConnection[];
  /** The longest answer a model may write to a visitor, in tokens (ANSWER_MAX_OUTPUT_TOKENS). */
  answerMaxTokens: number;
  /** Quality-test suites of the assistant. */
  suites: ReadinessSuite[];
  /** Who can take over a conversation: console users who may reply, and webhooks that get `handoff.requested`. */
  operators: number;
  handoffWebhooks: number;
  /** READINESS_EVAL_PASS_PERCENT. */
  evalPassPercent: number;
}

export interface CheckResult {
  state: "ok" | "todo";
  reason?: string | null;
  params?: Record<string, unknown>;
  /** Raises or lowers the check's severity for this result (an end date already passed is blocking). */
  severity?: ReadinessSeverity;
  /** The item to open on the fix page. */
  fixId?: string | null;
}

export interface CheckDef {
  id: string;
  severity: ReadinessSeverity;
  /** Applies only when one of these tags applies (an audience or a sector); absent = always. */
  tags?: string[];
  /** Decided by a person: no evaluate, open until confirmed. */
  manual?: boolean;
  /** An open result an admin may accept as intended. */
  confirmable?: boolean;
  /** What one confirmation covers. */
  scope?: "widget" | "tenant";
  /** Console page where it is fixed (`#/<page>`). */
  page: string;
  /** The item opened on that page by default. */
  fixId?: (ctx: ReadinessContext) => string | null;
  /** Whether the check concerns this widget at all (beyond its tags). */
  applies?: (ctx: ReadinessContext) => boolean;
  evaluate?: (ctx: ReadinessContext) => CheckResult;
}

const ok = (reason: string | null = null, params: Record<string, unknown> = {}): CheckResult => ({ state: "ok", reason, params });
const todo = (reason: string, params: Record<string, unknown> = {}, extra: Partial<CheckResult> = {}): CheckResult => ({ state: "todo", reason, params, ...extra });

const widgetId = (ctx: ReadinessContext) => ctx.widget.id;
const assistantId = (ctx: ReadinessContext) => ctx.assistant.id;

/**
 * Words that tell a visitor the text comes from AI or an automated assistant, in common languages. A notice
 * without them may still say so: an admin then confirms it.
 */
const SAYS_AI = /(^|[^\p{L}])(ai|a\.i\.|ia|i\.a\.|ki)($|[^\p{L}])|artificial|artificiel|artificiale|künstlich|automat|chatbot|virtual assistant|assistente virtuale|人工智能|自动/iu;

/** Safeguards a template turns on, by the name the console shows. */
const SAFEGUARDS = ["moderation", "promptInjection", "redactPii"] as const;

/**
 * AI Act art. 50(2) and the Code of Practice on marking (measure 1.1): generated text longer than this many
 * tokens needs a machine-readable mark. A legal threshold, not a setting.
 */
export const MARKING_FROM_TOKENS = 200;

/** The checks, in the order they are shown. Add new ones here. */
export const CHECKS: CheckDef[] = [
  {
    id: "allowed_websites",
    severity: "blocking",
    page: "widgets",
    fixId: widgetId,
    evaluate: (ctx) => {
      const origins = ctx.widget.allowedOrigins;
      if (!origins.length) return todo("none");
      if (origins.includes("*")) return todo("any_site");
      return ok(null, { count: origins.length });
    },
  },
  {
    id: "model",
    severity: "blocking",
    confirmable: true,
    page: "models",
    evaluate: (ctx) => (ctx.languageModel ? ok() : todo("quotes_only", { alias: ctx.assistant.modelAlias })),
  },
  {
    id: "privacy_notice",
    severity: "blocking",
    page: "widgets",
    fixId: widgetId,
    evaluate: (ctx) => (ctx.widget.privacyUrl ? ok(null, { url: ctx.widget.privacyUrl }) : todo("missing")),
  },
  {
    id: "ai_disclosure",
    severity: "blocking",
    confirmable: true,
    page: "assistants",
    fixId: assistantId,
    evaluate: (ctx) => {
      const text = ctx.assistant.disclaimer?.trim();
      // Empty: the widget shows its own notice, which says so in the visitor's language.
      if (!text) return ok("builtin");
      if (SAYS_AI.test(text)) return ok("says_ai");
      return todo("custom_text", { text });
    },
  },
  {
    id: "sources",
    severity: "blocking",
    page: "knowledge",
    evaluate: (ctx) => {
      if (!ctx.sources.length) return ctx.assistant.groundedOnly ? todo("none") : ok("none_needed");
      const failed = ctx.sources.filter((x) => x.status === "failed");
      if (failed.length) return todo("failed", { sources: failed.map((x) => x.name) });
      const never = ctx.sources.filter((x) => !x.lastIngestedAt && x.status !== "succeeded");
      if (never.length) return todo("not_synced", { sources: never.map((x) => x.name) });
      return ok(null, { count: ctx.sources.length });
    },
  },
  {
    id: "retention",
    severity: "blocking",
    page: "settings",
    evaluate: (ctx) => (ctx.retentionDays ? ok(null, { days: ctx.retentionDays }) : todo("forever")),
  },
  {
    id: "safeguards",
    severity: "blocking",
    page: "assistants",
    fixId: assistantId,
    applies: (ctx) => !!ctx.template && SAFEGUARDS.some((k) => ctx.template![k] === true),
    evaluate: (ctx) => {
      const off = SAFEGUARDS.filter((k) => ctx.template![k] === true && !ctx.assistant[k]);
      return off.length ? todo("off", { missing: off, template: ctx.template!.id }) : ok(null, { template: ctx.template!.id });
    },
  },
  {
    id: "handoff",
    severity: "blocking",
    page: "assistants",
    fixId: assistantId,
    applies: (ctx) => ctx.assistant.handoff.enabled,
    evaluate: (ctx) => {
      if (ctx.assistant.handoff.url) return ok("contact_page");
      if (ctx.operators > 0) return ok("operators", { count: ctx.operators });
      if (ctx.handoffWebhooks > 0) return ok("webhook", { count: ctx.handoffWebhooks });
      return todo("nobody");
    },
  },
  {
    id: "model_expiry",
    severity: "advice",
    page: "models",
    evaluate: (ctx) => {
      const near = ctx.connections
        .filter((c) => c.enabled && c.availability !== "ok")
        .sort((a, b) => (a.daysLeft ?? 0) - (b.daysLeft ?? 0))
        .map((c) => ({ id: c.id, name: c.name, model: c.model, availableUntil: c.availableUntil, daysLeft: c.daysLeft, availability: c.availability }));
      if (!near.length) return ok();
      const expired = near.some((c) => c.availability === "expired");
      return todo(expired ? "expired" : "expiring", { models: near }, { severity: expired ? "blocking" : "advice", fixId: near[0]!.id });
    },
  },
  {
    // AI Act art. 50(2): answers that can be longer than MARKING_FROM_TOKENS carry a machine-readable mark. Every
    // model that may write them counts (failovers too); the admin or operator states how, the server checks nothing.
    id: "output_marking",
    severity: "advice",
    page: "models",
    // Quotes only writes no text of its own.
    applies: (ctx) => ctx.languageModel && ctx.answerMaxTokens > MARKING_FROM_TOKENS,
    evaluate: (ctx) => {
      const models = ctx.writers.map((w) => ({ id: w.id, name: w.name, marking: w.marking, connected: w.connected }));
      const open = models.filter((m) => !marksOutput(m.marking));
      if (!open.length) return ok(null, { models });
      return todo(open.some((m) => m.marking !== null) ? "none" : "not_stated", { models: open }, { fixId: open.find((m) => m.connected)?.id ?? null });
    },
  },
  {
    id: "quality_tests",
    severity: "advice",
    page: "evals",
    fixId: (ctx) => ctx.suites.find((s) => s.caseCount > 0)?.id ?? null,
    evaluate: (ctx) => {
      const suites = ctx.suites.filter((s) => s.caseCount > 0);
      if (!suites.length) return todo("no_suite");
      const runs = suites.map((s) => ({ suite: s, run: s.lastRun }));
      const never = runs.find((r) => !r.run);
      if (never) return todo("never_run", { suite: never.suite.name }, { fixId: never.suite.id });
      const unfinished = runs.find((r) => r.run!.status !== "completed");
      if (unfinished) return todo(unfinished.run!.status === "queued" || unfinished.run!.status === "running" ? "running" : "run_failed", { suite: unfinished.suite.name }, { fixId: unfinished.suite.id });
      for (const { suite, run } of runs) {
        const percent = run!.total ? Math.floor((run!.passed * 100) / run!.total) : 0;
        if (percent < ctx.evalPassPercent) return todo("below", { suite: suite.name, passed: run!.passed, total: run!.total, percent, threshold: ctx.evalPassPercent }, { fixId: suite.id });
      }
      // The results say nothing about a model that answers now and did not then: the assistant's alias changed
      // since the run, or what answers through the connection tried first changed after it.
      const otherAlias = runs.find((r) => r.run!.modelAlias !== null && r.run!.modelAlias !== ctx.assistant.modelAlias);
      if (otherAlias) return todo("alias_changed", { suite: otherAlias.suite.name, from: otherAlias.run!.modelAlias, to: ctx.assistant.modelAlias }, { fixId: otherAlias.suite.id });
      // Only the model tried first: a server model is never in `connections`.
      const first = ctx.writers[0];
      const changedAt = first && ctx.connections.find((c) => c.id === first.id)?.modelChangedAt;
      const stale = changedAt && runs.find((r) => r.run!.createdAt.getTime() < changedAt.getTime());
      if (stale) return todo("model_changed", { suite: stale.suite.name, model: first!.name }, { fixId: stale.suite.id });
      return ok(null, { suites: suites.length });
    },
  },
  // D13 item 7: the data-protection officer has reviewed what this site does with visitors' data. A person decides.
  { id: "privacy_review", severity: "blocking", manual: true, scope: "widget", page: "widgets", fixId: widgetId },
  // Sites that minors may use: safeguards on, and the model's terms allow these users. A person decides.
  { id: "minors_safeguards", severity: "advice", manual: true, tags: ["minors"], scope: "widget", page: "assistants", fixId: assistantId },
];

/** The check with this id, or null. */
export const checkById = (id: string): CheckDef | null => CHECKS.find((c) => c.id === id) ?? null;

/** Whether a check applies to this widget: its tags, then its own rule. */
export function applies(def: CheckDef, ctx: ReadinessContext): boolean {
  if (def.tags?.length && !def.tags.some((t) => ctx.tags.has(t))) return false;
  return def.applies ? def.applies(ctx) : true;
}

/** Confirmations by check id: the widget's own, else the tenant's. */
export type Confirmations = Map<string, ReadinessConfirmation>;

/** The items of the checks that apply, open blocking first, then open advice, then the rest. */
export function evaluate(ctx: ReadinessContext, confirmations: Confirmations, checks: CheckDef[] = CHECKS): ReadinessItem[] {
  const items: ReadinessItem[] = [];
  for (const def of checks) {
    if (!applies(def, ctx)) continue;
    const r: CheckResult = def.manual ? { state: "todo", reason: null } : def.evaluate!(ctx);
    const confirmation = def.manual || def.confirmable ? (confirmations.get(def.id) ?? null) : null;
    const state = r.state === "todo" && confirmation ? "confirmed" : r.state;
    items.push({
      id: def.id,
      severity: r.severity ?? def.severity,
      state,
      manual: def.manual === true,
      confirmable: def.confirmable === true && r.state === "todo",
      tags: def.tags?.filter((t) => ctx.tags.has(t)) ?? [],
      reason: r.reason ?? null,
      params: r.params ?? {},
      fix: { page: def.page, id: r.fixId !== undefined ? r.fixId : (def.fixId?.(ctx) ?? null) },
      // Shown only where it counts: on a manual item, or an open item it accepts.
      confirmation: state === "confirmed" || def.manual ? confirmation : null,
    });
  }
  const rank = (i: ReadinessItem) => (i.state !== "todo" ? 2 : i.severity === "blocking" ? 0 : 1);
  return items.map((item, n) => ({ item, n })).sort((a, b) => rank(a.item) - rank(b.item) || a.n - b.n).map((x) => x.item);
}
