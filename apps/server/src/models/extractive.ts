import { messages } from "../i18n/messages.js";
import { answerPart } from "../knowledge/answerText.js";
import { quotablePassages } from "../knowledge/relevance.js";
import type { ChatChunk, ChatModel, ChatRequest } from "./types.js";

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
    const fitting = quotablePassages(req.sources, { query: req.quotesQuery ?? req.question, floor: req.quotesFloor ?? 0, minSimilarity: req.quotesMinSimilarity ?? 0 });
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

function summarize(content: string, max: number): string {
  const clean = content.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("。"));
  return (stop > max * 0.5 ? cut.slice(0, stop + 1) : cut.replace(/\s+\S*$/, "")) + " …";
}
