/** The conversation's messages as the chat UI holds them. No DOM. */
import type { Citation, Message } from "@embed-assistant/protocol";

export interface ToolChip {
  callId: string;
  title: string;
  state: "running" | "waiting" | "done" | "error" | "declined";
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
  phase: "searching" | "thinking" | null;
  error: string | null;
  /** user text to resend when retrying a failed answer */
  retryText?: string;
  suggestions: string[];
  tools: ToolChip[];
  confirm: { runId: string; callId: string; title: string; input: Record<string, unknown>; busy: boolean } | null;
  handoff: { message: string; url: string | null } | null;
  /** Name of the person on the team who wrote this message (null = the AI assistant). */
  author?: string | null;
  /** Images and files on a user message: local (just sent) or stored attachments loaded on demand. */
  images?: { url?: string | undefined; blob?: Blob | undefined; attachmentId?: string; name: string | null; file?: boolean; size?: number }[];
  /** ISO time: from the server, or when the message was created here. */
  createdAt: string;
}

/** An image or file chosen for the next question. */
export interface PendingFile {
  blob: Blob;
  name: string;
  /** Preview URL (images only). */
  url: string | null;
  image: boolean;
}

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
  });
}
