import type { ModelRegistry } from "../models/registry.js";
import type { SourcePassage, TextTurn } from "../models/types.js";
import type { Logger } from "pino";
import { coversPassage } from "../knowledge/retrieve.js";
import { cjkPairs, foldLanguage, queryParts, queryTokens, searchTokens, termMatches } from "../knowledge/tokenize.js";
import { languageName, type Language } from "../i18n/messages.js";

/**
 * Alias for a helper call (query rewrite, safety check, follow-ups, summaries, judging): `helper`
 * when a language model serves it and it keeps data at least as close as the assistant's alias;
 * otherwise the assistant's own alias. Without a language model there, the helper is skipped.
 */
export function auxAlias(models: ModelRegistry, alias: string, helper = "fast"): string {
  return models.hasLanguageModel(helper) && models.atLeastAsPrivate(helper, alias) ? helper : alias;
}

/**
 * The models for helper calls on `aux` for `alias`'s assistants: every call keeps within the data limit
 * of `alias`, also when the models of `aux` change after it was chosen (its own alias keeps its own rule).
 */
export function helperModels(models: ModelRegistry, alias: string, aux: string): ModelRegistry {
  return aux === alias ? models : models.callsWithin(models.dataLimit(alias));
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Turn a follow-up ("and how much does it cost?") into a standalone search query,
 * so retrieval finds the right documents. Uses a fast model when available and
 * enabled, otherwise the question as written: a short follow-up is also searched
 * with the previous question (see turnPassages).
 */
export async function contextualQuery(
  models: ModelRegistry,
  p: { alias: string; question: string; history: TextTurn[]; useModel: boolean; signal?: AbortSignal; beforeFailover?: () => Promise<void> },
): Promise<string> {
  const lastUser = [...p.history].reverse().find((t) => t.role === "user")?.content;
  if (!lastUser) return p.question;
  if (p.useModel) {
    const transcript = p.history
      .slice(-6)
      .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${clip(t.content.replace(/\s+/g, " "), 500)}`)
      .join("\n");
    const out = await models.complete(p.alias, {
      system:
        "You rewrite the user's latest message into one standalone search query for a documentation search engine. " +
        "Resolve pronouns and references using the conversation. Keep the user's language and key terms. " +
        "If the message is already standalone, return it unchanged. Output only the query, no quotes or explanation.",
      prompt: `<conversation>\n${transcript}\n</conversation>\n\nLatest message: ${p.question}`,
      maxOutputTokens: 120,
      timeoutMs: models.helperTimeouts.rewriteMs,
      ...(p.signal ? { signal: p.signal } : {}),
      ...(p.beforeFailover ? { beforeFailover: p.beforeFailover } : {}),
    });
    const line = out?.split("\n").map((l) => l.trim()).find(Boolean);
    if (line && line.length <= 500) return line.replace(/^["'“]|["'”]$/g, "");
  }
  return p.question;
}

/** A follow-up with fewer search words than this is searched with the previous question too. */
const SHORT_FOLLOW_UP = 6;
/** Passages given for a question, as retrieve gives them. */
const PASSAGES = 6;
/** Passages of the earlier topic without the follow-up's words, when the follow-up finds passages of its own. */
const EARLIER_MOST = 2;

/**
 * The previous question with a short follow-up ("e lunedì?" after "a che ora apre l'anagrafe domani?"), for a second
 * search; null for a first question or one with enough words of its own. Short by its search words alone, in any
 * language: a short question that changes the topic keeps its own passages first (see turnPassages).
 */
export function withPreviousQuestion(question: string, history: TextTurn[]): string | null {
  const previous = [...history].reverse().find((t) => t.role === "user")?.content;
  if (!previous?.trim() || queryTokens(question).length >= SHORT_FOLLOW_UP) return null;
  return `${previous} ${question}`;
}

/** The follow-up's own words, as the keyword search reads them: folded words, CJK pieces as character pairs. */
function ownWords(question: string): string[] {
  const parts = queryParts(question, foldLanguage(question));
  return [...new Set([...parts.words, ...parts.cjk.flatMap(cjkPairs)])];
}

/** The passages of a turn, and where they come from. */
export interface TurnPassages {
  sources: SourcePassage[];
  /** What the second search looked for (the previous question with the follow-up), if it ran and answered. */
  also: string | null;
  /**
   * Of `sources`, the passages only the earlier topic gave: neither found by the follow-up's own search nor holding
   * its words. An answer that has only these and cites none counts as one without an answer (insights/unanswered.ts).
   */
  earlierOnly: number;
}

/**
 * The passages for a turn: those found for its query and, for a short follow-up, also those found for the previous
 * question with it (`findWords`: by words only, no model called). First the passages of the second search that hold
 * more than half of the follow-up's own words: the earlier topic with what the follow-up asks ("e lunedì?": the
 * office's Monday hours), not the earlier topic with one word of a new one ("e gli orari della biblioteca?": the
 * registry's hours). Then the follow-up's own passages and, for a question searched as written (a rewritten one names
 * its topic already), the other passages of the earlier topic in turn, at most EARLIER_MOST of those when the
 * follow-up found passages itself: "e la TARI?" keeps the TARI first, and "e chi può chiederla?", whose words no page
 * has, still gets the earlier topic. Up to the passages of one search; the follow-up's own passages as they were when
 * the second search adds none, or fails (logged: the turn goes on with its own passages).
 */
export async function turnPassages(
  find: (q: string) => Promise<SourcePassage[]>,
  findWords: (q: string) => Promise<SourcePassage[]>,
  p: { query: string; question: string; history: TextTurn[]; log?: Pick<Logger, "warn"> },
): Promise<TurnPassages> {
  const also = withPreviousQuestion(p.question, p.history);
  if (!also) return { sources: await find(p.query), also: null, earlierOnly: 0 };
  const [own, found] = await Promise.all([
    find(p.query),
    findWords(also).catch((err: unknown) => {
      p.log?.warn({ err: err instanceof Error ? err.message : String(err) }, "search with the previous question failed; the follow-up's own passages only");
      return null;
    }),
  ]);
  if (!found) return { sources: own, also: null, earlierOnly: 0 };
  const words = ownWords(p.question);
  const asked = (x: SourcePassage) => {
    if (!words.length) return true;
    const have = new Set(searchTokens(`${x.title} ${x.heading ?? ""} ${x.content}`));
    return 2 * words.filter((w) => termMatches(w, have)).length > words.length;
  };
  const first = found.filter(asked);
  const earlier = p.query === p.question ? found.filter((x) => !asked(x)).slice(0, own.length ? EARLIER_MOST : undefined) : [];
  if (!first.length && !earlier.length) return { sources: own, also, earlierOnly: 0 };
  const sources = merged([...first, ...inTurn(own, earlier)], queryTokens(also));
  const theirs = new Set([...own, ...first].flatMap((x) => [x, ...(x.copies ?? [])]).map(passageKey));
  const earlierOnly = sources.filter((x) => ![x, ...(x.copies ?? [])].some((c) => theirs.has(passageKey(c)))).length;
  return { sources, also, earlierOnly };
}

/**
 * The text answers that only quote passages judge them against: with the previous question's words when they were
 * searched for a follow-up searched as written; the rewrite alone when the question was rewritten (it names its topic).
 */
export function quotesQueryOf(turn: Pick<TurnPassages, "also"> | null, query: string, question: string): string {
  return turn?.also && query === question ? turn.also : query;
}

/** `a` and `b` taken in turn, `a` first. */
const inTurn = <T>(a: T[], b: T[]): T[] => Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]]).flat().filter((x): x is T => x !== undefined);

const passageKey = (x: SourcePassage) => x.chunkId ?? `${x.documentId}:${x.content.slice(0, 200)}`;

/**
 * Passages in order, each once: not one given already or set aside as a copy of one, nor another page's copy of a
 * given one (coversPassage, `tokens` the words asked), at most two of a document (one of a verified answer), up to
 * PASSAGES, numbered again.
 */
function merged(list: SourcePassage[], tokens: string[]): SourcePassage[] {
  const taken = new Set<string>();
  const perDoc = new Map<string, number>();
  const out: SourcePassage[] = [];
  for (const x of list) {
    if (out.length >= PASSAGES) break;
    if (taken.has(passageKey(x)) || x.copies?.some((c) => taken.has(passageKey(c)))) continue;
    if ((perDoc.get(x.documentId) ?? 0) >= (x.verified ? 1 : 2)) continue;
    if (coversPassage(out.filter((o) => o.documentId !== x.documentId), x, tokens)) continue;
    for (const c of [x, ...(x.copies ?? [])]) taken.add(passageKey(c));
    perDoc.set(x.documentId, (perDoc.get(x.documentId) ?? 0) + 1);
    out.push(x);
  }
  return out.map((x, i) => ({ ...x, index: i + 1, ...(x.copies ? { copies: x.copies.map((c) => ({ ...c, index: i + 1 })) } : {}) }));
}

/** What may follow a question mark: closing quotes and brackets, emphasis, spaces, invisible characters. */
const CLOSERS = String.raw`[\p{Pe}\p{Pf}\p{Pi}\p{Cf}"'*_\s\uFE0E\uFE0F]*`;
const MARKED = new RegExp(String.raw`(?:[?？؟‽፧⁇⁈⁉❓❔]|[か吗嗎][。.]?)${CLOSERS}$`, "u");
const GREEK = /\p{Script=Greek}/u;
const GREEK_MARK = new RegExp(String.raw`[;\u037e]${CLOSERS}$`, "u");
const STATEMENT_END = new RegExp(`[:：.]${CLOSERS}$`, "u");
const UNMARKED = [/\p{Script=Thai}/u, /\p{Script=Lao}/u, /\p{Script=Khmer}/u, /\p{Script=Myanmar}/u];

/** Whether the line's last letter (or mark) is in `script`: a question in it may still name an office in Latin letters. */
function endsIn(line: string, script: RegExp): boolean {
  const letters = line.match(/[\p{L}\p{M}]/gu);
  return !!letters && script.test(letters[letters.length - 1]!);
}

/**
 * Whether a line the model gave is a question: it ends with its writing's question mark (? ？ ؟ ‽ ⁇ ❓ ፧, Greek ;),
 * Japanese か or Chinese 吗 (a full stop, closing quotes or brackets, or emphasis may follow), or holds Armenian ՞.
 * Thai, Lao, Khmer and Burmese mark no question: a line whose last letter is in one of those scripts counts when the
 * visitor's question is in it too, unless it ends like a statement or a heading (. : ：). Lists of keywords, and the
 * model's notes on why it has nothing to suggest, are not questions (in those four scripts, a note that ends with a
 * word in the script still passes).
 */
export function isQuestionLine(line: string, question: string): boolean {
  if (MARKED.test(line) || line.includes("՞")) return true;
  if (GREEK.test(line) && GREEK_MARK.test(line)) return true;
  if (STATEMENT_END.test(line)) return false;
  return UNMARKED.some((script) => script.test(question) && endsIn(line, script));
}

/** Quotes and brackets a model may put around a whole question. */
const WRAPPERS = ['""', "''", "“”", '"”', '“"', "„“", "‚‘", "‘’", "«»", "»«", "‹›", "「」", "『』", "（）", "()"];

/**
 * A line of the model's reply as the visitor reads it: without invisible formatting characters (the joiners Persian
 * or Sinhala spelling needs stay), list marker (a dash, a number not followed by a digit, a star followed by a
 * space), or bold or italics and quotes or brackets around it, also one inside the other.
 */
export function plainFollowUp(line: string): string {
  let s = line
    .replace(/(?![\u200C\u200D])[\p{Cf}\uFE0E\uFE0F]/gu, "")
    .replace(/^\s*(?:[-•]\s*|\*\s+|\d+[.)](?!\d)\s*)/u, "")
    .trim();
  for (let round = 0; round < 3; round++) {
    const before = s;
    s = s.replace(/^(\*\*|__|\*|_)(.+)\1$/u, "$2").trim();
    const pair = WRAPPERS.find(([open, close]) => s.length > 2 && s.startsWith(open!) && s.endsWith(close!) && !s.slice(1, -1).includes(close!));
    if (pair) s = s.slice(1, -1).trim();
    if (s === before) break;
  }
  return lone(s);
}

/** Without a stray quote at either end: one whose partner is nowhere in the line («"Quanto costa?»); «"SPID" come si attiva?» keeps its quotes. */
function lone(s: string): string {
  if (/^["“]/.test(s) && !/["”]/.test(s.slice(1))) s = s.slice(1);
  else if (/^'/.test(s) && !/'(?!\p{L})/u.test(s.slice(1))) s = s.slice(1);
  if (/["”]$/.test(s) && !/["“]/.test(s.slice(0, -1))) s = s.slice(0, -1);
  else if (/'$/.test(s) && !/(?<!\p{L})'/u.test(s.slice(0, -1))) s = s.slice(0, -1);
  return s.trim();
}

/** Up to three short follow-up questions, in the user's language; none for an answer without passages. */
export async function suggestFollowUps(
  models: ModelRegistry,
  p: { alias: string; question: string; answer: string; sources: SourcePassage[]; signal?: AbortSignal; beforeFailover?: () => Promise<void> },
): Promise<string[]> {
  // Without passages nothing grounds a follow-up (the model can only say so), so the model is not asked.
  if (!p.answer.trim() || !p.sources.length) return [];
  const titles = [...new Set(p.sources.map((s) => s.title))].slice(0, 8).join("; ");
  const out = await models.complete(p.alias, {
    system:
      "You suggest follow-up questions a website visitor might ask next. Write each in the same language as the visitor's " +
      "question, from the visitor's point of view, at most 12 words, answerable from the listed documentation topics. " +
      "Output 2 or 3 questions, one per line, with no numbering or extra text. Output nothing if no useful follow-up exists.",
    prompt: `Visitor question: ${clip(p.question, 600)}\n\nAnswer given: ${clip(p.answer, 2000)}\n\nDocumentation topics: ${titles || "(none)"}`,
    maxOutputTokens: 200,
    timeoutMs: models.helperTimeouts.suggestionsMs,
    ...(p.signal ? { signal: p.signal } : {}),
    ...(p.beforeFailover ? { beforeFailover: p.beforeFailover } : {}),
  });
  if (!out) return [];
  return out
    .split("\n")
    .map(plainFollowUp)
    .filter((l) => l.length >= 3 && l.length <= 140 && isQuestionLine(l, p.question))
    .slice(0, 3);
}

/** A short summary of a conversation for human agents (handoff), in the conversation's language. */
export async function summarizeForHandoff(
  models: ModelRegistry,
  p: { alias: string; transcript: { role: string; content: string }[]; reason: string | null; language: Language; beforeFailover?: () => Promise<void> },
): Promise<string | null> {
  if (!p.transcript.length) return null;
  const text = p.transcript
    .slice(-20)
    .map((t) => `${t.role === "user" ? "Visitor" : "Assistant"}: ${clip(t.content.replace(/\s+/g, " "), 800)}`)
    .join("\n");
  return models.complete(p.alias, {
    system:
      `Summarize a support conversation for the human agent taking over. Write in ${languageName(p.language)}, at most 5 short bullet points: ` +
      "what the visitor wants, relevant details they gave, what the assistant already tried or answered, and what is still open.",
    prompt: `${p.reason ? `Handoff reason: ${p.reason}\n\n` : ""}${text}`,
    maxOutputTokens: 300,
    timeoutMs: models.helperTimeouts.handoffSummaryMs,
    ...(p.beforeFailover ? { beforeFailover: p.beforeFailover } : {}),
  });
}
