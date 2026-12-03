import { normalizeOrigin, wildcardOrigin } from "@embed-assistant/protocol";
import { parse } from "tldts";

/**
 * Browser origin check for public widget endpoints.
 * - No Origin header (server-to-server, curl): allowed; abuse is bounded by rate limits and budgets.
 * - Allowed list must match exactly (scheme://host[:port], compared normalized: lower case, no default
 *   port, no trailing slash), contain "*", or hold a wildcard host (https://*.example.com) that
 *   covers the origin's host. A wildcard on a public suffix (https://*.co.uk) matches nothing.
 * - An empty list allows no browser origin (fail closed).
 */
export function isOriginAllowed(origin: string | undefined, allowed: readonly string[]): boolean {
  if (!origin) return true;
  if (allowed.includes("*")) return true;
  const normalized = normalizeOrigin(origin).toLowerCase();
  return allowed.some((a) => {
    const entry = normalizeOrigin(a).toLowerCase();
    return entry === normalized || matchesWildcard(normalized, entry);
  });
}

/**
 * True for a wildcard entry whose domain is a public suffix (Public Suffix List, private section
 * included): https://*.co.uk or https://*.github.io would let anyone's site in.
 */
export function publicSuffixWildcard(entry: string): boolean {
  const w = wildcardOrigin(normalizeOrigin(entry).toLowerCase());
  if (!w) return false;
  const p = parse(w.suffix, { allowPrivateDomains: true });
  return p.domain === null || p.publicSuffix === w.suffix;
}

/**
 * A subdomain of the entry's domain at any depth (not the domain itself), with the same scheme and port.
 * Not one under a public suffix inside that domain: https://*.amazonaws.com does not cover
 * bucket.s3.amazonaws.com, where anyone can have a site.
 */
function matchesWildcard(origin: string, entry: string): boolean {
  const w = wildcardOrigin(entry);
  if (!w || !origin.startsWith(w.scheme) || publicSuffixWildcard(entry)) return false;
  const rest = origin.slice(w.scheme.length);
  if (w.port ? !rest.endsWith(w.port) : /:\d+$/.test(rest)) return false;
  const host = w.port ? rest.slice(0, -w.port.length) : rest;
  if (!host.endsWith(`.${w.suffix}`)) return false;
  const sub = host.slice(0, -(w.suffix.length + 1));
  if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(sub)) return false;
  const suffix = parse(host, { allowPrivateDomains: true }).publicSuffix ?? "";
  return !suffix.endsWith(`.${w.suffix}`);
}
