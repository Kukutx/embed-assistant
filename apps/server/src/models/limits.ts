/**
 * Size limits of what model servers answer, so that one (a console connection's address is an admin's choice) cannot
 * fill the memory: MODEL_RESPONSE_MAX_BYTES for an answer read whole (a model list, an error), MODEL_STREAM_LINE_MAX_BYTES
 * for a line of a streamed answer. Set at start-up; the defaults hold until then.
 */
import { ModelError } from "./types.js";

export const DEFAULT_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_STREAM_LINE_MAX_BYTES = 1024 * 1024;

/** An error answer is read for the logs only: this much of it is enough. */
const ERROR_BYTES = 16 * 1024;

const limits = { body: DEFAULT_RESPONSE_MAX_BYTES, line: DEFAULT_STREAM_LINE_MAX_BYTES };

export function setResponseLimits(l: { bodyBytes?: number | undefined; lineBytes?: number | undefined }): void {
  limits.body = l.bodyBytes ?? DEFAULT_RESPONSE_MAX_BYTES;
  limits.line = l.lineBytes ?? DEFAULT_STREAM_LINE_MAX_BYTES;
}

export const responseLimits = (): { bodyBytes: number; lineBytes: number } => ({ bodyBytes: limits.body, lineBytes: limits.line });

/** A model server's answer, or a line of its stream, went past its limit. Before any text, the next model answers. */
export class ResponseTooLarge extends ModelError {
  constructor(what: "answer" | "line", limit: number) {
    super(
      what === "line"
        ? `the answer stream has a line longer than ${limit} bytes (MODEL_STREAM_LINE_MAX_BYTES)`
        : `the answer is larger than ${limit} bytes (MODEL_RESPONSE_MAX_BYTES)`,
      true,
    );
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

/**
 * A fetch whose answers are capped while they are read: a streamed one (text/event-stream) by the length of each line,
 * any other as a whole. Past a limit the body fails with ResponseTooLarge, which the reader (the Anthropic SDK, the
 * OpenAI-compatible client, readText) passes on.
 */
export function cappedFetch(f: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await f(input as never, init);
    if (!res.body) return res;
    const stream = /text\/event-stream/i.test(res.headers.get("content-type") ?? "");
    const max = stream ? limits.line : limits.body;
    let run = 0;
    const capped = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (stream) {
            for (const byte of chunk) run = byte === LF || byte === CR ? 0 : run + 1;
            if (run > max) return controller.error(new ResponseTooLarge("line", max));
          } else {
            run += chunk.byteLength;
            if (run > max) return controller.error(new ResponseTooLarge("answer", max));
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(capped, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
}
