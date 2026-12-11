/** The conversation's messages as the chat UI holds them. No DOM. */
import type { Citation, Message } from "@m-ai-a/protocol";

export interface ToolChip {
  callId: string;
  title: string;
  /** `stopped`: still under way or waiting when the answer was stopped (not done). */
  state: "running" | "waiting" | "done" | "error" | "declined" | "stopped";
}

/** The texts of the card that asks whether the visitor wants a person (1.0.47), in the visitor's language. */
export interface ProposalTexts {
  question: string;
  line: string;
  yes: string;
  no: string;
  lang?: string;
}

/**
 * The assistant offers the visitor a person (1.0.47): the card with Yes and No while `open` (`busy` while Yes is sent);
 * a past offer shows the visitor's answer (`said`: Yes or No), else its question. `texts`: the run's, else the settings'
 * at the time it is drawn. `focus`: the card takes the focus once drawn (the person button's).
 */
export interface Proposal {
  open: boolean;
  busy?: boolean;
  focus?: boolean;
  said?: "y" | "n" | undefined;
  texts?: ProposalTexts;
}

export interface ViewMessage {
  key: string;
  id: string | null;
  /** "notice": a local status line, e.g. after asking for a person. */
  role: "user" | "assistant" | "notice";
  content: string;
  citations: Citation[];
  status: Message["status"];
  feedback: "up" | "down" | null;
  /** While streaming: finding sources, writing, written somewhere this page cannot follow, or waiting for the answer before it. */
  phase: "searching" | "thinking" | "elsewhere" | "queued" | null;
  error: string | null;
  /** user text to resend when retrying a failed answer */
  retryText?: string;
  /** The question's images and files, sent again with it on a retry. */
  retryFiles?: PendingFile[];
  suggestions: string[];
  tools: ToolChip[];
  confirm: { runId: string; callId: string; title: string; input: Record<string, unknown>; busy: boolean } | null;
  handoff: Handoff | null;
  /** Name of the person on the team who wrote this message (null = the AI assistant). */
  author?: string | null;
  /** Images and files on a user message: local (just sent) or stored attachments loaded on demand. */
  images?: { url?: string | undefined; blob?: Blob | undefined; attachmentId?: string; name: string | null; file?: boolean; size?: number }[];
  /** ISO time: from the server, or when the message was created here. */
  createdAt: string;
  /** The run writing this answer, when the server says (an answer still streaming after a reload). */
  runId?: string | null;
  /** Made of passages from the sources only (daily budget used up, or no model available). */
  quotes?: boolean;
  /** Its stream is down: the browser is offline or reconnects keep failing. */
  offline?: boolean;
  /** Stopped by a pause of the widget: the pause's notice and links under it, until the server takes a question again. */
  paused?: boolean;
  /** A question the server refused because the widget is paused: shown as not sent, its text back in the box, until the next one is sent. */
  unsent?: boolean;
  /** An offer of a person (1.0.47): on the assistant's message, or on a notice for the person button's own card. */
  proposal?: Proposal | null;
  /** A notice followed by the office's contacts from the settings (a wait that ended at its limit, 1.0.47). */
  contacts?: boolean;
}

/**
 * A request for a person, as confirmed to the visitor: its message and contact link; from 1.0.46 servers, the language
 * of the text the message ends with (`lang`) and the line in the visitor's language before it (`lead`), if any.
 */
export interface Handoff {
  message: string;
  url: string | null;
  lang?: string;
  lead?: { text: string; lang: string };
}

/** The handoff as the server sent it: only the parts it has. */
export const handoffOf = (r: Handoff): Handoff => ({ message: r.message, url: r.url, ...(r.lang ? { lang: r.lang } : {}), ...(r.lead ? { lead: r.lead } : {}) });

/** A text shown or read out, with its language when the server gave one. */
export interface Part {
  text: string;
  lang?: string;
}

/**
 * The handoff message in its parts: a line in the visitor's language before a text in another one, then that text (the
 * message as one text when the line is not at its start).
 */
export function handoffParts(ho: Handoff): Part[] {
  const lead = ho.lead && ho.message.startsWith(`${ho.lead.text}\n`) ? ho.lead : null;
  const text = { text: lead ? ho.message.slice(lead.text.length + 1) : ho.message, lang: ho.lang };
  return lead ? [lead, text] : [text];
}

/** An image or file chosen for the next question. */
export interface PendingFile {
  blob: Blob;
  name: string;
  /** Preview URL (images only). */
  url: string | null;
  image: boolean;
  /** Why the server did not take it (shown in the tray). */
  error?: string;
  /** Already uploaded to this conversation and not sent yet: reused instead of uploading again. */
  uploaded?: { conversationId: string; id: string };
}

/** Fields of a stored message from newer servers, read when present. */
type Extra = { runId?: string | null; mode?: string | null };

/** Answer modes that show the "passages only" notice (others are ignored). */
const QUOTES = new Set(["quotes_budget", "quotes_fallback"]);

/** True for an answer made of passages only. */
export const quotesOnly = (m: Message): boolean => QUOTES.has(String((m as Message & Extra).mode));

/**
 * How an answer was written, as far as its stored message tells: quotes, or by a model when it cites its sources
 * (refusals, requests for a person and a team's replies cite nothing). null: not known.
 */
export const writtenBy = (m: Pick<ViewMessage, "quotes" | "citations">): "quotes" | "model" | null => (m.quotes ? "quotes" : m.citations.length ? "model" : null);

let keySeq = 0;

/** A message made here: a question, an answer being written, a notice. */
export function localMessage(role: ViewMessage["role"], content: string, extra?: Partial<ViewMessage>): ViewMessage {
  return {
    key: `m${++keySeq}`,
    id: null,
    role,
    content,
    citations: [],
    status: "complete",
    feedback: null,
    phase: null,
    error: null,
    suggestions: [],
    tools: [],
    confirm: null,
    handoff: null,
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

/** A message as the server stores it. */
export function fromMessage(m: Message): ViewMessage {
  return localMessage(m.role, m.content, {
    id: m.id,
    ...(m.attachments?.length
      ? { images: m.attachments.map((a) => ({ attachmentId: a.id, name: a.name, file: !a.mediaType.startsWith("image/"), size: a.size })) }
      : {}),
    citations: m.citations,
    status: m.status,
    feedback: m.feedback,
    suggestions: m.suggestions ?? [],
    author: m.author?.name ?? null,
    createdAt: m.createdAt,
    runId: m.status === "streaming" ? ((m as Message & Extra).runId ?? null) : null,
    quotes: quotesOnly(m),
    // Past until the conversation's state says it is still open (Human.offers).
    ...(m.handoffProposed ? { proposal: { open: false } } : {}),
  });
}
