/**
 * Website crawling: start from one page and follow links, for sites without a
 * sitemap. Stays on the start page's origin and under its folder
 * (https://x.example/help/ crawls /help/...), honours robots.txt for `*` and
 * our own agent, and skips assets that cannot hold an answer.
 */
import { blockedBy, DEFAULT_USER_AGENT, fetchUserAgent, safeFetch } from "./safeFetch.js";

export const CRAWLER_AGENT = "m-ai-a";
/** Rules sites wrote for our name before 1.0.45 apply to us as well (robots.txt and meta tags), until 1.0.48. */
export const OLD_CRAWLER_AGENT = "embed-assistant"; // alias until 1.0.48

/** Names robots.txt rules may use for us: ours, and the product name of FETCH_USER_AGENT when set (its text before "/"). */
export function crawlerNames(ua = fetchUserAgent()): string[] {
  const product = ua.split(/[\s/]/)[0]!.toLowerCase();
  return ua !== DEFAULT_USER_AGENT && product && product !== CRAWLER_AGENT ? [CRAWLER_AGENT, product] : [CRAWLER_AGENT];
}

const ASSET = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|css|js|mjs|map|woff2?|ttf|otf|eot|zip|gz|tgz|rar|7z|tar|dmg|exe|msi|apk|mp[34]|m4a|wav|ogg|webm|mov|avi|xml|rss|atom|ics|json)$/i;
/** Query parameters that only track a visit; dropped so one page is fetched once. */
const TRACKING = /^(utm_\w+|gclid|fbclid|msclkid|mc_cid|mc_eid|ref|_ga)$/i;

export interface Robots {
  allow: string[];
  disallow: string[];
  sitemaps: string[];
}

/**
 * The rules of the most specific group that applies to us: our User-Agent's name (FETCH_USER_AGENT),
 * else `m-ai-a` (or its old name), else `*`. Groups naming the same of these are combined (RFC 9309); groups
 * naming different ones are not, so a site's rules for this server are not narrowed by those for
 * every m-ai-a.
 */
export function parseRobots(txt: string): Robots {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  const sitemaps: string[] = [];
  let current: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === "user-agent") {
      if (!lastWasAgent || !current) groups.push((current = { agents: [], allow: [], disallow: [] }));
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "allow" && value) current.allow.push(value);
    if (key === "disallow" && value) current.disallow.push(value);
  }
  // Most specific first: the operator's name, then ours, then any crawler.
  const names = crawlerNames().reverse();
  const alike = (name: string) => (name === CRAWLER_AGENT ? [CRAWLER_AGENT, OLD_CRAWLER_AGENT] : [name]);
  const naming = (name: string) => groups.filter((g) => g.agents.some((a) => a !== "*" && alike(name).some((n) => n.startsWith(a))));
  const chosen = names.map(naming).find((list) => list.length) ?? groups.filter((g) => g.agents.includes("*"));
  return { allow: chosen.flatMap((g) => g.allow), disallow: chosen.flatMap((g) => g.disallow), sitemaps };
}

function ruleMatches(rule: string, path: string): boolean {
  const anchored = rule.endsWith("$");
  const body = (anchored ? rule.slice(0, -1) : rule).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${body.join(".*")}${anchored ? "$" : ""}`).test(path);
}

/** Longest matching rule wins; Allow wins a tie (RFC 9309). */
export function robotsAllows(robots: Robots, pathAndQuery: string): boolean {
  let best = -1;
  let allowed = true;
  for (const r of robots.disallow) if (ruleMatches(r, pathAndQuery) && r.length > best) [best, allowed] = [r.length, false];
  for (const r of robots.allow) if (ruleMatches(r, pathAndQuery) && r.length >= best) [best, allowed] = [r.length, true];
  return allowed;
}

/** One spelling per page: no fragment, no tracking parameters. Null for non-web links. */
export function normalizeUrl(href: string, base?: string): string | null {
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  return u.toString();
}

/** The folder a crawl stays in: the start URL's directory on its origin. */
export function crawlScope(start: string): { origin: string; prefix: string } {
  const u = new URL(start);
  return { origin: u.origin, prefix: u.pathname.endsWith("/") ? u.pathname : u.pathname.replace(/[^/]*$/, "") };
}

export function inScope(url: string, scope: { origin: string; prefix: string }): boolean {
  const u = new URL(url);
  return u.origin === scope.origin && u.pathname.startsWith(scope.prefix) && !ASSET.test(u.pathname);
}

/** robots.txt answered a server error or 429: the site's rules are unknown. */
export class RobotsUnreachable extends Error {}

/** The site did not answer at all (no connection, no answer in time, a certificate not verified): nothing may be read. */
export class SiteUnreachable extends Error {}

/** Network error codes (Node, undici) in plain words. */
const NO_ANSWER = new Map<string, string>([
  ["ETIMEDOUT", "no answer in time"],
  ["UND_ERR_CONNECT_TIMEOUT", "no answer in time"],
  ["UND_ERR_HEADERS_TIMEOUT", "no answer in time"],
  ["UND_ERR_BODY_TIMEOUT", "no answer in time"],
  ["ERR_TLS_HANDSHAKE_TIMEOUT", "no answer in time"],
  ["ECONNREFUSED", "the connection was refused"],
  ["ENOTFOUND", "the name was not found"],
  ["EAI_AGAIN", "the name could not be looked up for now"],
  ["ECONNRESET", "the connection was closed"],
  ["UND_ERR_SOCKET", "the connection was closed"],
  ["EHOSTUNREACH", "the network does not reach it"],
  ["ENETUNREACH", "the network does not reach it"],
]);
/** Certificate checks that failed (Node's TLS and OpenSSL codes). */
const CERTIFICATE = /^(?:CERT_|ERR_TLS_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|HOSTNAME_MISMATCH$)/;

/**
 * Why a request got no answer, in plain words. Read from the error codes and names of the error and its causes
 * (fetch keeps the network error in a cause), never from message text: a host name such as ssl.invalid or
 * timeout.invalid is in the message. A code without words follows "no connection".
 */
export function whyNoAnswer(err: unknown): string {
  const chain: { code: string; name: string }[] = [];
  for (let e = err, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const x = e as { code?: unknown; name?: unknown };
    chain.push({ code: typeof x.code === "string" ? x.code : "", name: typeof x.name === "string" ? x.name : "" });
  }
  const known = chain.find((l) => NO_ANSWER.has(l.code));
  if (known) return NO_ANSWER.get(known.code)!;
  if (chain.some((l) => l.name === "TimeoutError" || l.name === "AbortError")) return "no answer in time";
  if (chain.some((l) => CERTIFICATE.test(l.code))) return "its TLS certificate could not be verified";
  if (chain.some((l) => l.code.startsWith("ERR_SSL_"))) return "the secure connection could not be set up";
  const other = chain.find((l) => /^[A-Z][A-Z0-9_]{2,}$/.test(l.code));
  return other ? `no connection: ${other.code}` : "no connection";
}

/**
 * The site's robots.txt rules. One the site does not have (a 4xx) sets none (RFC 9309, "unavailable"), as one the
 * guard refuses (the start page is refused the same, with the guard's words). One that answers a server error or
 * 429 throws RobotsUnreachable (RFC 9309, "unreachable": nothing may be crawled); a site that does not answer at all
 * throws SiteUnreachable, with its cause.
 */
export async function fetchRobots(origin: string, opts: { allowPrivate: boolean; timeoutMs?: number }): Promise<Robots> {
  let res: Awaited<ReturnType<typeof safeFetch>>;
  try {
    res = await safeFetch(`${origin}/robots.txt`, { ...opts, accept: "text/plain,*/*;q=0.5", maxBytes: 512 * 1024 });
  } catch (err) {
    if (blockedBy(err)) return { allow: [], disallow: [], sitemaps: [] };
    // Nothing answered: the address or the site is the problem, not its robots.txt.
    throw new SiteUnreachable(`the site does not answer at ${origin} (${whyNoAnswer(err)}), so no page was read and nothing changed`);
  }
  // 429 asks to come back later, as a server error does.
  if (res.status >= 500 || res.status === 429) throw new RobotsUnreachable(`robots.txt answered HTTP ${res.status}`);
  return res.status < 400 ? parseRobots(res.body) : { allow: [], disallow: [], sitemaps: [] };
}

/**
 * Visit pages from `seeds` with `concurrency` requests at a time, up to `maxPages`, in an order that does not
 * depend on how fast pages answer, so two crawls of an unchanged site read the same pages: the seeds in their
 * order first (the start page, then the pages of the site's sitemaps in sitemap order), then level by level the
 * pages linked from the level before, each level by address. `visit` fetches and stores one page and returns its
 * links; it handles its own page errors, so an error it throws ends the crawl. Returns how many pages were visited,
 * and `more` when it stopped at `maxPages` with pages found that it did not visit.
 */
export async function crawl(
  seeds: string[],
  o: { maxPages: number; concurrency?: number; accept: (url: string) => boolean },
  visit: (url: string) => Promise<string[]>,
): Promise<{ visited: number; more: boolean }> {
  const concurrency = o.concurrency ?? 4;
  const queued = new Set<string>();
  /** The addresses of `urls` not queued yet that the crawl may visit, in order; at most 5 times maxPages are kept. */
  const enqueue = (urls: (string | null)[]): string[] => {
    const level: string[] = [];
    for (const u of urls) {
      if (!u || queued.has(u) || queued.size >= o.maxPages * 5 || !o.accept(u)) continue;
      queued.add(u);
      level.push(u);
    }
    return level;
  };
  let level = enqueue(seeds.map((s) => normalizeUrl(s)));
  let visited = 0;
  while (level.length) {
    const batch = level.slice(0, o.maxPages - visited);
    const links = await visitAll(batch, concurrency, visit);
    visited += batch.length;
    if (batch.length < level.length) return { visited, more: true };
    // Code-unit order, the same on every server whatever its locale.
    const found = [...new Set(batch.flatMap((url, i) => links[i]!.map((l) => normalizeUrl(l, url))))].filter((u): u is string => !!u).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    level = enqueue(found);
    if (visited >= o.maxPages) return { visited, more: level.length > 0 };
  }
  return { visited, more: false };
}

/**
 * Visits `urls` in their order, `concurrency` at a time, and returns the links of each, by position. After the
 * first error a visit throws, no new visit starts, and it rejects with that error once those under way settle.
 */
function visitAll(urls: string[], concurrency: number, visit: (url: string) => Promise<string[]>): Promise<string[][]> {
  const links: string[][] = new Array(urls.length);
  let next = 0;
  let inFlight = 0;
  let failure: { error: unknown } | null = null;
  return new Promise((resolve, reject) => {
    const pump = () => {
      while (!failure && inFlight < concurrency && next < urls.length) {
        const i = next++;
        inFlight++;
        visit(urls[i]!)
          .then((l) => {
            links[i] = l;
          })
          .catch((error: unknown) => {
            failure ??= { error };
          })
          .finally(() => {
            inFlight--;
            pump();
          });
      }
      if (inFlight === 0 && (failure || next >= urls.length)) {
        if (failure) reject(failure.error);
        else resolve(links);
      }
    };
    pump();
  });
}
