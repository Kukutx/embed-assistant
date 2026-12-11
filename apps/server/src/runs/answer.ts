/**
 * One grounded answer without a conversation: the same guardrails, retrieval,
 * prompt and knowledge search as a widget run, but no stored messages and no
 * side effects. Actions, MCP tools and page tools never run here; a handoff is
 * only recorded. Used by evaluations and the MCP `ask` tool.
 */
import type { Citation, GuardrailKind } from "@m-ai-a/protocol";
import type { Logger } from "pino";
import { guardrailsOf, handoffOf, styleOf, type AssistantRow } from "../db/store.js";
import type { Sql } from "../db/pool.js";
import { coversPassage, keptApart, parallelSections, retrieve, type SearchModels } from "../knowledge/retrieve.js";
import { queryTokens } from "../knowledge/tokenize.js";
import { metrics } from "../lib/metrics.js";
import { quoteSettingsOf } from "../models/extractive.js";
import type { FirstModel, ModelRegistry } from "../models/registry.js";
import type { ChatTurn, SourcePassage, TextTurn, ToolCall, ToolResult } from "../models/types.js";
import { auxAlias, contextualQuery, helperModels, quotesQueryOf, turnPassages } from "./assist.js";
import { AnswerWatch, checkQuestion, TermMatcher } from "./guardrails.js";
import { answerTimeZone, buildSystemPrompt, buildUserTurn, citedAnswer, sourcesBlock, trimHistory, withAnswerLanguage, withoutCitationMarks, type PromptClock } from "./prompt.js";
import { HANDOFF_TOOL, handoffResult, handoffToolFor, proposalResult, SEARCH_TOOL, searchToolDef } from "./tools.js";
import { placeholdersGiven, visitorText } from "./visitorText.js";
import { listPlaybooks, openPlaybook, PLAYBOOK_TOOL, playbookToolDef } from "../playbooks/playbooks.js";
import { answerLanguage, handoffForeign, handoffMessage, localizedDefault, messages, ownVersion, statedLanguage, visitorLanguage } from "../i18n/messages.js";

const MAX_STEPS = 4;

export interface AnswerDeps {
  sql: Sql;
  models: ModelRegistry;
  log: Logger;
}

export interface AnswerInput {
  tenantId: string;
  assistant: AssistantRow;
  question: string;
  /** Access groups for retrieval (always includes `public`). */
  access: string[];
  history?: TextTurn[];
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /** Fallback answer language when the question does not show one (e.g. the eval's or caller's locale). */
  locale?: string | null;
  /** Each piece of answer text as it streams (e.g. to keep a partial answer when a time limit stops it). */
  onText?: (piece: string) => void;
}

export interface AnswerResult {
  answer: string;
  citations: Citation[];
  sources: SourcePassage[];
  guardrail: { kind: GuardrailKind; detail: string } | null;
  /** The model asked to hand over to a person. */
  handoff: boolean;
  refused: boolean;
  usage: { inputTokens: number; outputTokens: number };
  deploymentId: string | null;
  /** The model that wrote the answer, as it was when it answered (registry.ts RoutedChunk.model); null: none. */
  model: FirstModel | null;
  latencyMs: number;
}

/**
 * Extra knowledge searches append passages with new numbers so earlier
 * citations stay valid. Returns the text for the model and the new passages.
 */
export function knowledgeSearch(
  sources: SourcePassage[],
  find: (q: string, exclude: string[]) => Promise<SourcePassage[]>,
  opts: { max?: number; now?: PromptClock } = {},
) {
  const max = opts.max ?? 30;
  const seen = new Set(sources.map((x) => `${x.documentId}:${x.content.slice(0, 200)}`));
  return async (q: string): Promise<{ text: string; fresh: SourcePassage[] }> => {
    // Passages already given, and the copies of their text set aside for them, are left out of the search itself:
    // its per-document limit goes to new passages, and a copy set aside (often an older summary) does not come back as new.
    // A same-named section of another page set aside with them ("Opening hours" of another office) holds that page's own facts: it stays findable,
    // and so does a copy with a word of this question that the given passage lacks (another office's name or e-mail).
    const query = q.slice(0, 300);
    const asked = queryTokens(query);
    const given = sources
      .flatMap((s) => [s, ...(s.copies ?? []).filter((c) => !parallelSections(s, c) && !keptApart(asked, c, s))])
      .flatMap((s) => (s.chunkId ? [s.chunkId] : []));
    const found = await find(query, given);
    const fresh: SourcePassage[] = [];
    for (const f of found) {
      const k = `${f.documentId}:${f.content.slice(0, 200)}`;
      if (seen.has(k) || sources.length + fresh.length >= max) continue;
      // Another page's copy of text the model already has (a listing repeating an article) adds nothing.
      if (coversPassage([...sources, ...fresh].filter((x) => x.documentId !== f.documentId), f, asked)) continue;
      seen.add(k);
      fresh.push({ ...f, index: sources.length + fresh.length + 1 });
    }
    sources.push(...fresh);
    if (!fresh.length) {
      // The passages given were left out of the search, so finding nothing may only mean they were all it would find.
      const text = found.length
        ? "No new passages (the results were already provided as sources)."
        : given.length
          ? "No new passages beyond the sources already provided."
          : "No matching passages found.";
      return { text, fresh };
    }
    return { text: sourcesBlock(fresh), fresh };
  };
}

export async function answerOnce(base: AnswerDeps, p: AnswerInput): Promise<AnswerResult> {
  // The tenant's console-connected models first, then the server's.
  const deps = { ...base, models: base.models.forTenant(p.tenantId) };
  const started = Date.now();
  const signal = p.signal ?? AbortSignal.timeout(120_000);
  const a = p.assistant;
  const g = guardrailsOf(a);
  const terms = new TermMatcher(g.blockedTerms);
  // Models see the visitor's text masked when the assistant masks personal data.
  // Earlier answers lose their citation markers: the numbers belonged to their own search.
  const visitor = visitorText(a, p.question, (p.history ?? []).map((t) => (t.role === "assistant" ? { ...t, content: withoutCitationMarks(t.content) } : t)));
  const { question, history } = visitor;
  const aux = auxAlias(deps.models, a.model_alias);
  const helpers = helperModels(deps.models, a.model_alias, aux);
  const access = [...new Set(["public", ...p.access])];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const language = answerLanguage(question, p.locale);
  // For texts written per language (handoff message, refusals): the language of the visitor's latest messages, as written.
  const latest = [p.question, ...(p.history ?? []).filter((t) => t.role === "user").slice(-2).reverse().map((t) => t.content)];
  const spoken = { language, found: visitorLanguage(latest, p.locale).found };
  const result = (over: Partial<AnswerResult>): AnswerResult => ({
    answer: "",
    citations: [],
    sources: [],
    guardrail: null,
    handoff: false,
    refused: false,
    usage,
    deploymentId: null,
    model: null,
    latencyMs: Date.now() - started,
    ...over,
  });

  // Search models only as private as the assistant's own.
  const searchModels = deps.models.searchFor(a.model_alias);
  const find = (q: string, exclude: string[] = [], m: SearchModels = searchModels) =>
    retrieve(deps.sql, m, deps.log, { tenantId: p.tenantId, sourceIds: a.source_ids, access, query: q, exclude });
  const lastUser = [...history].reverse().find((t) => t.role === "user")?.content;
  /** The text the search used: answers that only quote passages judge them against it. */
  let searched: string = question;
  const [blocked, sources] = await Promise.all([
    checkQuestion({ ...deps, models: helpers }, { alias: aux, question, previous: lastUser, guardrails: g, terms, signal, language, own: { assistant: a, visitor: spoken } }),
    (async () => {
      if (!a.source_ids.length || terms.find(p.question)) return [] as SourcePassage[];
      const q = await contextualQuery(helpers, { alias: aux, question, history, useModel: a.query_rewrite, signal });
      // As a widget run: a short follow-up is searched with the previous question too, by its words only, in the
      // history as a run reads it.
      const turn = await turnPassages((x) => find(x), (x) => find(x, [], { embeddings: null }), { query: q, question, history: trimHistory(history), log: deps.log });
      searched = quotesQueryOf(turn, q, question);
      return turn.sources;
    })(),
  ]);
  if (blocked) return result({ answer: blocked.message, guardrail: { kind: blocked.kind, detail: blocked.detail }, refused: true });

  const now = { date: new Date(), timeZone: answerTimeZone(styleOf(a).timeZone, null) };
  const search = knowledgeSearch(sources, find, { now });
  const canUseTools = deps.models.hasLanguageModel(a.model_alias);
  // Playbooks only read text, so they run here too (evaluations test them).
  const playbooks = canUseTools && a.playbook_ids.length ? (await listPlaybooks(deps.sql, p.tenantId, a.playbook_ids)).filter((r) => r.enabled) : [];
  // As in a widget run: with `confirm` the tool only offers a person (the card), and nothing is recorded but the call.
  const confirm = handoffOf(a.handoff).confirm!;
  const handoffTool = handoffToolFor(confirm);
  const tools = [
    ...(canUseTools && a.agentic_search && a.source_ids.length ? [searchToolDef] : []),
    ...(canUseTools && a.handoff.enabled ? [handoffTool] : []),
    ...(playbooks.length ? [playbookToolDef(playbooks)] : []),
  ];
  const system = buildSystemPrompt({
    assistantName: a.name,
    instructions: a.instructions,
    groundedOnly: a.grounded_only,
    tools: tools.length ? { search: tools.includes(searchToolDef), handoff: tools.includes(handoffTool), actions: false } : undefined,
    handoffConfirm: confirm,
    style: styleOf(a),
    playbooks,
    masked: placeholdersGiven(visitor.masked, { history, memory: undefined, files: undefined, page: undefined }),
  });
  const answerIn = statedLanguage(question, p.locale);
  const transcript: ChatTurn[] = [...history, { role: "user", content: buildUserTurn({ question, sources, context: undefined, now, answerIn }) }];
  const confirmation = handoffMessage(a, spoken);

  const watch = new AnswerWatch(terms);
  let text = "";
  let deploymentId: string | null = null;
  let model: FirstModel | null = null;
  let handoff = false;
  let refused = false;
  let answerTerm: string | null = null;
  /** The passages an answer that only quotes cites, when it says (a copy may stand in for a passage). */
  let cited: SourcePassage[] | null = null;
  for (let step = 0; step < MAX_STEPS && !answerTerm; step++) {
    const lastStep = step === MAX_STEPS - 1;
    let stepText = "";
    const calls: ToolCall[] = [];
    let raw: { provider: string; content: unknown } | undefined;
    for await (const { deploymentId: dep, model: by, chunk } of deps.models.stream(a.model_alias, {
      system,
      messages: transcript,
      question,
      sources,
      ...quoteSettingsOf(styleOf(a), deps.models),
      quotesQuery: searched,
      maxOutputTokens: p.maxOutputTokens ?? 2048,
      signal,
      language,
      ...(tools.length && !lastStep ? { tools } : {}),
    })) {
      deploymentId = dep;
      model = by;
      if (chunk.type === "text") {
        const piece = (stepText === "" && text && !text.endsWith("\n") ? "\n\n" : "") + chunk.text;
        stepText += chunk.text;
        text += piece;
        p.onText?.(piece);
        if (g.checkAnswers && (answerTerm = watch.push(piece))) break;
      } else if (chunk.type === "usage") {
        usage.inputTokens += chunk.inputTokens;
        usage.outputTokens += chunk.outputTokens;
      } else if (chunk.type === "refusal") refused = true;
      else if (chunk.type === "tool_call") calls.push(chunk.call);
      else if (chunk.type === "raw") raw = { provider: chunk.provider, content: chunk.content };
      else if (chunk.type === "sources") cited = chunk.sources;
    }
    if (!calls.length || refused || answerTerm) break;
    transcript.push({ role: "assistant", content: stepText, toolCalls: calls, ...(raw ? { raw } : {}) });
    const results: ToolResult[] = [];
    for (const call of calls) {
      let content: string;
      if (call.name === SEARCH_TOOL) content = withAnswerLanguage((await search(String(call.input.query ?? ""))).text, answerIn);
      else if (call.name === HANDOFF_TOOL) {
        handoff = true;
        content = confirm ? proposalResult(answerIn) : handoffResult({ message: confirmation, url: a.handoff.url }, answerIn, handoffForeign(a, spoken, confirmation));
      } else if (call.name === PLAYBOOK_TOOL) content = withAnswerLanguage(openPlaybook(playbooks, String(call.input.name ?? "")).content, answerIn);
      else content = `Unknown tool "${call.name}".`;
      results.push({ callId: call.id, name: call.name, content, isError: false });
    }
    transcript.push({ role: "tool", results });
  }
  if (answerTerm) {
    metrics.guardrails.inc({ result: "blocked", rule: "answer_term" });
    return result({ answer: ownVersion(a, "refusalMessage", spoken) ?? localizedDefault(g.refusalMessage, language, "guardrailRefusal"), sources, guardrail: { kind: "answer_term", detail: answerTerm }, refused: true, deploymentId, model, handoff });
  }
  if (refused && !text.trim()) text = messages(language).refusal;
  // The widget shows the card or the handoff confirmation on its own; here the answer is all there is.
  else if (handoff && !text.trim()) text = confirm ? messages(spoken.language).handoffCard.question : a.handoff.url ? `${confirmation}\n\n${a.handoff.url}` : confirmation;
  // A refusal cites nothing, even when the model numbered sources in it.
  // As a widget answer is stored: loose numbers as markers, without markers that name no citation.
  const { text: answer, citations } = citedAnswer(text, cited ?? sources, !refused);
  return result({ answer: answer.trim(), citations, sources, handoff, refused, deploymentId, model });
}
