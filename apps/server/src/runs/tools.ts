import type { ClientToolDef, HandoffResult, RunEvent } from "@m-ai-a/protocol";
import { callAction, type ActionRow } from "../actions/actions.js";
import { piiPlaceholderIn } from "../lib/pii.js";
import type { ToolDef } from "../models/types.js";

/** Result content handed back to the model. */
export interface ToolOutput {
  content: string;
  isError: boolean;
}

export interface RunTool {
  def: ToolDef;
  /** Label shown to the visitor while it runs. */
  title: string;
  kind: "builtin" | "action" | "client" | "mcp";
  /** Ask the visitor before running. */
  confirm: boolean;
  /** Server-side implementation (absent for client tools). */
  run?: (input: Record<string, unknown>, signal: AbortSignal) => Promise<ToolOutput>;
}

/**
 * An action, MCP or page tool called with a masked detail ([email], [phone]...) in its arguments:
 * the real value is not known here, so the call must not run. The result tells the model why.
 * Only when text given to the model may hold placeholders (`placeholders`: masking ran, or text
 * masked earlier is in the conversation); otherwise such text is ordinary data.
 */
export function maskedArgumentRefusal(tool: Pick<RunTool, "kind">, input: Record<string, unknown>, placeholders: boolean): ToolOutput | null {
  if (!placeholders || tool.kind === "builtin") return null;
  const placeholder = piiPlaceholderIn(input ?? {});
  if (!placeholder) return null;
  return {
    content:
      `Not done: the arguments contain ${placeholder}, a placeholder for a personal detail that was hidden for privacy, so its real value is not known here. ` +
      "Do not call a tool with it again, and do not ask the user to type the detail in this chat. Tell the user that, for privacy, this cannot be " +
      "completed from the chat, and point them to the official form or contact channel for it (from the sources, when they name one).",
    isError: true,
  };
}

export const SEARCH_TOOL = "search_knowledge";
export const HANDOFF_TOOL = "handoff_to_human";

export const searchToolDef: ToolDef = {
  name: SEARCH_TOOL,
  description:
    "Search the knowledge base (documentation, help articles) and return numbered passages you can cite. " +
    "Use it when the sources already provided do not answer the question: try different keywords, synonyms, " +
    "the product's own terms, or look up a related topic. Do not repeat a search with the same query.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", minLength: 2, maxLength: 300, description: "Search terms or a question." } },
    required: ["query"],
    additionalProperties: false,
  },
};

export const handoffToolDef: ToolDef = {
  name: HANDOFF_TOOL,
  description:
    "Hand the conversation over to a human from the team. Use it right away when the user explicitly asks for a person. " +
    "When they ask for an office, or you cannot solve their problem and a person could, offer it first and use it only if they accept. " +
    "The team receives the transcript, and the user sees a confirmation in the chat: do not repeat or paraphrase it. " +
    "Afterwards, answer only what else the user asked, if anything, in the language of their question.",
  parameters: {
    type: "object",
    properties: { reason: { type: "string", maxLength: 500, description: "One sentence: what the user needs help with." } },
    required: ["reason"],
    additionalProperties: false,
  },
};

/**
 * The handoff tool of an assistant that asks the visitor first (1.0.47, `handoff.confirm`): it only offers a person,
 * on a card where the visitor chooses (see proposalResult). Same name and input as handoffToolDef.
 */
export const proposeToolDef: ToolDef = {
  name: HANDOFF_TOOL,
  description:
    "Offer the user a person from the team: the chat shows them a card where they choose, and nothing reaches the team unless they accept. " +
    "Use it right away when the user asks for a person, and when they ask to talk to or write to an office or you cannot solve their problem and a person could. " +
    "Do not ask them yourself whether they want a person, and do not write the card's question. " +
    "Afterwards, answer only what else the user asked, if anything, in the language of their question.",
  parameters: handoffToolDef.parameters,
};

/** The handoff tool for an assistant: offering a person when it asks the visitor first, else handing over. */
export const handoffToolFor = (confirm: boolean): ToolDef => (confirm ? proposeToolDef : handoffToolDef);

/**
 * The result of proposeToolDef: the user sees the card (its question and buttons, in their language); nothing was sent
 * to the team, so the model must not say so, nor repeat the question. Anything else it writes is in the question's
 * language (`answerIn`, when known).
 */
export function proposalResult(answerIn: string | undefined): string {
  const language = answerIn ? `in ${answerIn}, the language of their question` : "in the language of their question";
  return (
    "The user now sees a card in the chat asking whether they want to talk to a person from the team. Nothing has been sent to the team: " +
    "do not say that the team was notified or that someone will reply, and do not repeat the card's question. " +
    `If the user asked only for a person, write nothing more. If they also asked something else, answer only that, ${language}.`
  );
}

/** What the handoff tool's result reads of a request for a person (see HandoffResult). */
export type HandoffOutcome = Pick<HandoffResult, "message" | "url" | "available" | "recorded" | "opensAt">;

/**
 * The handoff tool's result. The user already sees `message` (and the link) in the chat, so the model
 * must not say it again; anything else it writes is in the question's language (`answerIn`, when known).
 * `foreign`: the message is in another language than the user's (see handoffForeign), so the model tells them once in
 * theirs only that the team has been notified, promising nothing the message does not say.
 * The request's other fields (`recorded`, `available`, `opensAt`, 1.0.47) are not read yet. The form with a message
 * and a link is the same as `{ message, url }`.
 */
export function handoffResult(r: HandoffOutcome, answerIn: string | undefined, foreign?: boolean): string;
export function handoffResult(message: string, url: string | null, answerIn: string | undefined, foreign?: boolean): string;
export function handoffResult(...args: [HandoffOutcome, string | undefined, boolean?] | [string, string | null, string | undefined, boolean?]): string {
  const [r, answerIn, foreign = false] = typeof args[0] === "string" ? [{ message: args[0], url: args[1] ?? null }, args[2], args[3]] : [args[0], args[1] as string | undefined, args[2] as boolean | undefined];
  const { message, url } = r;
  const language = answerIn ? `in ${answerIn}, the language of their question` : "in the language of their question";
  return (
    `The team has been notified. The user already sees this confirmation in the chat: "${message}"${url ? `, with a link to ${url}` : ""}. ` +
    (foreign
      ? `It is in another language than the user's: tell them once, in one short sentence ${language}, only that the team has been notified. Add nothing it does not say (no reply, time or channel of your own), do not translate the rest of it${url ? " and do not repeat the link" : ""}. `
      : `Do not repeat, paraphrase or translate it${url ? ", and do not repeat the link" : ""}. `) +
    (foreign ? "If the user asked only for a person, write nothing more than that sentence. " : "If the user asked only for a person, write nothing more. ") +
    `If they also asked something else, answer only that, ${language}.`
  );
}

/** The `handoff.requested` run event's data for a request for a person: what the widget shows, and the hours' fields only when set. */
export function handoffEventData(r: HandoffResult): Extract<RunEvent, { type: "handoff.requested" }>["data"] {
  return {
    message: r.message,
    url: r.url,
    ...(r.lang ? { lang: r.lang } : {}),
    ...(r.lead ? { lead: r.lead } : {}),
    ...(r.available !== undefined ? { available: r.available } : {}),
    ...(r.recorded !== undefined ? { recorded: r.recorded } : {}),
    ...(r.opensAt !== undefined ? { opensAt: r.opensAt } : {}),
  };
}

/** Server-side HTTP action as a tool. */
export function actionTool(a: ActionRow, o: Parameters<typeof callAction>[2]): RunTool {
  return {
    def: { name: a.name, description: a.description, parameters: a.parameters },
    title: a.title,
    kind: "action",
    confirm: a.confirm,
    run: async (input) => {
      const r = await callAction(a, input, o);
      return { content: r.output || (r.isError ? "error" : "(no content)"), isError: r.isError };
    },
  };
}

/** Tool registered by the host page; executed in the visitor's browser. */
export function clientTool(t: ClientToolDef): RunTool {
  return {
    def: { name: t.name, description: t.description, parameters: t.parameters },
    title: t.name.replace(/[_-]+/g, " "),
    kind: "client",
    confirm: false,
  };
}

/** Turn whatever the page returned into text for the model. */
export function stringifyOutput(v: unknown, max = 16_000): string {
  let s: string;
  if (v === undefined || v === null) s = "";
  else if (typeof v === "string") s = v;
  else {
    try {
      s = JSON.stringify(v);
    } catch {
      s = String(v);
    }
  }
  return s.length > max ? `${s.slice(0, max)}… (truncated)` : s;
}
