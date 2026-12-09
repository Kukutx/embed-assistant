/**
 * Size limits of what model servers answer, so that one (a console connection's address is an admin's choice) cannot
 * fill the memory: MODEL_RESPONSE_MAX_BYTES for an answer read whole (a model list), MODEL_STREAM_LINE_MAX_BYTES for a
 * line or one event of a streamed answer (and a tool call's arguments), MODEL_STREAM_MAX_BYTES for a streamed answer in
 * all; an error answer is cut at ERROR_BYTES whatever its type. Set at start-up; the defaults hold until then.
 */
import { ModelError } from "./types.js";

export const DEFAULT_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_STREAM_LINE_MAX_BYTES = 1024 * 1024;
export const DEFAULT_STREAM_MAX_BYTES = 16 * 1024 * 1024;

/** An error answer is read for the logs only: this much of it is enough. */
const ERROR_BYTES = 16 * 1024;

const limits = { body: DEFAULT_RESPONSE_MAX_BYTES, line: DEFAULT_STREAM_LINE_MAX_BYTES, stream: DEFAULT_STREAM_MAX_BYTES };

export function setResponseLimits(l: { bodyBytes?: number | undefined; lineBytes?: number | undefined; streamBytes?: number | undefined }): void {
  limits.body = l.bodyBytes ?? DEFAULT_RESPONSE_MAX_BYTES;
  limits.line = l.lineBytes ?? DEFAULT_STREAM_LINE_MAX_BYTES;
  limits.stream = l.streamBytes ?? DEFAULT_STREAM_MAX_BYTES;
}

export const responseLimits = (): { bodyBytes: number; lineBytes: number; streamBytes: number } => ({ bodyBytes: limits.body, lineBytes: limits.line, streamBytes: limits.stream });

const TOO_LARGE = {
  answer: (n: number) => `the answer is larger than ${n} bytes (MODEL_RESPONSE_MAX_BYTES)`,
  line: (n: number) => `the answer stream has a line or an event longer than ${n} bytes (MODEL_STREAM_LINE_MAX_BYTES)`,
  stream: (n: number) => `the streamed answer is larger than ${n} bytes (MODEL_STREAM_MAX_BYTES)`,
  tool: (n: number) => `a tool call's arguments are longer than ${n} bytes (MODEL_STREAM_LINE_MAX_BYTES)`,
};

/** A model server's answer, a line or an event of its stream, or the stream in all went past its limit. Before any text, the next model answers. */
export class ResponseTooLarge extends ModelError {
  constructor(what: keyof typeof TOO_LARGE, limit: number) {
    super(TOO_LARGE[what](limit), true);
    this.name = "ResponseTooLarge";
  }
}

/** The error behind `err` (itself or a cause) that says an answer was too large, or null. */
export function tooLarge(err: unknown): ResponseTooLarge | null {
  for (let e = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) if (e instanceof ResponseTooLarge) return e;
  return null;
}

/**
 * The body as text, `max` bytes at most: past them it throws ResponseTooLarge, or with `cut` it stops there and
 * returns what it read. The rest is not read.
 */
export async function readText(res: Response, max = limits.body, cut = false): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.byteLength > max) {
        if (!cut) throw new ResponseTooLarge("answer", max);
        chunks.push(value.subarray(0, max - size));
        size = max;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The start of an error answer, for the logs (never more than a few KB, never an error of its own). */
export const errorText = (res: Response): Promise<string> => readText(res, ERROR_BYTES, true).catch(() => "");

const LF = 10;
const CR = 13;

/** Lets the first `max` bytes through and ends the body there (an error answer, read for the logs only). */
const cutAt = (max: number) => {
  let seen = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (seen + chunk.byteLength >= max) {
        controller.enqueue(chunk.subarray(0, max - seen));
        seen = max;
        return controller.terminate();
      }
      seen += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
};

/** Fails the body past `max` bytes in all. */
const wholeAt = (max: number) => {
  let seen = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > max) return controller.error(new ResponseTooLarge("answer", max));
      controller.enqueue(chunk);
    },
  });
};

/** Whether a line (its first 7 bytes in `head`, `size` in all) makes its block an event a reader hands on. */
const deliversEvent = (head: string, size: number): boolean =>
  head.startsWith("data:") || (size === 4 && head === "data") || (head.startsWith("event:") && size > (head[6] === " " ? 7 : 6));

/**
 * Fails a Server-Sent Events body past a line or an event longer than `line` bytes, or past `total` bytes in all. Lines
 * end at LF, CR or CRLF and a blank line ends an event, as the readers have them (the Anthropic SDK, readSseData). The
 * event counts every line since the last blank line that ended a block with a `data` field or a named `event`: a block
 * of comments or other fields only hands nothing on, so the Anthropic SDK holds its lines with the next one.
 */
const streamAt = (line: number, total: number) => {
  let inLine = 0;
  let inEvent = 0;
  let seen = 0;
  let afterCr = false;
  let head = "";
  let delivers = false;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > total) return controller.error(new ResponseTooLarge("stream", total));
      for (const byte of chunk) {
        if (byte === LF && afterCr) {
          // The LF of a CRLF: the line already ended.
          afterCr = false;
          continue;
        }
        if (byte === LF || byte === CR) {
          if (inLine === 0) {
            // A blank line: an event with data or a name is handed on, and what was held for it let go.
            if (delivers) inEvent = 0;
            delivers = false;
          } else if (deliversEvent(head, inLine)) delivers = true;
          inLine = 0;
          head = "";
          afterCr = byte === CR;
          continue;
        }
        afterCr = false;
        if (inLine < 7) head += String.fromCharCode(byte);
        // Checked at each byte: a chunk may end the event it overran.
        if (++inLine > line || ++inEvent > line) return controller.error(new ResponseTooLarge("line", line));
      }
      controller.enqueue(chunk);
    },
  });
};

/**
 * A fetch whose answers are capped while they are read: an error answer is cut at ERROR_BYTES whatever its type (client
 * libraries read it whole), a streamed one (text/event-stream) by line, by event and in all, any other as a whole. Past a
 * limit the body fails with ResponseTooLarge, which the reader (the Anthropic SDK, the OpenAI-compatible client,
 * readText) passes on. Without `f`, the global fetch at the time of each call.
 */
export function cappedFetch(f?: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await (f ?? fetch)(input as never, init);
    if (!res.body) return res;
    const capped = !res.ok
      ? cutAt(ERROR_BYTES)
      : /text\/event-stream/i.test(res.headers.get("content-type") ?? "")
        ? streamAt(limits.line, limits.stream)
        : wholeAt(limits.body);
    return new Response(res.body.pipeThrough(capped), { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
}
