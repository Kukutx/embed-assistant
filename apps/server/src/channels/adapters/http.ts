/** What every adapter shares: calls to the provider (through the server's guarded fetch) and constant-time checks. */
import { createHmac } from "node:crypto";
import { safeEqual } from "../../lib/crypto.js";
import { outboundProblem } from "../../lib/outbound.js";
import { safeFetch } from "../../knowledge/safeFetch.js";
import type { Connection, SendResult } from "../adapter.js";

export const PROVIDER_TIMEOUT_MS = 15_000;

/** True when the two strings are equal, compared in constant time (a missing value never matches). */
export function sameSecret(given: string | null | undefined, expected: string | null | undefined): boolean {
  if (!given || !expected) return false;
  return safeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"));
}

/** `sha256=<hex>` of the body, signed with `secret`. */
export const hmacSha256Hex = (secret: string, body: Uint8Array) => createHmac("sha256", secret).update(body).digest("hex");

export interface ProviderAnswer {
  status: number;
  json: unknown;
  text: string;
  headers: Record<string, string>;
}

/** One call to the provider. Throws on a network failure (the caller turns it into a retry). */
export async function callProvider(
  conn: Pick<Connection, "allowPrivate">,
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; json?: unknown },
  signal?: AbortSignal,
): Promise<ProviderAnswer> {
  const res = await safeFetch(url, {
    allowPrivate: conn.allowPrivate,
    method: init.method,
    timeoutMs: PROVIDER_TIMEOUT_MS,
    maxBytes: 256 * 1024,
    accept: "application/json",
    userAgent: "embed-assistant-channels/1.0",
    headers: { ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
    ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    ...(signal ? { signal } : {}),
  });
  let json: unknown = null;
  try {
    json = res.body ? JSON.parse(res.body) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text: res.body, headers: res.headers };
}

/** A network failure as a send result: worth trying again; the message names the kind of failure, never a secret. */
export function networkFailure(err: unknown, allowPrivate: boolean): SendResult {
  const p = outboundProblem(err, allowPrivate);
  return { ok: false, retry: p.code !== "blocked_address", error: p.message };
}

/** Seconds from a Retry-After header, in ms. */
export function retryAfterMs(headers: Record<string, string>): number | undefined {
  const v = headers["retry-after"];
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n * 1000 : undefined;
}

/** A provider's own error text for the console: one line, bounded, with anything looking like a token masked. */
export const providerText = (s: unknown) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .replace(/\b(?:bot)?\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[token]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[token]")
    .slice(0, 300);

export const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : v === null || v === undefined ? fallback : String(v));
export const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
