import { injectTraceHeaders } from "../lib/telemetry.js";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/**
 * SSRF-safe fetch for ingestion. Every DNS answer is checked against private,
 * loopback, link-local and metadata ranges at CONNECT time (so DNS rebinding
 * cannot slip through), redirects are followed manually and re-validated,
 * and bodies are size- and time-limited.
 */

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  // IPv4-compatible, 6to4 and Teredo addresses can carry an IPv4 address inside.
  ["::", 96],
  ["2002::", 16],
  ["2001::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
  // NAT64 for local use (RFC 8215).
  ["64:ff9b:1::", 48],
  ["2001:db8::", 32],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

/**
 * Cloud metadata services and link-local addresses: never reachable, even where private networks are allowed. All of
 * 169.254.0.0/16 (AWS, GCP, Azure IMDS at .169.254, ECS and EKS at .170.x, Tencent at .0.23) and fe80::/10, Azure's
 * wire server, Oracle Cloud, Alibaba Cloud and the AWS IPv6 endpoint.
 */
const metadata = new BlockList();
metadata.addSubnet("169.254.0.0", 16, "ipv4");
for (const a of ["168.63.129.16", "192.0.0.192", "100.100.100.200"]) metadata.addAddress(a, "ipv4");
metadata.addSubnet("fe80::", 10, "ipv6");
metadata.addAddress("fd00:ec2::254", "ipv6");

const mappedIpv4 = (address: string) => /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];

/** A valid IPv6 address (isIP 6) as a 128-bit number; null for anything else. */
function ipv6Bits(address: string): bigint | null {
  let text = address.toLowerCase().replace(/%.*$/, "");
  // A dotted IPv4 tail ("::ffff:1.2.3.4") as two groups.
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}

/** `length` bits of a 128-bit address from bit `from` (0 = most significant). */
const bitsAt = (n: bigint, from: number, length: number): number => Number((n >> BigInt(128 - from - length)) & ((1n << BigInt(length)) - 1n));
const dottedIpv4 = (v: number) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join(".");

/**
 * The IPv4 addresses an IPv6 address may carry: IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96) and
 * IPv4-compatible (::/96) forms, NAT64 with the well-known prefix (64:ff9b::/96) and the local-use one (64:ff9b:1::/48,
 * at each place RFC 6052 allows for a prefix inside it: /48, /56, /64, /96), 6to4 (2002::/16), Teredo (2001::/32: server and
 * client) and ISATAP interface ids.
 */
export function embeddedIpv4(address: string): string[] {
  const n = ipv6Bits(address);
  if (n === null) return [];
  const out: number[] = [];
  const top = bitsAt(n, 0, 64);
  const word = (i: number) => bitsAt(n, i * 16, 16);
  if (top === 0 && (word(4) === 0 || word(4) === 0xffff) && (word(5) === 0 || word(5) === 0xffff)) out.push(bitsAt(n, 96, 32));
  if (word(0) === 0x64 && word(1) === 0xff9b && bitsAt(n, 32, 64) === 0) out.push(bitsAt(n, 96, 32));
  if (word(0) === 0x64 && word(1) === 0xff9b && word(2) === 1) {
    out.push((bitsAt(n, 48, 16) << 16) | bitsAt(n, 72, 16)); // /48
    out.push((bitsAt(n, 56, 8) << 24) | bitsAt(n, 72, 24)); // /56
    out.push(bitsAt(n, 72, 32)); // /64
    out.push(bitsAt(n, 96, 32)); // /96
  }
  if (word(0) === 0x2002) out.push(bitsAt(n, 16, 32));
  // Teredo (2001::/32): the server's address as is, the client's inverted.
  if (word(0) === 0x2001 && word(1) === 0) out.push(bitsAt(n, 32, 32), ~bitsAt(n, 96, 32));
  // ISATAP: an interface id of 0:5efe or 200:5efe (u/g bits aside) carries an IPv4 address after any /64.
  if ((word(4) & 0xfcff) === 0 && word(5) === 0x5efe) out.push(bitsAt(n, 96, 32));
  return [...new Set(out.map((v) => dottedIpv4(v >>> 0)))];
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family === 6) {
    const mapped = mappedIpv4(address);
    if (mapped) return blocked.check(mapped, "ipv4");
    return blocked.check(address, "ipv6");
  }
  return true;
}

export function isMetadataAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return metadata.check(address, "ipv4");
  if (family === 6) return metadata.check(address, "ipv6") || embeddedIpv4(address).some((v4) => metadata.check(v4, "ipv4"));
  return false;
}

/** Whether an address may not be called: always for metadata services, otherwise unless private networks are allowed. */
const refused = (address: string, allowPrivate: boolean) => isMetadataAddress(address) || (!allowPrivate && isPrivateAddress(address));

/** The guard refused a call. `always`: whatever the setting (a cloud metadata service, a bad URL), not only while private networks may not be called. */
export class FetchBlockedError extends Error {
  constructor(
    message: string,
    readonly always = false,
  ) {
    super(message);
  }
}

/** Why the guard refuses this URL before any DNS lookup, or null (names are checked once resolved). */
export function refusedBeforeLookup(url: URL, allowPrivate: boolean): string | null {
  if (url.protocol !== "http:" && url.protocol !== "https:") return `unsupported protocol ${url.protocol}`;
  if (url.username || url.password) return "credentials in URL are not allowed";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return isIP(host) && refused(host, allowPrivate) ? "blocked address: a private or reserved network" : null;
}

/** The guard's refusal behind this error (the error itself or one of its causes), or null. */
export function blockedBy(err: unknown): FetchBlockedError | null {
  for (let e = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) if (e instanceof FetchBlockedError) return e;
  return null;
}

export interface SafeFetchOptions {
  allowPrivate: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  accept?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Extra abort signal (e.g. the run's). */
  signal?: AbortSignal;
  /** Stop reading early once this returns true for the text received so far (for SSE responses). */
  stopWhen?: (bodySoFar: string) => boolean;
  userAgent?: string;
  /** Called before each request, redirects included; throwing stops before it is sent (a limit of requests). */
  onRequest?: (url: URL) => void;
}

export interface FetchedDocument {
  url: string;
  status: number;
  contentType: string;
  body: string;
  /** Raw response bytes (for binary documents such as PDF). */
  bytes: Buffer;
  /** Response headers (lower-case names). */
  headers: Record<string, string>;
}

/** User-Agent of requests that do not name their own (reading knowledge sources). */
export const DEFAULT_USER_AGENT = "m-ai-a-ingest/1.0 (+https://github.com/kukutx/m-ai-a; formerly embed-assistant-ingest)"; // the old name keeps site firewall rules written for it matching: alias until 1.0.48
let userAgent = DEFAULT_USER_AGENT;

/** Set from FETCH_USER_AGENT at start-up; null restores the built-in one. */
export function setFetchUserAgent(value: string | null | undefined): void {
  userAgent = value || DEFAULT_USER_AGENT;
}

/** The User-Agent sent when a request names none. */
export const fetchUserAgent = (): string => userAgent;

function makeAgent(allowPrivate: boolean, timeoutMs = 15_000): Agent {
  return new Agent({
    connect: {
      lookup(hostname, options, callback) {
        dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err) return callback(err, "", 0);
          const list = (Array.isArray(addresses) ? addresses : [addresses]) as LookupAddress[];
          // The resolved address is not named: errors reach admins and must not map the internal network.
          if (list.some((a) => refused(a.address, allowPrivate))) {
            const always = list.some((a) => refused(a.address, true));
            return callback(new FetchBlockedError(`blocked address: ${hostname} resolves to a private or reserved network`, always), "", 0);
          }
          if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
          const first = list[0]!;
          callback(null, first.address, first.family);
        });
      },
    },
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });
}

const agents = new Map<boolean, Agent>();
/** Model servers may take a while to load a model before the first byte, and pause while thinking. */
const slowAgents = new Map<boolean, Agent>();

/**
 * A `fetch` for long streaming calls to addresses an admin typed in (a model server): the same
 * address checks as safeFetch at connect time, no redirects, no size limit, 2-minute timeouts.
 */
export function guardedFetch(allowPrivate: boolean): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const why = refusedBeforeLookup(url, allowPrivate);
    if (why) throw new FetchBlockedError(why, refusedBeforeLookup(url, true) !== null);
    let agent = slowAgents.get(allowPrivate);
    if (!agent) slowAgents.set(allowPrivate, (agent = makeAgent(allowPrivate, 120_000)));
    return (await undiciFetch(input as never, { ...(init as object), dispatcher: agent, redirect: "error" })) as unknown as Response;
  }) as typeof fetch;
}

const decoded = (bytes: Buffer) => ({ bytes, body: bytes.toString("utf8") });

export async function safeFetch(rawUrl: string, opts: SafeFetchOptions): Promise<FetchedDocument> {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const agent = agents.get(opts.allowPrivate) ?? makeAgent(opts.allowPrivate);
  agents.set(opts.allowPrivate, agent);
  let url = new URL(rawUrl);
  const origin = url.origin;
  const method = (opts.method ?? "GET").toUpperCase();
  // Only safe methods follow redirects (a redirected POST could replay a side effect elsewhere).
  const maxRedirects = method === "GET" || method === "HEAD" ? (opts.maxRedirects ?? 5) : 0;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const why = refusedBeforeLookup(url, opts.allowPrivate);
    if (why) throw new FetchBlockedError(why, refusedBeforeLookup(url, true) !== null);
    opts.onRequest?.(url);
    const res = await undiciFetch(url, {
      dispatcher: agent,
      redirect: "manual",
      method,
      signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 20_000)]) : AbortSignal.timeout(opts.timeoutMs ?? 20_000),
      headers: {
        ...injectTraceHeaders({}),
        // Caller headers may carry secrets or identity: never send them to another origin after a redirect.
        ...(url.origin === origin ? opts.headers : {}),
        "user-agent": opts.userAgent ?? userAgent,
        accept: opts.accept ?? "text/html,application/xhtml+xml,text/plain,text/markdown;q=0.9,*/*;q=0.5",
      },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
    });
    if (maxRedirects > 0 && res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel();
      // One more redirect than allowed (a loop, most often): say so, rather than hand on the redirect itself.
      if (hop === maxRedirects) break;
      url = new URL(res.headers.get("location")!, url);
      continue;
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) {
      await res.body?.cancel();
      throw new FetchBlockedError(`response too large (${declared} bytes)`);
    }
    let received = 0;
    const chunks: Uint8Array[] = [];
    if (res.body) {
      for await (const chunk of res.body) {
        received += chunk.byteLength;
        if (received > maxBytes) throw new FetchBlockedError(`response exceeds ${maxBytes} bytes`);
        chunks.push(chunk);
        // Leaving the loop cancels the stream (servers may keep an SSE stream open).
        if (opts.stopWhen && opts.stopWhen(Buffer.concat(chunks).toString("utf8"))) break;
      }
    }
    return {
      url: url.toString(),
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      ...decoded(Buffer.concat(chunks)),
      headers: Object.fromEntries(res.headers),
    };
  }
  throw new FetchBlockedError("too many redirects");
}

/** Conditional request headers from the validators a server sent with an earlier response. */
export function conditionalHeaders(known: { etag?: string | null | undefined; last_modified?: string | null | undefined } | null | undefined): Record<string, string> {
  const h: Record<string, string> = {};
  if (known?.etag) h["if-none-match"] = known.etag;
  if (known?.last_modified) h["if-modified-since"] = known.last_modified;
  return h;
}
