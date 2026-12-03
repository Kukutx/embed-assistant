// What models see of text that people wrote (visitors, the team) or that came with them (the page,
// memory, files): the one place that masks it for prompts.
import type { PageContext } from "@embed-assistant/protocol";
import { hasPiiPlaceholder, redactPii } from "../lib/pii.js";
import type { ChatTurn } from "../models/types.js";

interface Masking {
  /** The assistant masks personal data. */
  redact_pii: boolean;
}

declare const checked: unique symbol;
/**
 * Text that went through this module, so it is masked when the assistant masks personal data.
 * Only this module makes it. buildUserTurn takes it for the question, the page context, memory
 * facts and files, so these cannot reach that prompt unmasked by mistake. Not covered by the type:
 * the earlier turns (masked by visitorTurns) and the helper prompts (query rewriting, suggestions,
 * summaries, drafts), which take plain strings; test/masking.test.ts checks what they get.
 */
export type ModelText = string & { readonly [checked]: true };

/** One piece of text for a prompt, masked when the assistant masks personal data. Masking twice changes nothing. */
export const forModel = (a: Masking, text: string): ModelText => (a.redact_pii ? redactPii(text) : text) as ModelText;

/** A page address or title: full of ids and codes, so numbers count as phone numbers only when written like one. */
const forPage = (a: Masking, text: string): ModelText => (a.redact_pii ? redactPii(text, { phones: "formatted" }) : text) as ModelText;

type Turn = { role: string; content?: string; author_name?: string | null };

/** Written by a person: the visitor, or someone on the team (stored as an answer with their name). */
const byPerson = (t: Turn) => t.role === "user" || !!t.author_name;

/**
 * A transcript with what people wrote masked: the visitor's turns and the team's replies (which often
 * repeat the visitor's details). The assistant's own answers are kept as they are.
 */
export function visitorTurns<T extends Turn>(a: Masking, turns: T[]): T[] {
  return a.redact_pii ? turns.map((t) => (byPerson(t) && typeof t.content === "string" ? { ...t, content: redactPii(t.content) } : t)) : turns;
}

/**
 * The question and the earlier turns as models may see them. `masked` says whether masking ran,
 * for the prompt's note about placeholders and for the check of tool arguments.
 */
export function visitorText<T extends Turn = ChatTurn>(a: Masking, question: string, history: T[] = []): { question: ModelText; history: T[]; masked: boolean } {
  return { question: forModel(a, question), history: visitorTurns(a, history), masked: a.redact_pii };
}

/** Everything a prompt gives the model besides the question (every key required, so none is left out). */
export interface GivenText {
  history: readonly { content?: unknown }[];
  memory: readonly string[] | undefined;
  files: readonly ModelFile[] | undefined;
  page: ModelPage | undefined;
}

/**
 * Whether the model is told about placeholders and tool arguments are checked for them: masking ran,
 * or text given to the model holds one left by an earlier masking (stored messages, memory, files, the page).
 */
export function placeholdersGiven(masked: boolean, given: GivenText): boolean {
  if (masked) return true;
  const texts = [
    ...given.history.map((h) => (typeof h.content === "string" ? h.content : "")),
    ...(given.memory ?? []),
    ...(given.files ?? []).flatMap((f) => [f.name, f.text]),
    given.page?.url,
    given.page?.title,
    ...Object.entries(given.page?.attributes ?? {}).flat(),
  ];
  return texts.some((t) => !!t && hasPiiPlaceholder(t));
}

/** The parts of the page context a prompt shows. */
export interface ModelPage {
  url?: ModelText | undefined;
  title?: ModelText | undefined;
  attributes?: Record<string, ModelText> | undefined;
}

const decodeOnce = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s.replace(/%([0-7][0-9a-f])/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  }
};
/** URL-decoded until nothing changes (at most three times: "%2540" is "@" encoded twice). */
const decoded = (s: string) => {
  let out = s;
  for (let i = 0; i < 3; i++) {
    const next = decodeOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
};

/** The page the visitor is on, as models may see it: address, title and attributes masked. */
export function pageForModel(a: Masking, ctx: PageContext | null | undefined): ModelPage | undefined {
  if (!ctx) return undefined;
  let url: ModelText | undefined;
  if (ctx.url) {
    // An address can carry a detail URL-encoded ("mario%40example.com"): then the decoded one is shown, masked.
    const plain = decoded(ctx.url);
    const masked = forPage(a, plain);
    url = masked === plain ? forPage(a, ctx.url) : masked;
  }
  const attributes = ctx.attributes ? Object.fromEntries(Object.entries(ctx.attributes).map(([k, v]) => [forModel(a, k), forModel(a, v)])) : undefined;
  return { url, title: ctx.title ? forPage(a, ctx.title) : undefined, attributes };
}

/** A file the visitor shared, as models may see it. */
export interface ModelFile {
  name: ModelText;
  text: ModelText;
  truncated: boolean;
  current: boolean;
}

type FileText = { name: string; text: string; truncated: boolean; current: boolean };
/** Masked beyond what fits, so that a detail at the edge is masked whole; the longest detail (an e-mail) is under 400 characters. */
const FILE_MARGIN = 1_000;
const LONGEST_DETAIL = 400;

/** The beginning of a file's text that fits in `left` characters, masked; at most `left` plus a margin. */
function fileText(a: Masking, f: FileText, left: number): { text: ModelText; truncated: boolean } {
  if (!(left > 0)) return { text: "" as ModelText, truncated: true };
  for (let take = left + FILE_MARGIN; ; take *= 2) {
    const raw = f.text.slice(0, take);
    const text = forModel(a, raw);
    if (raw.length === f.text.length) return { text, truncated: f.truncated };
    // Cut off where a detail cut by `take` could be.
    if (text.length - LONGEST_DETAIL >= left) return { text: text.slice(0, text.length - LONGEST_DETAIL) as ModelText, truncated: true };
  }
}

/**
 * Shared files as models may see them: names and text masked, also text read before the assistant
 * masked personal data (it is stored as it was read). Only the text that fits in `budget` characters
 * (see filesCharBudget), in the prompt's order, the files sent with the question first.
 */
export function filesForModel(a: Masking, files: FileText[], budget: number): ModelFile[] {
  let left = budget;
  const out = new Map<FileText, ModelFile>();
  for (const f of [...files.filter((x) => x.current), ...files.filter((x) => !x.current)]) {
    const { text, truncated } = fileText(a, f, left);
    left -= Math.min(text.length, left);
    out.set(f, { name: forModel(a, f.name), text, truncated, current: f.current });
  }
  return files.map((f) => out.get(f)!);
}
