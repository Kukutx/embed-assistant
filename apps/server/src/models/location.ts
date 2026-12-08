// Where a model sends the data: a server on this network, or a service outside it.
import { isIPv4 } from "node:net";
import type { DataLocation } from "@embed-assistant/protocol";
import { parse } from "tldts";

/** Where a Claude connection without an address of its own sends the data: Anthropic's API. */
export const ANTHROPIC_API_URL = "https://api.anthropic.com";

/** Loopback (0.0.0.0 too: it reaches this host), 10/8, 172.16/12, 192.168/16, 169.254/16. */
function localIPv4(a: number[]): boolean {
  const [x = -1, y = -1] = a;
  if (a.every((n) => n === 0)) return true;
  return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
}

/** The eight 16-bit words of an IPv6 address, or null. */
function ipv6Words(host: string): number[] | null {
  let text = host;
  const v4 = /:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    if (!isIPv4(v4[1]!)) return null;
    const [a, b, c, d] = v4[1]!.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, -v4[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const parts = text.split("::");
  if (parts.length > 2) return null;
  const read = (s: string) => (s ? s.split(":") : []);
  const head = read(parts[0]!);
  const tail = parts.length === 2 ? read(parts[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (parts.length === 2 ? fill < 1 : fill !== 0) return null;
  const words = [...head, ...new Array<string>(parts.length === 2 ? fill : 0).fill("0"), ...tail];
  if (words.some((w) => !/^[0-9a-f]{1,4}$/.test(w))) return null;
  return words.map((w) => parseInt(w, 16));
}

/** ::1 and :: (this host), fc00::/7, fe80::/10, and IPv4-mapped forms of the local IPv4 ranges. */
function localIPv6(w: number[]): boolean {
  const zeros = (n: number) => w.slice(0, n).every((x) => x === 0);
  if (zeros(7) && (w[7] === 1 || w[7] === 0)) return true;
  if ((w[0]! & 0xfe00) === 0xfc00 || (w[0]! & 0xffc0) === 0xfe80) return true;
  if (zeros(5) && w[5] === 0xffff) return localIPv4([w[6]! >> 8, w[6]! & 255, w[7]! >> 8, w[7]! & 255]);
  return false;
}

/**
 * A model server on this network, by an allowlist: loopback and private addresses (IPv4, IPv6 and
 * IPv4-mapped forms, 0.0.0.0 and ::), `localhost`, `host.docker.internal`, names ending in `.local`,
 * and names without a dot (a container service such as `ollama`) that are not a top-level domain
 * (`ai`, `dev`). A name ending in a dot is looked up as written, in public DNS: outside. Everything
 * else is outside, overlay networks such as Tailscale (100.64/10) included: the *_PRIVATE settings
 * cover those. An address on this network that forwards elsewhere still counts by its address.
 */
export function isLocalModelUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (host.endsWith(".")) return false;
  if (host.startsWith("[")) {
    const w = ipv6Words(host.slice(1, -1));
    return w !== null && localIPv6(w);
  }
  if (isIPv4(host)) return localIPv4(host.split(".").map(Number));
  if (host === "localhost" || host === "host.docker.internal") return true;
  if (/^[a-z0-9_-]+$/.test(host)) return parse(host).isIcann !== true;
  return /^(?:[a-z0-9_-]+\.)+local$/.test(host);
}

/** A model's address and the operator's explicit say (`private` in models.json, *_PRIVATE, a connection's trust). */
export interface Placed {
  provider?: string;
  baseUrl?: string | null | undefined;
  /** true: may get a private assistant's data even outside this network; false: counts as outside. */
  privateOverride?: boolean | undefined;
  /** Counts as outside whatever its address (a console connection while private addresses may not be called). */
  outside?: boolean | undefined;
}

const isBuiltin = (d: Placed) => d.provider === "builtin" || d.provider === "builtin-extractive";

/**
 * Where a deployment sends the data: the built-in quoting mode stays here; a model server by its
 * address, unless the operator says it is outside. No address means the provider's own cloud API.
 * Claude runs only at Anthropic: a local address in front of it is a relay, so it is outside too.
 */
export function dataLocation(d: Placed): DataLocation {
  if (isBuiltin(d)) return "network";
  if (d.outside || d.privateOverride === false || d.provider === "anthropic") return "external";
  return isLocalModelUrl(d.baseUrl) ? "network" : "external";
}

/** How private a model is: on this network, outside but trusted for private data, or outside. */
export type PrivacyClass = "network" | "trusted" | "external";

const RANK: Record<PrivacyClass, number> = { network: 0, trusted: 1, external: 2 };
/** Every class, the most private first. */
export const PRIVACY_CLASSES: readonly PrivacyClass[] = ["network", "trusted", "external"];

export function privacyClass(d: Placed): PrivacyClass {
  if (dataLocation(d) === "network") return "network";
  return d.privateOverride === true ? "trusted" : "external";
}

/** The least private of these classes (network when there are none). */
export function worstClass(list: PrivacyClass[]): PrivacyClass {
  return list.reduce<PrivacyClass>((w, c) => (RANK[c] > RANK[w] ? c : w), "network");
}

/** The more private of two classes. */
export const mostPrivate = (a: PrivacyClass, b: PrivacyClass): PrivacyClass => (RANK[a] <= RANK[b] ? a : b);

/**
 * True when a model of class `a` may get what is limited to class `b`: network < trusted < external.
 * Data held on this network never goes to a trusted outside service, nor beyond it.
 */
export const atMost = (a: PrivacyClass, b: PrivacyClass): boolean => RANK[a] <= RANK[b];
