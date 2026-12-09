import type { ChatRequest } from "./types.js";

/** About 4 characters a token: an estimate for calls that end before the provider reports usage. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** An image counts as about this many input tokens (a mid-sized picture on the common providers). */
const IMAGE_TOKENS = 1600;

/** The prompt of a call in tokens, estimated: instructions, turns, tool results and definitions, images. */
export function estimateInputTokens(req: ChatRequest): number {
  let chars = req.system.length;
  let images = 0;
  for (const t of req.messages) {
    if (t.role === "tool") for (const r of t.results) chars += r.content.length;
    else {
      chars += t.content.length;
      if (t.role === "user") images += t.images?.length ?? 0;
      else for (const c of t.toolCalls ?? []) chars += JSON.stringify(c.input).length;
    }
  }
  for (const d of req.tools ?? []) chars += d.name.length + d.description.length + JSON.stringify(d.parameters).length;
  return estimateTokens(chars) + images * IMAGE_TOKENS;
}
