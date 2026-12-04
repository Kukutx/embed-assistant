/**
 * Why a call to an address an admin entered failed (webhooks, MCP servers, APIs, model servers),
 * as a stable code with a short message for people. Never the other server's own answer: that
 * may hold anything, and goes to the server logs only.
 */
import { FetchBlockedError } from "../knowledge/safeFetch.js";

/**
 * The setting that lets a kind of call reach private networks: knowledge sources (websites,
 * sitemaps, pages, APIs) obey INGEST_…, everything else (models, webhooks, MCP, actions, sign-in) OUTBOUND_….
 */
export type PrivateNetworkSetting = "INGEST_ALLOW_PRIVATE_NETWORKS" | "OUTBOUND_ALLOW_PRIVATE_NETWORKS";

/** A private address refused while `setting` is off. */
export const privateNetworkMessage = (setting: PrivateNetworkSetting) =>
  `This address is on a private network, which the server does not call by default (${setting}=true allows it).`;

export type OutboundCode = "unreachable" | "timeout" | "http_error" | "tls" | "blocked_address" | "bad_response";

export interface OutboundProblem {
  code: OutboundCode;
  /** The HTTP status, for `http_error`. */
  status?: number;
  message: string;
}

/** The error and its causes (fetch hides the network error in `cause`). */
function links(err: unknown): { code: string; message: string; name: string; blocked: boolean; always: boolean }[] {
  const out = [];
  let e: unknown = err;
  for (let i = 0; i < 5 && e; i++) {
    const x = e as { code?: unknown; message?: unknown; name?: unknown; cause?: unknown };
    out.push({
      code: typeof x.code === "string" ? x.code : "",
      message: typeof x.message === "string" ? x.message : String(e),
      name: typeof x.name === "string" ? x.name : "",
      blocked: e instanceof FetchBlockedError,
      always: e instanceof FetchBlockedError && e.always,
    });
    e = x.cause;
  }
  return out;
}

const TLS_CODE = /^(?:CERT_|ERR_TLS|ERR_SSL|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|HOSTNAME_MISMATCH|ERR_OSSL)/;
const TIMEOUT_CODE = /^(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/;

export const httpProblem = (status: number): OutboundProblem => ({ code: "http_error", status, message: `The server answered with HTTP ${status}.` });

/** `setting`: the one that applies to this call (see PrivateNetworkSetting). */
export function outboundProblem(err: unknown, allowPrivate = false, setting: PrivateNetworkSetting = "OUTBOUND_ALLOW_PRIVATE_NETWORKS"): OutboundProblem {
  const chain = links(err);
  const text = chain.map((l) => l.message).join(" ");
  if (chain.some((l) => l.blocked || /blocked address/i.test(l.message)) && /blocked address|private or reserved/i.test(text)) {
    return {
      code: "blocked_address",
      // A cloud metadata service is refused whatever the setting.
      message: allowPrivate || chain.some((l) => l.always) ? "This address is reserved (for example a cloud metadata service) and is never called." : privateNetworkMessage(setting),
    };
  }
  if (chain.some((l) => l.name === "TimeoutError" || TIMEOUT_CODE.test(l.code)) || /timed? ?out|timeout|within \d+ ms/i.test(text)) {
    return { code: "timeout", message: "The server did not answer in time." };
  }
  if (chain.some((l) => TLS_CODE.test(l.code)) || /certificate|self[- ]signed|\bssl\b|\btls\b/i.test(text)) {
    return { code: "tls", message: "The server's secure connection could not be verified (check its TLS certificate)." };
  }
  if (chain.some((l) => l.blocked)) {
    return { code: "bad_response", message: "The server's answer could not be used (too large, or too many redirects)." };
  }
  // The network error's code (ECONNREFUSED, ENOTFOUND...) says what to check; it holds nothing of the server's.
  const net = chain.map((l) => l.code).find((c) => /^E[A-Z_]+$/.test(c));
  return { code: "unreachable", message: `The server could not be reached${net ? ` (${net})` : ""}: check the address and that the server is online.` };
}
