/**
 * Console passwords: argon2id with OWASP's parameters (19 MiB, 2 passes, parallelism 1, 16-byte salt,
 * 32-byte tag) in the standard PHC string, `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>`.
 *
 * Two implementations give the same output, so a database moves between servers: Node's own
 * `crypto.argon2` (OpenSSL, Node 24.7 and later), else hash-wasm's WebAssembly argon2id in one worker
 * thread (Node 22), which would otherwise stop the whole server while it runs. No native module.
 *
 * Hashes wait in a short queue (Node: 2 at a time, 50 waiting; WebAssembly: 1, 10 waiting); beyond it the
 * server answers 503 busy with Retry-After: the server is at capacity, not the client at fault.
 */
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { ErrorCode } from "@m-ai-a/protocol";
import { ApiError } from "../lib/errors.js";
import { PASSWORD_MAX, PASSWORD_MIN } from "./limits.js";

export interface Argon2Params {
  /** KiB. */
  memory: number;
  passes: number;
  parallelism: number;
}

/** OWASP Password Storage Cheat Sheet, argon2id. */
export const ARGON2: Argon2Params = { memory: 19456, passes: 2, parallelism: 1 };
const SALT_BYTES = 16;
const TAG_BYTES = 32;

type Raw = (password: Buffer, salt: Buffer, p: Argon2Params, tagLength: number) => Promise<Buffer>;

const b64 = (b: Buffer) => b.toString("base64").replace(/=+$/, "");

export function encodePhc(p: Argon2Params, salt: Buffer, hash: Buffer): string {
  return `$argon2id$v=19$m=${p.memory},t=${p.passes},p=${p.parallelism}$${b64(salt)}$${b64(hash)}`;
}

/** A stored PHC string; null when it is not argon2id version 19 with sane parameters. */
export function parsePhc(s: string): { params: Argon2Params; salt: Buffer; hash: Buffer } | null {
  const m = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(s);
  if (!m) return null;
  const params = { memory: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]) };
  const salt = Buffer.from(m[4]!, "base64");
  const hash = Buffer.from(m[5]!, "base64");
  // A value no version of this product writes (a damaged or planted row) is not worked on.
  if (params.passes < 1 || params.passes > 10 || params.parallelism < 1 || params.parallelism > 16) return null;
  if (params.memory < 8 * params.parallelism || params.memory > 262144) return null;
  if (salt.length < 8 || salt.length > 64 || hash.length < 16 || hash.length > 64) return null;
  return { params, salt, hash };
}

/** Node's argon2 (OpenSSL), when this Node has it. */
function nodeArgon2(): Raw | null {
  const fn = (nodeCrypto as unknown as { argon2?: (alg: string, p: object, cb: (err: Error | null, key: ArrayBuffer | Buffer) => void) => void }).argon2;
  if (typeof fn !== "function") return null;
  return (password, salt, p, tagLength) =>
    new Promise((resolve, reject) =>
      fn("argon2id", { message: password, nonce: salt, parallelism: p.parallelism, tagLength, memory: p.memory, passes: p.passes }, (err, key) =>
        err ? reject(err) : resolve(Buffer.from(key as ArrayBuffer)),
      ),
    );
}

/** The worker's code: plain CommonJS, so it runs the same from TypeScript sources and the built files. */
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { argon2id } = require(workerData.module);
parentPort.on("message", async (m) => {
  try {
    const hash = await argon2id({ password: m.password, salt: m.salt, parallelism: m.parallelism, iterations: m.passes, memorySize: m.memory, hashLength: m.tagLength, outputType: "binary" });
    parentPort.postMessage({ id: m.id, hash });
  } catch (err) {
    parentPort.postMessage({ id: m.id, error: String((err && err.message) || err) });
  }
});
`;

/** hash-wasm's argon2id in one worker thread, started on first use and restarted if it ends. */
class WasmArgon2 {
  private worker: Worker | null = null;
  private next = 1;
  private calls = new Map<number, { resolve: (b: Buffer) => void; reject: (e: Error) => void }>();
  private readonly module = createRequire(import.meta.url).resolve("hash-wasm");

  private start(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(WORKER, { eval: true, workerData: { module: this.module } });
    w.unref();
    w.on("message", (m: { id: number; hash?: Uint8Array; error?: string }) => {
      const call = this.calls.get(m.id);
      if (!call) return;
      this.calls.delete(m.id);
      if (m.hash) call.resolve(Buffer.from(m.hash));
      else call.reject(new Error(`argon2 failed: ${m.error}`));
    });
    const fail = (err: Error) => {
      if (this.worker === w) this.worker = null;
      for (const c of this.calls.values()) c.reject(err);
      this.calls.clear();
    };
    w.on("error", fail);
    w.on("exit", (code) => fail(new Error(`the password worker stopped (${code})`)));
    this.worker = w;
    return w;
  }

  raw: Raw = (password, salt, p, tagLength) =>
    new Promise((resolve, reject) => {
      const id = this.next++;
      this.calls.set(id, { resolve, reject });
      this.start().postMessage({ id, password, salt, tagLength, ...p });
    });

  async close(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    if (w) await w.terminate();
  }
}

/** Runs at most `concurrency` hashes at once, `maxWaiting` more wait; beyond that, 503 busy. */
export class HashQueue {
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(
    readonly concurrency: number,
    readonly maxWaiting: number,
  ) {}

  get load(): { running: number; waiting: number } {
    return { running: this.running, waiting: this.waiting.length };
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running < this.concurrency) this.running++;
    else {
      if (this.waiting.length >= this.maxWaiting) {
        throw new ApiError(ErrorCode.Busy, "the server is busy checking passwords; try again in a moment", { reason: "password_queue" }, 1, 503);
      }
      // The finishing hash hands its place over: `running` stays as it is.
      await new Promise<void>((r) => this.waiting.push(r));
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

export type HasherKind = "node" | "wasm";

/** Hashes and checks console passwords; one per server process. */
export class PasswordHasher {
  readonly kind: HasherKind;
  readonly params: Argon2Params;
  readonly queue: HashQueue;
  /** argon2 computations run for requests, dummy ones included (tests read it; equal for known and unknown e-mails). */
  count = 0;
  private readonly raw: Raw;
  private readonly wasm: WasmArgon2 | null;
  private dummyHash: Promise<string> | null = null;

  constructor(opts: { prefer?: HasherKind; params?: Argon2Params } = {}) {
    const node = opts.prefer === "wasm" ? null : nodeArgon2();
    this.params = opts.params ?? ARGON2;
    if (node) {
      this.kind = "node";
      this.raw = node;
      this.wasm = null;
      // libuv's thread pool (4 threads by default) is shared with file and DNS work: 2 hashes at a time.
      this.queue = new HashQueue(2, 50);
    } else {
      this.kind = "wasm";
      this.wasm = new WasmArgon2();
      this.raw = this.wasm.raw;
      this.queue = new HashQueue(1, 10);
    }
    // The fixed hash for unknown e-mails, made now (the hasher is made when the server starts): otherwise the first
    // unknown e-mail would take two hashes and answer more slowly than a known one. A failure is retried at that use.
    this.fixedHash().catch(() => undefined);
  }

  private compute(password: string, salt: Buffer, p: Argon2Params, tagLength: number, counted = true): Promise<Buffer> {
    return this.queue.run(() => {
      if (counted) this.count++;
      return this.raw(Buffer.from(normalizePassword(password), "utf8"), salt, p, tagLength);
    });
  }

  /** A new PHC string; `salt` only for tests (a random one otherwise). */
  async hash(password: string, salt: Buffer = nodeCrypto.randomBytes(SALT_BYTES)): Promise<string> {
    if (!password) throw new Error("an empty password cannot be hashed");
    return encodePhc(this.params, salt, await this.compute(password, salt, this.params, TAG_BYTES));
  }

  /** Whether `password` matches the stored PHC string; false for a value that is not one. */
  async verify(stored: string, password: string): Promise<boolean> {
    const phc = parsePhc(stored);
    // The API refuses empty passwords; WebAssembly argon2 cannot take one.
    if (!phc || !password) return false;
    const hash = await this.compute(password, phc.salt, phc.params, phc.hash.length);
    return hash.length === phc.hash.length && nodeCrypto.timingSafeEqual(hash, phc.hash);
  }

  /** A stored hash made with other parameters than today's: rehashed after a successful sign-in. */
  needsRehash(stored: string): boolean {
    const p = parsePhc(stored)?.params;
    return !p || p.memory !== this.params.memory || p.passes !== this.params.passes || p.parallelism !== this.params.parallelism;
  }

  /**
   * The fixed value unknown e-mails are checked against: made once, with today's parameters (not counted: it is not
   * part of a request's work). A failed attempt (a full queue) is not kept: the next call makes it again, so unknown
   * e-mails do not keep answering otherwise than known ones.
   */
  private fixedHash(): Promise<string> {
    this.dummyHash ??= (async () => {
      const salt = nodeCrypto.randomBytes(SALT_BYTES);
      return encodePhc(this.params, salt, await this.compute(nodeCrypto.randomBytes(24).toString("base64url"), salt, this.params, TAG_BYTES, false));
    })().catch((err: unknown) => {
      this.dummyHash = null;
      throw err;
    });
    return this.dummyHash;
  }

  /** One hash against a fixed value, so a sign-in for an unknown e-mail takes as long as one for a known one. */
  async dummy(password: string): Promise<void> {
    await this.verify(await this.fixedHash(), password || " ");
  }

  async close(): Promise<void> {
    await this.wasm?.close();
  }
}

/** NFKC: the same password typed on another keyboard or system gives the same bytes. */
export const normalizePassword = (p: string): string => p.normalize("NFKC");

export type PasswordRule = "too_short" | "too_long" | "contains_email" | "contains_org" | "common";

const here = dirname(fileURLToPath(import.meta.url));
/** src/auth or dist/auth -> apps/server/data */
const COMMON_FILE = join(here, "..", "..", "data", "common-passwords.txt");
let common: Set<string> | null = null;

/** The bundled list of common passwords of 15 characters or more (lower case, NFKC). */
export function commonPasswords(): Set<string> {
  if (common) return common;
  let text: string;
  try {
    text = readFileSync(COMMON_FILE, "utf8");
  } catch (err) {
    throw new Error(`the list of common passwords is missing (${COMMON_FILE}): install the server package again`, { cause: err });
  }
  common = new Set(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#")),
  );
  return common;
}

/** Letters and digits only, lower case: "Comune di Roma" and "comune-di-roma" compare alike. */
const bare = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * The first rule a new password breaks, or null. NIST SP 800-63B-4: length (15 to 128 characters),
 * no character classes, not a known common password, not the person's e-mail or organization name.
 * Parts shorter than 4 letters are not compared (nearly every password would contain them).
 */
export function passwordRule(password: string, ctx: { email: string; organisation?: string | null }): PasswordRule | null {
  const p = normalizePassword(password);
  const length = [...p].length;
  if (length < PASSWORD_MIN) return "too_short";
  if (length > PASSWORD_MAX) return "too_long";
  const flat = bare(p);
  const email = ctx.email.toLowerCase();
  const local = email.split("@")[0] ?? "";
  if (p.toLowerCase().includes(email) || (bare(local).length >= 4 && flat.includes(bare(local)))) return "contains_email";
  const org = bare(ctx.organisation ?? "");
  if (org.length >= 4 && flat.includes(org)) return "contains_org";
  if (commonPasswords().has(p.toLowerCase())) return "common";
  return null;
}
