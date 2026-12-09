/**
 * Website crawling: start from one page and follow links, for sites without a
 * sitemap. Stays on the start page's origin and under its folder
 * (https://x.example/help/ crawls /help/...), honours robots.txt for `*` and
 * our own agent, and skips assets that cannot hold an answer.
 */
import { DEFAULT_USER_AGENT, fetchUserAgent, safeFetch } from "./safeFetch.js";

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

export async function fetchRobots(origin: string, opts: { allowPrivate: boolean }): Promise<Robots> {
  try {
    const res = await safeFetch(`${origin}/robots.txt`, { ...opts, accept: "text/plain,*/*;q=0.5", maxBytes: 512 * 1024 });
    return res.status < 400 ? parseRobots(res.body) : { allow: [], disallow: [], sitemaps: [] };
  } catch {
    return { allow: [], disallow: [], sitemaps: [] };
  }
}

/**
 * Visit pages breadth-first from `seeds` with `concurrency` requests at a time,
 * up to `maxPages`. `visit` fetches and stores one page and returns its links; it handles
 * its own page errors, so an error it throws ends the crawl. Returns how many pages were visited.
 */
export async function crawl(
  seeds: string[],
  o: { maxPages: number; concurrency?: number; accept: (url: string) => boolean },
  visit: (url: string) => Promise<string[]>,
): Promise<number> {
  const concurrency = o.concurrency ?? 4;
  const queued = new Set<string>();
  const queue: string[] = [];
  const add = (u: string | null) => {
    if (!u || queued.has(u) || queued.size >= o.maxPages * 5 || !o.accept(u)) return;
    queued.add(u);
    queue.push(u);
  };
  seeds.forEach((s) => add(normalizeUrl(s)));
  let visited = 0;
  let inFlight = 0;
  /** The first error a visit threw: no new visits start, and the crawl rejects with it once in-flight ones settle. */
  let failure: { error: unknown } | null = null;
  await new Promise<void>((resolve, reject) => {
    const pump = () => {
      while (!failure && inFlight < concurrency && queue.length && visited < o.maxPages) {
        const url = queue.shift()!;
        visited++;
        inFlight++;
        visit(url)
          .then((links) => links.forEach((l) => add(normalizeUrl(l, url))))
          .catch((error: unknown) => {
            failure ??= { error };
          })
          .finally(() => {
            inFlight--;
            pump();
          });
      }
      if (inFlight === 0) {
        if (failure) reject(failure.error);
        else resolve();
      }
    };
    pump();
  });
  return visited;
}
