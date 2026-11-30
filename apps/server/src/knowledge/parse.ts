/**
 * PDF and Word parsing, kept away from the server's own event loop and memory: each
 * file is read in a short-lived worker thread with a time limit, a heap limit and a
 * page cap, a few at a time. A hostile or broken file (a PDF that never finishes, a
 * Word file that unpacks to gigabytes) costs one worker, never the server.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";
import { Worker } from "node:worker_threads";

export interface ParseLimits {
  /** Pages read from a PDF; later pages are left out and the result says so. */
  maxPages: number;
  /** Wall-clock time for one file. */
  timeoutMs: number;
  /** Bytes a Word file may unpack to (measured, not taken from the file's own claims). */
  maxUnpackedBytes: number;
  /** A PDF longer than maxPages is read in part (true) or refused (false: knowledge must be complete). */
  partial: boolean;
  /**
   * Whose work this is: visitors' files have a queue of their own (one at a time, a smaller heap),
   * so visitors cannot hold up knowledge uploads and crawls, nor the other way round.
   */
  lane?: "knowledge" | "visitor";
}

/** Knowledge files: large manuals are normal. */
export const KNOWLEDGE_LIMITS: ParseLimits = { maxPages: 10_000, timeoutMs: 180_000, maxUnpackedBytes: 512 * 1024 * 1024, partial: false };

export type ParseResult =
  | { kind: "pdf"; pages: string[]; totalPages: number; title: string | null }
  | { kind: "docx"; html: string };

export class ParseError extends Error {
  constructor(
    message: string,
    /** The file is the problem (damaged, too large, too slow), not the server. */
    readonly badFile: boolean,
    /** What the parser said, for logs. */
    readonly detail?: string,
  ) {
    super(message);
  }
}

/**
 * The real unpacked size of a ZIP file (a .docx), inflating each entry with a hard cap
 * so the measurement itself cannot be bombed. Returns `limit + 1` once the content goes
 * past `limit`, and null when the archive cannot be read.
 */
export function zipInflatedSize(b: Buffer, limit: number): number | null {
  return measureZip(inflateRawSync, b, limit);
}

/**
 * zipInflatedSize with the inflater passed in. Self-contained (it refers to nothing outside
 * itself), because the worker runs its source: the measurement costs CPU, so it happens
 * there, inside the time limit, not on the server's event loop.
 */
function measureZip(inflate: typeof inflateRawSync, b: Buffer, limit: number): number | null {
  // The end-of-central-directory record sits in the last 22 bytes plus an optional comment of up to 64 KiB.
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) {
    if (b.readUInt32LE(i) !== 0x06054b50) continue;
    const count = b.readUInt16LE(i + 10);
    const dirSize = b.readUInt32LE(i + 12);
    let at = b.readUInt32LE(i + 16);
    // Any ZIP64 marker sends zip readers to other offsets: no normal Word file needs ZIP64.
    for (const o of [4, 6, 8, 10]) if (b.readUInt16LE(i + o) === 0xffff) return null;
    if (dirSize === 0xffffffff || at === 0xffffffff) return null;
    // The directory must hold exactly the entries the end record counts and end right where the
    // end record starts, so none escapes measuring: zip readers list entries by scanning
    // signatures, not by trusting the count, and shift offsets when there is a gap.
    const dirEnd = at + dirSize;
    if (count === 0 || dirEnd !== i) return null;
    let total = 0;
    for (let n = 0; n < count; n++) {
      if (at + 46 > b.length || b.readUInt32LE(at) !== 0x02014b50) return null;
      const method = b.readUInt16LE(at + 10);
      const compressed = b.readUInt32LE(at + 20);
      const local = b.readUInt32LE(at + 42);
      if (compressed === 0xffffffff || b.readUInt32LE(at + 24) === 0xffffffff || local === 0xffffffff || b.readUInt16LE(at + 34) === 0xffff) return null; // ZIP64 entry
      at += 46 + b.readUInt16LE(at + 28) + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
      if (local + 30 > b.length || b.readUInt32LE(local) !== 0x04034b50) return null;
      const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
      if (start + compressed > b.length) return null;
      const left = limit - total;
      if (method === 0) {
        total += compressed;
      } else if (method === 8) {
        try {
          total += inflate(b.subarray(start, start + compressed), { maxOutputLength: left + 1 }).length;
        } catch (err) {
          if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return limit + 1;
          return null;
        }
      } else {
        return null;
      }
      if (total > limit) return limit + 1;
    }
    if (at !== dirEnd) return null;
    return total;
  }
  return null;
}

// Runs inside the worker (plain JavaScript: it is evaluated, not compiled). Only dynamic
// imports, so it runs the same whether the worker treats it as a script or a module.
const WORKER = `
const measureZip = ${measureZip.toString()};
import("node:worker_threads").then(async ({ parentPort, workerData: w }) => {
  try {
    if (w.kind === "pdf") {
      const { getDocumentProxy, getMeta } = await import(w.unpdf);
      const pdf = await getDocumentProxy(new Uint8Array(w.bytes));
      const n = Math.min(pdf.numPages, w.maxPages);
      const pages = [];
      for (let i = 1; i <= n; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        pages.push(content.items.filter((x) => x.str != null).map((x) => x.str + (x.hasEOL ? "\\n" : "")).join(""));
        page.cleanup();
      }
      const meta = await getMeta(pdf).catch(() => null);
      const title = typeof meta?.info?.Title === "string" ? meta.info.Title : null;
      parentPort.postMessage({ ok: true, result: { kind: "pdf", pages, totalPages: pdf.numPages, title } });
    } else {
      const { inflateRawSync } = await import("node:zlib");
      const size = measureZip(inflateRawSync, Buffer.from(w.bytes), w.maxUnpackedBytes);
      if (size === null) return parentPort.postMessage({ ok: false, code: "damaged" });
      if (size > w.maxUnpackedBytes) return parentPort.postMessage({ ok: false, code: "too_large" });
      const mammoth = (await import(w.mammoth)).default;
      const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(w.bytes) });
      parentPort.postMessage({ ok: true, result: { kind: "docx", html: value } });
    }
  } catch (err) {
    parentPort.postMessage({ ok: false, message: String((err && err.message) || err) });
  }
});
`;

const req = createRequire(import.meta.url);
let modules: { unpdf: string; mammoth: string } | null = null;
const resolveModules = () => (modules ??= { unpdf: pathToFileURL(req.resolve("unpdf")).href, mammoth: pathToFileURL(req.resolve("mammoth")).href });

/**
 * A queue of files to parse: `concurrency` at once, up to `maxWaiting` waiting (beyond that the
 * server is busy and says so instead of piling up memory), each worker with `heapMb` of heap.
 */
class Lane {
  private running = 0;
  private readonly waiting: { start: () => void; cancel: () => void }[] = [];
  constructor(
    private readonly concurrency: number,
    private readonly maxWaiting: number,
    readonly heapMb: number,
  ) {}

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw cancelled();
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.maxWaiting) throw new ParseError("the server is busy reading other files: try again in a minute", false);
      // A finishing task hands its slot straight to the next waiter, so no newcomer can take it in between.
      // A waiter whose request is cancelled leaves the queue at once.
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          start: () => {
            signal?.removeEventListener("abort", waiter.cancel);
            resolve();
          },
          cancel: () => {
            const i = this.waiting.indexOf(waiter);
            if (i < 0) return;
            this.waiting.splice(i, 1);
            reject(cancelled());
          },
        };
        this.waiting.push(waiter);
        signal?.addEventListener("abort", waiter.cancel, { once: true });
      });
    } else {
      this.running++;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next.start();
      else this.running--;
    }
  }
}

const cancelled = () => new ParseError("the upload was cancelled", false);

const LANES = { knowledge: new Lane(2, 32, 512), visitor: new Lane(1, 16, 256) };

/** Parse a PDF or Word file in a worker thread, within the limits; `signal` stops it (queued or running) once nobody waits for it. */
export function parseInWorker(kind: "pdf" | "docx", bytes: Buffer, limits: ParseLimits, signal?: AbortSignal): Promise<ParseResult> {
  const lane = LANES[limits.lane ?? "knowledge"];
  return lane.run(
    () =>
      new Promise<ParseResult>((resolve, reject) => {
        // A copy, so the caller's buffer stays usable after the transfer.
        const copy = new Uint8Array(bytes).buffer;
        const worker = new Worker(WORKER, {
          eval: true,
          workerData: { kind, bytes: copy, maxPages: limits.maxPages, maxUnpackedBytes: limits.maxUnpackedBytes, ...resolveModules() },
          transferList: [copy],
          resourceLimits: { maxOldGenerationSizeMb: lane.heapMb, maxYoungGenerationSizeMb: 64 },
          stdout: true,
          stderr: true,
        });
        // pdf.js prints font warnings; they are not the server's log.
        worker.stdout.resume();
        worker.stderr.resume();
        let done = false;
        const finish = (fn: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", stop);
          // Settle (and free the slot) only once the worker is gone, so no more than the lane allows run at once.
          void worker.terminate().then(fn, fn);
        };
        const timer = setTimeout(() => finish(() => reject(new ParseError("the file took too long to read", true))), limits.timeoutMs);
        const stop = () => finish(() => reject(cancelled()));
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop, { once: true });
        worker.on("message", (m: { ok: true; result: ParseResult } | { ok: false; code?: "damaged" | "too_large"; message?: string }) =>
          finish(() => {
            if (m.ok) return resolve(m.result);
            if (m.code === "damaged") return reject(new ParseError("the Word file is damaged", true));
            if (m.code === "too_large") return reject(new ParseError("the Word file is too large once unpacked", true));
            reject(new ParseError("the file could not be read (it may be damaged or password-protected)", true, m.message));
          }),
        );
        worker.on("error", (err: Error & { code?: string }) =>
          finish(() =>
            reject(
              err.code === "ERR_WORKER_OUT_OF_MEMORY"
                ? new ParseError("the file needs too much memory to read", true)
                : new ParseError("the file could not be read (it may be damaged or password-protected)", true, err.message),
            ),
          ),
        );
        worker.on("exit", (code) => finish(() => reject(new ParseError(`the reader stopped (exit ${code})`, false))));
      }),
    signal,
  );
}
