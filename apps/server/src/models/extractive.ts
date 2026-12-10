import { messages } from "../i18n/messages.js";
import { answerPart } from "../knowledge/answerText.js";
import { quotablePassages } from "../knowledge/relevance.js";
import type { ChatChunk, ChatModel, ChatRequest, SourcePassage } from "./types.js";

/** What an assistant's answers that only quote passages judge them by: its own floor, else the installation's. */
export function quoteSettingsOf(
  style: { quotesMinRelevance?: number | null | undefined },
  models: { quotesMinRelevance: number; quotesMinSimilarity: number },
): Pick<ChatRequest, "quotesFloor" | "quotesMinSimilarity"> {
  return { quotesFloor: style.quotesMinRelevance ?? models.quotesMinRelevance, quotesMinSimilarity: models.quotesMinSimilarity };
}

/** The passages an answer that only quotes may quote for a request, in order (the checks of suggested questions make the same call). */
export function quotedPassages(req: Pick<ChatRequest, "sources" | "question" | "quotesQuery" | "quotesFloor" | "quotesMinSimilarity">): SourcePassage[] {
  return quotablePassages(req.sources, { query: req.quotesQuery ?? req.question, floor: req.quotesFloor ?? 0, minSimilarity: req.quotesMinSimilarity ?? 0 });
}

/**
 * Built-in, offline "model": answers by quoting the best matching passages.
 * It never invents text, needs no API key and keeps the product usable when
 * every LLM provider is down or not configured yet. Replies in the run's language.
 */
export class ExtractiveChat implements ChatModel {
  readonly provider = "builtin";
  readonly model = "extractive";
  constructor(readonly id = "extractive") {}

  available(): boolean {
    return true;
  }

  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    // Passages that fit the question too weakly are not quoted: an unrelated question gets the "nothing found" text.
    const fitting = quotedPassages(req);
    const best = fitting[0];
    // A verified answer ranked first is the team's own answer to this question: quote only that.
    const top = best?.verified ? [best] : fitting.slice(0, 3);
    const t = messages(req.language);
    let text: string;
    if (best?.verified) {
      text = `${answerPart(best)} [${best.index}]`;
    } else if (top.length === 0) {
      text = t.extractiveNothing;
    } else {
      const parts = top.map((s) => {
        const excerpt = summarize(s.content, 420);
        return `**${s.heading ?? s.title}** [${s.index}]\n\n${excerpt}`;
      });
      text = `${t.extractiveIntro}\n\n${parts.join("\n\n")}`;
    }
    // What it cites, as a copy may stand in for a passage under its number.
    yield { type: "sources", sources: top };
    // Stream in small pieces so the client experience matches real models.
    const tokens = text.match(/\S+\s*|\s+/g) ?? [text];
    for (const t of tokens) {
      if (req.signal.aborted) return;
      yield { type: "text", text: t };
    }
    yield { type: "usage", inputTokens: 0, outputTokens: 0 };
  }
}

/** A Markdown link, `[text](address)`, as the page reader writes links; group 1 is its text. */
const LINK = /\[([^\]\n]*)\]\((?:[^()\s]|\([^()\s]*\))+\)/g;

function summarize(content: string, max: number): string {
  const clean = content.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("。"));
  let excerpt = stop > max * 0.5 ? cut.slice(0, stop + 1) : cut.replace(/\s+\S*$/, "");
  // Never half a link: the whole link when its text fits (the address does not count), else its text only.
  // A word trim drops the whole last word, also a link in it, so there the raw cut is the limit.
  const reach = stop > max * 0.5 ? excerpt.length : max;
  for (const m of clean.matchAll(LINK)) {
    const start = m.index;
    const end = start + m[0].length;
    if (start >= reach) break;
    if (excerpt.length >= end) continue;
    if (start + 1 + m[1]!.length <= max) excerpt = clean.slice(0, end);
    else if (start < excerpt.length) excerpt = clean.slice(0, start) + excerpt.slice(start + 1);
    break;
  }
  return `${excerpt} …`;
}
