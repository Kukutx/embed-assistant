#!/usr/bin/env node
// Deployment check: tests a running embed-assistant server from this computer, the way a visitor's
// browser reaches it (public address, HTTPS, proxy, CORS). Node 20+, no dependencies.
//
//   node scripts/smoke.mjs https://assistant.example.com --widget wgt_… --origin https://www.example.com
//
// It changes nothing on the server but test conversations, deleted at once. See docs/operations.md,
// "Checking a deployment".
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const USAGE = `Checks a deployed embed-assistant server from this computer, the way a visitor's
browser reaches it: public address, HTTPS, proxy, CORS, streaming. It only creates
test conversations, deleted at once.

Usage:
  node scripts/smoke.mjs <server address> [--widget <id> --origin <site>] [options]

  <server address>     public address of the server, e.g. https://assistant.example.com  (SMOKE_URL)
  --widget <id>        a widget id (wgt_...), from Widgets > Embed in the console         (SMOKE_WIDGET)
  --origin <site>      a website in that widget's Allowed websites                       (SMOKE_ORIGIN)
  --ask <question>     also ask one real question: costs one AI model call                (SMOKE_ASK)
  --user-token <jwt>   a user token, for widgets limited to signed-in users;              (SMOKE_USER_TOKEN)
                       better in the variable, so it stays out of the shell history
  --loader <url>       where the site loads loader.js from, if not from the server (CDN)  (SMOKE_LOADER)
  --timeout <seconds>  limit for each request (default 10)                                (SMOKE_TIMEOUT)
  --json               results as JSON, for monitoring                                    (SMOKE_JSON=1)

Exit status: 0 when no check failed (warnings allowed), 1 when one failed, 2 for a usage error.`;

/** A site no widget lists: the reserved .invalid domain belongs to nobody. */
export const OTHER_SITE = "https://not-allowed.invalid";
/** First data on an event stream: on time within STREAM_OK_MS, given up after STREAM_WAIT_MS. */
export const STREAM_OK_MS = 2000;
export const STREAM_WAIT_MS = 5000;
/** How long --ask waits for the whole answer. */
const ANSWER_WAIT_MS = 180_000;

/**
 * The quotes-only line of --ask (an answer without an AI model) holds this text, which scripts look
 * for: keep "no AI model answered" and "only quotes" in it.
 */
export const QUOTES_ONLY_MARKER = "no AI model answered, only quotes from the sources";

// Hints describe the fix or name the setting: release packages do not ship the docs folder.
const BUFFER_HINT = "Turn off response buffering for event streams (text/event-stream) at the proxy (nginx: proxy_buffering off, and a long proxy_read_timeout)";
const CORS_HINT = "The proxy must pass the Origin header and the server's Access-Control-* headers unchanged (no CORS rules of its own)";

const ok = (message, data) => ({ status: "OK", message, data });
const warn = (message, hint, data) => ({ status: "WARN", message, hint, data });
const fail = (message, hint, data) => ({ status: "FAIL", message, hint, data });
const skip = (message) => ({ status: "SKIP", message });
const secs = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const enc = encodeURIComponent;

class UsageError extends Error {}

/** The address without a trailing slash; throws for anything but http(s). */
export function normalBase(raw) {
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError(`not an http(s) address: ${raw}`);
  return u.origin + u.pathname.replace(/\/+$/, "");
}

/** "loopback", "private" (local network, link-local, carrier NAT, unique local) or "public". */
export function addressKind(ip) {
  let a = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) a = mapped[1];
  if (isIP(a) === 4) {
    const [x, y] = a.split(".").map(Number);
    if (x === 127) return "loopback";
    if (x === 10 || x === 0 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127)) return "private";
    return "public";
  }
  if (a === "::1") return "loopback";
  if (a === "::" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a)) return "private";
  return "public";
}

const hostOf = (url) => new URL(url).hostname.replace(/^\[|\]$/g, "");
const isLocalName = (host) => host === "localhost" || host.endsWith(".localhost");

async function addresses(host) {
  if (isIP(host)) return [host];
  try {
    return (await lookup(host, { all: true })).map((a) => a.address);
  } catch {
    return [];
  }
}

/** A request that got no answer, in plain words, with what to do. */
export function networkProblem(err, url, timeoutMs) {
  const { host, hostname } = new URL(url);
  const cause = err?.cause ?? err;
  if (["TimeoutError", "AbortError"].includes(cause?.name) || ["TimeoutError", "AbortError"].includes(err?.name)) {
    return { message: `no answer from ${host} within ${secs(timeoutMs)}`, hint: "Check that the server runs and that no firewall stops this computer" };
  }
  const code = String(cause?.code ?? cause?.cause?.code ?? "");
  const reason = String(cause?.message ?? err);
  if (["ENOTFOUND", "EAI_AGAIN", "EAI_NODATA", "EAI_NONAME"].includes(code)) {
    return { message: `the name ${hostname} does not resolve (DNS)`, hint: "Check the address, and the DNS record of the server's name" };
  }
  if (code === "ECONNREFUSED") {
    return { message: `${host} refuses the connection: nothing listens on that port, or a firewall refuses it`, hint: "Check that the server, or the proxy in front of it, runs and listens on that port" };
  }
  if (["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "ENETUNREACH", "EHOSTUNREACH"].includes(code)) {
    return { message: `${host} cannot be reached (no route, or the connection times out)`, hint: "Check the firewall and the network rules (ports 80 and 443)" };
  }
  if (code === "CERT_HAS_EXPIRED") {
    return { message: `the HTTPS certificate of ${hostname} has expired`, hint: "Renew it (Caddy and most proxies renew it by themselves: check their log)" };
  }
  if (["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code)) {
    return {
      message: `the HTTPS certificate of ${hostname} is not trusted (self-signed, or from a private authority)`,
      hint: "Visitors' browsers refuse it too, unless their computers trust that authority; if they do (a company authority), run the check with NODE_EXTRA_CA_CERTS=<that authority's .pem file>",
    };
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return { message: `the HTTPS certificate is not for ${hostname}`, hint: "Get a certificate for this name, or use the name it was issued for" };
  }
  if (code === "EPROTO" || code.startsWith("ERR_SSL_") || /ssl|tls/i.test(reason)) {
    return { message: `the HTTPS handshake with ${host} failed (${reason}): does that port serve plain http?`, hint: "Use the server's https address (port 443 behind the proxy)" };
  }
  if (["ECONNRESET", "UND_ERR_SOCKET", "EPIPE"].includes(code)) {
    return { message: `${host} closed the connection before answering`, hint: "Check the proxy's log" };
  }
  return { message: `cannot reach ${host}: ${reason}${code ? ` (${code})` : ""}`, hint: "Check the address and the network" };
}

/** An HTTP answer in a few words: the server's error, a redirect, or a page from someone else. */
function answered(r) {
  if (!r) return "nothing";
  const e = r.json?.error;
  if (e?.code) return `HTTP ${r.status} ${e.code}: ${e.message}`;
  if (r.status >= 300 && r.status < 400) return `HTTP ${r.status}, a redirect to ${r.headers.get("location") ?? "nowhere"}`;
  if (/html/i.test(r.headers.get("content-type") ?? "")) return `HTTP ${r.status} with a web page (not from embed-assistant: a proxy, or another site?)`;
  const text = (r.text ?? "").trim().replace(/\s+/g, " ").slice(0, 100);
  return `HTTP ${r.status}${text ? `: ${text}` : ""}`;
}

/** What is wrong with a response's Access-Control-Allow-Origin for a page on `origin`, or null. */
function corsProblem(r, origin) {
  const acao = r.headers.get("access-control-allow-origin");
  if (!acao) return "has no Access-Control-Allow-Origin header";
  if (acao === "*" || acao === origin) return null;
  if (acao.includes(",")) return `has two Access-Control-Allow-Origin values (${acao}): something in front of the server adds its own`;
  return `allows only ${acao} (Access-Control-Allow-Origin)`;
}

/** Seconds of Cache-Control max-age (s-maxage counts for shared caches); a year for immutable; null without. */
function cacheSeconds(header) {
  const h = (header ?? "").toLowerCase();
  if (/\bimmutable\b/.test(h)) return 365 * 86400;
  const m = /\bs-maxage=(\d+)/.exec(h) ?? /\bmax-age=(\d+)/.exec(h);
  return m ? Number(m[1]) : null;
}
const age = (s) => (s >= 86400 ? `${Math.round(s / 86400)} days` : s >= 3600 ? `${Math.round(s / 3600)} hours` : `${Math.round(s / 60)} min`);

/** The chat UI file the loader loads (assistant.<hash>.js), or null. */
export function appFileName(loaderText) {
  return /assistant\.[0-9a-f]{8,}\.js/.exec(loaderText ?? "")?.[0] ?? null;
}

/**
 * True when a proxy held the events back and let them through in one burst: the server wrote
 * them over at least a second (their timestamps), but they arrived within a quarter of that time.
 */
export function burst(events) {
  if (events.length < 3) return false;
  const written = Date.parse(events.at(-1).ts) - Date.parse(events[0].ts);
  const arrived = events.at(-1).at - events[0].at;
  return written >= 1000 && arrived < written / 4;
}

/**
 * Where the server's name points (`ips`): this computer, a public address, or a private one,
 * which visitors of a public site (`siteIps`) cannot reach.
 */
export function addressFinding(host, ips, origin, siteIps) {
  if (!ips.length) return skip(`${host} could not be looked up from here`);
  const kinds = ips.map(addressKind);
  const shown = isIP(host) ? host : `${host} is ${ips.slice(0, 2).join(", ")}`;
  if (isLocalName(host) || kinds.every((k) => k === "loopback")) return ok(`${shown}: this computer (a local test)`);
  if (kinds.includes("public")) return ok(`${shown} (public)`, { addresses: ips });
  if (siteIps.map(addressKind).includes("public")) {
    return warn(
      `${shown}, a private network address, but ${origin} is public: visitors outside your network cannot reach the server, and browsers ask visitors before a public site reaches a private address (Local Network Access)`,
      "Publish the server on a public address, or use it only for sites inside the same network",
      { addresses: ips },
    );
  }
  return ok(`${shown} (private network: reachable only inside it)`, { addresses: ips });
}

/** HTTPS: plain http only on this computer; https with HSTS. */
export function httpsFinding(base, origin, hsts) {
  const u = new URL(base);
  const host = hostOf(base);
  if (u.protocol === "http:") {
    if (isLocalName(host) || (isIP(host) && addressKind(host) === "loopback")) return ok("plain http on this computer (fine for a local test)");
    const hint = "Put the server behind an HTTPS proxy (Caddy gets and renews the certificate by itself) and check its https address";
    if (origin?.startsWith("https:")) return fail(`the server uses plain http, so browsers block it on ${origin} (mixed content)`, hint);
    return warn("the server uses plain http: messages travel unencrypted", hint);
  }
  const hint = 'Add the header "Strict-Transport-Security: max-age=31536000" at the proxy and reload it';
  if (!hsts) return warn("HTTPS works, but without a Strict-Transport-Security header (HSTS)", hint);
  if (/max-age=0+(?!\d)/i.test(hsts)) return warn("HTTPS works, but Strict-Transport-Security has max-age=0, which turns it off", hint);
  return ok("HTTPS, with Strict-Transport-Security");
}

/** Collects the problems of one check; the worst decides its status. */
function findings() {
  const list = [];
  return {
    fail: (message, hint) => list.push({ status: "FAIL", message, hint }),
    warn: (message, hint) => list.push({ status: "WARN", message, hint }),
    /** With `keep`, the summary stays in front of the problems. */
    result(summary, data, keep = false) {
      if (!list.length) return ok(summary, data);
      const worst = list.find((x) => x.status === "FAIL") ?? list[0];
      const message = [...(keep ? [summary] : []), ...list.map((x) => x.message)].join("; ");
      return { status: worst.status, message, hint: worst.hint, data };
    },
  };
}

/** Reads Server-Sent Events frames as they arrive, each with its arrival time. */
async function* frames(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      const at = performance.now();
      buf += decoder.decode(value, { stream: true });
      let end;
      while ((end = buf.indexOf("\n\n")) >= 0) {
        const frame = { event: "message", data: "", at };
        for (const line of buf.slice(0, end).split("\n").map((l) => l.replace(/\r$/, ""))) {
          if (line.startsWith("event:")) frame.event = line.slice(6).trim();
          else if (line.startsWith("data:")) frame.data += (frame.data ? "\n" : "") + line.slice(5).replace(/^ /, "");
        }
        buf = buf.slice(end + 2);
        if (frame.data) yield frame;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Requests tagged with one run id (x-request-id), so the server log shows them together. */
function client(timeoutMs) {
  const tag = `smoke-${randomBytes(4).toString("hex")}`;
  let n = 0;
  async function call(url, { method = "GET", headers = {}, body, stream = false, signal } = {}) {
    let res;
    try {
      res = await fetch(url, {
        method,
        body,
        redirect: "manual",
        headers: { "user-agent": "embed-assistant-smoke", "x-request-id": `${tag}-${++n}`, ...headers },
        signal: signal ?? AbortSignal.timeout(timeoutMs),
      });
      if (stream) return res;
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, headers: res.headers, text, json };
    } catch (err) {
      throw Object.assign(new Error(`request to ${url} failed`), { url, cause: err, requestFailed: true });
    }
  }
  return { tag, call, timeoutMs };
}

/** A check that stopped on an error: no answer, or a bug in this script. */
function problem(err, timeoutMs) {
  if (err?.requestFailed) return { status: "FAIL", network: true, ...networkProblem(err.cause, err.url, timeoutMs) };
  return fail(`the check stopped: ${err?.message ?? err}`, "Run it again; if it repeats, report it with this message");
}

/** Runs every check; never throws. */
export async function runChecks(opts) {
  const { base, widget, origin, ask, userToken } = opts;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const loader = opts.loader ?? `${base}/widget/loader.js`;
  const http = client(timeoutMs);
  const report = { base, widget: widget ?? null, origin: origin ?? null, version: null, requestIds: `${http.tag}-*`, checks: [] };
  const state = { health: null, widget: "unknown", token: null, signInOnly: false };

  const check = async (id, title, fn) => {
    let r;
    try {
      r = await fn();
    } catch (err) {
      r = problem(err, timeoutMs);
    }
    const { network, stop, ...shown } = r;
    report.checks.push({ id, title, ...shown });
    return { ...r, stop: network || stop };
  };

  // 1. The server answers through its public address.
  const server = await check("server", "Server", async () => {
    const h = await http.call(`${base}/healthz`);
    state.health = h;
    if (h.status !== 200 || h.json?.status !== "ok") {
      const where = h.headers.get("location");
      const hint =
        h.status >= 300 && h.status < 400 && where
          ? `Run the check with the address it redirects to (${new URL(where, base).origin})`
          : [502, 503, 504].includes(h.status)
            ? "The proxy cannot reach the server: check that it runs, and the proxy's upstream address"
            : "Is this the embed-assistant server? Check the address, and that the proxy passes every path to it";
      // A redirect means the wrong address: every other request would get it too.
      return { ...fail(`the health check (/healthz) answered ${answered(h)}`, hint), stop: h.status >= 300 && h.status < 400 };
    }
    report.version = h.json.version ?? null;
    const r = await http.call(`${base}/readyz`).catch(() => null);
    if (r?.status === 503) {
      return fail(`version ${report.version} answers but is not ready (/readyz 503): it cannot reach its database, or it is shutting down`, "Check the server log, and that the database runs and the server reaches it", { version: report.version });
    }
    return ok(`version ${report.version} answers${r?.status === 200 ? ", database reachable" : ""}`, { version: report.version });
  });
  // Without an answer nothing else can be checked.
  if (server.stop) return summarize(report);

  // 2. Where the name points: a private address cannot serve public sites.
  await check("address", "Address", async () => {
    const host = hostOf(base);
    const ips = await addresses(host);
    // The site's addresses matter only for a server on a private network.
    const kinds = ips.map(addressKind);
    const isPrivate = !isLocalName(host) && kinds.includes("private") && !kinds.includes("public");
    const site = origin && isPrivate ? await addresses(hostOf(origin)) : [];
    return addressFinding(host, ips, origin, site);
  });

  // 3. HTTPS and HSTS, as the proxy answers.
  await check("https", "HTTPS", async () => httpsFinding(base, origin, state.health?.headers.get("strict-transport-security") ?? null));

  // 4. The widget files load on other sites: loader.js, then the chat UI file it names.
  await check("widget-files", "Widget files", async () => {
    const f = findings();
    const l = await http.call(loader);
    if (l.status !== 200) {
      return fail(
        `loader.js (${loader}) answered ${answered(l)}`,
        opts.loader ? "Check the address the site loads loader.js from" : "Check the server settings SERVE_WIDGET (true) and WIDGET_DIST_DIR, or pass --loader with the address the site loads loader.js from",
      );
    }
    scriptProblems(f, "loader.js", l, null);
    const loaderAge = cacheSeconds(l.headers.get("cache-control"));
    if (loaderAge !== null && loaderAge > 86400) {
      f.warn(`loader.js may be cached for ${age(loaderAge)}: after an upgrade visitors keep the old one`, "Keep the server's Cache-Control for loader.js (5 minutes) at the proxy or CDN");
    }
    const m = await http.call(new URL("manifest.json", loader).href).catch(() => null);
    const manifest = m?.status === 200 && m.json && typeof m.json === "object" ? m.json : null;
    const app = appFileName(l.text) ?? (typeof manifest?.app === "string" ? manifest.app : null);
    if (!app) f.warn("loader.js names no chat UI file (assistant.<hash>.js)", "Check that loader.js is the embed-assistant loader");
    else {
      const page = origin ?? OTHER_SITE;
      const a = await http.call(new URL(app, loader).href, { headers: { origin: page } });
      if (a.status !== 200) f.fail(`${app}, which loader.js loads, answered ${answered(a)}`, "loader.js and the chat UI file come from different versions: purge the proxy or CDN cache of /widget/");
      else scriptProblems(f, app, a, page);
    }
    if (typeof manifest?.version === "string" && report.version && manifest.version !== report.version) {
      f.warn(`the widget files are version ${manifest.version}, the server ${report.version}`, "A cache or CDN serves old widget files: purge it, or wait until it expires");
    }
    const cc = l.headers.get("cache-control");
    const cached = loaderAge !== null ? `cached ${age(loaderAge)}` : cc ? `Cache-Control: ${cc}` : "no Cache-Control";
    return f.result(`loader.js (${cached}) and ${app} load on other sites`, { loader, app });
  });

  // 5. The address the server puts in embed codes and links (PUBLIC_BASE_URL) is this one.
  await check("public-url", "Public address", async () => {
    const r = await http.call(`${base}/openapi.json`);
    const url = r.status === 200 ? r.json?.servers?.[0]?.url : null;
    if (typeof url !== "string") return skip(`PUBLIC_BASE_URL could not be read (/openapi.json answered ${answered(r)})`);
    let pub = url;
    try {
      pub = normalBase(url);
    } catch {}
    if (pub !== base) {
      return warn(
        `the server's PUBLIC_BASE_URL is ${pub}, but this check reached it at ${base}: the console's embed code and links point to ${pub}`,
        "Set PUBLIC_BASE_URL in the server settings to the address visitors use, and restart the server",
        { publicBaseUrl: pub },
      );
    }
    return ok("PUBLIC_BASE_URL is this address", { publicBaseUrl: pub });
  });

  // 6. Nothing privileged answers without a key.
  await check("admin", "Admin API", async () => {
    const f = findings();
    const seen = [];
    for (const path of ["/v1/admin/widgets", "/v1/platform/tenants"]) {
      const r = await http.call(`${base}${path}`);
      seen.push(`${path} ${r.status}`);
      if (r.status >= 200 && r.status < 300) {
        f.fail(`${path} answers without a key (HTTP ${r.status})`, "Something in front of the server answers for it, or adds a key to every request: fix the proxy at once");
      } else if (r.status >= 400 && ![401, 403, 404].includes(r.status)) {
        f.warn(`${path} answered ${answered(r)}`, "Check the server log");
      }
    }
    return f.result(`refuses requests without a key (${seen.join(", ")})`);
  });

  await check("metrics", "Metrics", async () => {
    const r = await http.call(`${base}/metrics`);
    if (r.status === 200 && /^# (HELP|TYPE) /m.test(r.text)) {
      return warn("/metrics is readable by anyone: it shows the server's traffic and internals", "Set METRICS_TOKEN in the server settings and restart the server, or block /metrics at the proxy");
    }
    return ok(r.status === 401 ? "/metrics needs METRICS_TOKEN" : `/metrics is not readable from here (HTTP ${r.status})`);
  });

  if (!widget || !origin) {
    await check("widget", "Widget", async () => skip("pass --widget and --origin to check a widget on a site (CORS, session, streaming)"));
    return summarize(report);
  }

  const configUrl = `${base}/v1/widgets/${enc(widget)}/config`;
  const json = { "content-type": "application/json" };

  // 7. The widget's configuration, from the site, as the loader asks for it.
  await check("config", "Widget config", async () => {
    const r = await http.call(configUrl, { headers: { origin } });
    if (r.status === 200 && typeof r.json?.widgetId !== "string") {
      return fail(`the configuration answered ${answered(r)}, not the widget's settings`, "The proxy must pass /v1/ to the server (it may answer with a page of its own)");
    }
    if (r.status === 200) {
      state.widget = "ok";
      state.signInOnly = r.json?.access === "signed-in";
      const p = corsProblem(r, origin);
      if (p) return fail(`the configuration for ${origin} ${p}: browsers block it`, CORS_HINT);
      return ok(`${origin} is allowed; assistant "${r.json?.assistant?.name ?? "?"}", ${state.signInOnly ? "for signed-in users only" : "open to every visitor"}`, { access: r.json?.access ?? "everyone" });
    }
    const code = r.json?.error?.code;
    if (code === "origin_not_allowed") {
      state.widget = "origin";
      return fail(`${origin} is not in the widget's Allowed websites`, "In the console, Widgets > Edit > Allowed websites: add the site exactly as the browser shows it (https, www, port)");
    }
    if (r.status === 404 && code === "not_found") {
      state.widget = "missing";
      return fail(`there is no widget ${widget} on this server`, "Copy the widget id from Widgets > Embed in the console");
    }
    return fail(`the configuration answered ${answered(r)}`, "Check the server log, and that the proxy passes /v1/ to the server");
  });
  if (state.widget === "missing") return summarize(report);

  // 8. A site that is not allowed gets nothing (checked on the configuration and on new sessions).
  await check("other-sites", "Other sites", async () => {
    const f = findings();
    const c = await http.call(configUrl, { headers: { origin: OTHER_SITE } });
    const s = await http.call(`${base}/v1/sessions`, { method: "POST", headers: { origin: OTHER_SITE, ...json }, body: JSON.stringify({ widgetId: widget }) });
    // Let in by the server itself, which names the site in its CORS header: "*" in Allowed websites.
    const open = [];
    for (const [what, r, accepted] of [
      ["the configuration", c, 200],
      ["a session", s, 201],
    ]) {
      const code = r.json?.error?.code;
      if (code === "origin_not_allowed") continue;
      // "Sign in first" means the site itself passed.
      if (r.status === accepted || code === "sign_in_required") {
        const acao = r.headers.get("access-control-allow-origin");
        if (acao === OTHER_SITE) open.push(what);
        else if (!acao) f.fail(`a request from ${OTHER_SITE} got ${what} and no CORS header: the server did not see its Origin`, "The proxy must pass the Origin header to the server, or it cannot tell sites apart");
        else if (acao === "*") f.fail(`a request from ${OTHER_SITE} got ${what}, with "Access-Control-Allow-Origin: *" from in front of the server (the server names the site): a proxy answers CORS itself and may hide the Origin`, CORS_HINT);
        else f.warn(`a request from ${OTHER_SITE} got an answer meant for ${acao}: a cache ignores Vary: Origin`, "Do not cache /v1/ at the proxy or CDN, or keep its Vary header");
      } else {
        f.warn(`${what} for ${OTHER_SITE} could not be checked: ${answered(r)}`, "Run the check again later");
      }
    }
    if (open.length) {
      f.warn(
        `any website can embed this widget and use its daily token budget ("*" in Allowed websites): ${OTHER_SITE} gets ${open.join(" and ")}`,
        'If that is not intended: in the console, Widgets > Edit > Allowed websites, list your sites instead of "*"',
      );
    }
    return f.result("a site not in Allowed websites is refused (403)");
  });

  // 9. A visitor's session (no model cost), after the browser's CORS checks.
  await check("session", "Session", async () => {
    if (state.widget === "origin") return skip(`not checked: ${origin} is not allowed (see Widget config)`);
    const f = findings();
    for (const [path, headers] of [
      ["/v1/sessions", ["content-type"]],
      ["/v1/conversations", ["authorization", "content-type"]],
    ]) {
      const p = await http.call(`${base}${path}`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": headers.join(", ") },
      });
      preflightProblems(f, p, origin, path, headers);
    }
    const s = await http.call(`${base}/v1/sessions`, { method: "POST", headers: { origin, ...json }, body: JSON.stringify({ widgetId: widget, ...(userToken ? { userToken } : {}) }) });
    const code = s.json?.error?.code;
    if (s.status === 201 && typeof s.json?.token === "string") {
      state.token = s.json.token;
      const p = corsProblem(s, origin);
      if (p) f.fail(`the session answer ${p}: browsers block it`, CORS_HINT);
      const kind = s.json.subject?.kind === "user" ? "a signed-in user's" : "an anonymous visitor's";
      return f.result(`${kind} session starts`);
    }
    if (code === "sign_in_required" && !userToken) {
      state.signInOnly = true;
      return f.result("anonymous visitors are refused, as set (signed-in users only); pass --user-token to check a signed-in session");
    }
    if (userToken && (code === "sign_in_required" || code === "unauthorized")) {
      f.fail(`the user token was refused: ${s.json?.error?.message}`, "Sign a fresh token (HS256, with an expiry time) with the widget's current identity secret (Rotate secret in Widgets issues a new one and makes older tokens invalid)");
    } else if (code === "origin_not_allowed") {
      f.fail(`the session was refused: ${s.json?.error?.message}`, "The proxy must pass the Origin header to the server");
    } else if (s.status === 429) {
      f.warn(`too many new sessions from this address: ${s.json?.error?.message ?? "rate limited"}`, "Run the check again later");
    } else {
      f.fail(`the session answered ${answered(s)}`, "Check the server log");
    }
    return f.result("");
  });

  const auth = () => ({ origin, authorization: `Bearer ${state.token}` });
  const noSession = () => skip(state.signInOnly && !userToken ? "needs a signed-in user's session: pass --user-token" : "needs a session (see Session)");

  // 10. Event streams reach the browser at once (no model call): the conversation stream says "ready" first.
  await check("streaming", "Streaming", async () => {
    if (!state.token) return noSession();
    return withConversation(http, base, auth(), async (id) => {
      const f = findings();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), STREAM_WAIT_MS);
      const started = performance.now();
      try {
        const res = await http.call(`${base}/v1/conversations/${enc(id)}/events`, { headers: { ...auth(), accept: "text/event-stream" }, stream: true, signal: ctrl.signal });
        if (res.status !== 200) return fail(`the event stream answered HTTP ${res.status}`, "Check the server log, and that the proxy passes /v1/ to the server");
        const type = res.headers.get("content-type") ?? "";
        if (!type.includes("text/event-stream")) f.fail(`the event stream comes as ${type || "no content type"}`, "The proxy must pass event streams unchanged");
        const p = corsProblem(res, origin);
        if (p) f.fail(`the event stream ${p}: browsers block it`, CORS_HINT);
        const reader = res.body.getReader();
        const first = await reader.read();
        const ms = Math.round(performance.now() - started);
        reader.cancel().catch(() => {});
        if (first.done) return fail("the event stream closed without data", BUFFER_HINT);
        if (ms > STREAM_OK_MS) f.warn(`the first data took ${secs(ms)}: slow, or held back by a proxy`, BUFFER_HINT);
        return f.result(`event streams arrive at once (first data after ${secs(ms)})`, { firstDataMs: ms });
      } catch (err) {
        if (ctrl.signal.aborted) return fail(`no data on the event stream within ${secs(STREAM_WAIT_MS)}: a proxy holds it back (buffering)`, BUFFER_HINT, { firstDataMs: null });
        throw err;
      } finally {
        clearTimeout(timer);
        ctrl.abort();
      }
    });
  });

  // 11. One real question (only with --ask): costs one model call.
  if (ask) {
    await check("answer", "Answer", async () => {
      if (!state.token) return noSession();
      return withConversation(http, base, auth(), (id) => askQuestion(http, base, auth(), id, ask));
    });
  }

  return summarize(report);
}

function scriptProblems(f, name, r, page) {
  const type = r.headers.get("content-type") ?? "";
  if (!/javascript|ecmascript/i.test(type)) {
    f.fail(`${name} comes as ${type || "no content type"}, not JavaScript: browsers refuse to run it`, "The proxy must pass /widget/ files as the server sends them (it may answer with a page of its own)");
  }
  const corp = (r.headers.get("cross-origin-resource-policy") ?? "").toLowerCase();
  if (corp === "same-origin" || corp === "same-site") {
    f.fail(`${name} has Cross-Origin-Resource-Policy: ${corp}, so browsers refuse it on other sites`, "Remove that header for /widget/ at the proxy (the server sends cross-origin)");
  }
  const p = page && corsProblem(r, page);
  if (p) f.fail(`${name} ${p}: browsers refuse it (the widget loads it with CORS)`, "Keep the server's Access-Control-Allow-Origin header on /widget/ files at the proxy or CDN");
}

function preflightProblems(f, r, origin, path, headers) {
  if (r.status < 200 || r.status >= 300) {
    f.fail(`the browser's CORS check (OPTIONS ${path}) answered ${answered(r)}`, "The proxy must pass OPTIONS requests to the server");
    return;
  }
  const p = corsProblem(r, origin);
  if (p) f.fail(`the browser's CORS check of ${path} ${p}`, CORS_HINT);
  const methods = (r.headers.get("access-control-allow-methods") ?? "").toUpperCase();
  if (methods && !/\bPOST\b|\*/.test(methods)) f.fail(`the browser's CORS check of ${path} does not allow POST`, CORS_HINT);
  const allowed = (r.headers.get("access-control-allow-headers") ?? "").toLowerCase();
  const missing = headers.filter((h) => !allowed.includes(h) && !allowed.includes("*"));
  if (missing.length) f.fail(`the browser's CORS check of ${path} does not allow ${missing.join(", ")}`, CORS_HINT);
}

/** Runs `fn` in a new conversation, then deletes it whatever happened. */
async function withConversation(http, base, auth, fn) {
  const c = await http.call(`${base}/v1/conversations`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
  if (c.status !== 201 || typeof c.json?.id !== "string") return fail(`a test conversation could not be started: ${answered(c)}`, "Check the server log");
  const id = c.json.id;
  let result;
  try {
    result = await fn(id);
  } catch (err) {
    result = problem(err, http.timeoutMs);
  }
  const d = await http.call(`${base}/v1/conversations/${enc(id)}`, { method: "DELETE", headers: auth }).catch(() => null);
  if (d?.status !== 204) {
    const note = `the test conversation ${id} could not be deleted (${answered(d)})`;
    if (result.status === "OK") return warn(`${result.message}; ${note}`, "Delete it in the console (Conversations) if it matters", result.data);
    result = { ...result, message: `${result.message}; ${note}` };
  }
  return result;
}

async function askQuestion(http, base, auth, id, question) {
  const started = performance.now();
  const r = await http.call(`${base}/v1/conversations/${enc(id)}/runs`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ content: question }) });
  if (r.status !== 202 || typeof r.json?.run?.id !== "string") {
    return fail(`the question was not accepted: ${answered(r)}`, [429, 503].includes(r.status) ? "The server is busy or limits this address: try again shortly" : "Check the server log");
  }
  const res = await http.call(`${base}/v1/runs/${enc(r.json.run.id)}/events`, { headers: { ...auth, accept: "text/event-stream" }, stream: true, signal: AbortSignal.timeout(ANSWER_WAIT_MS) });
  if (res.status !== 200) {
    res.body?.cancel().catch(() => {});
    return fail(`the answer's event stream answered HTTP ${res.status}`, "Check the server log");
  }
  const events = [];
  let end = null;
  try {
    for await (const frame of frames(res)) {
      let e;
      try {
        e = JSON.parse(frame.data);
      } catch {
        continue;
      }
      events.push({ type: e.type ?? frame.event, ts: e.ts, at: frame.at, data: e.data ?? {} });
      if (/^run\.(completed|failed|cancelled)$/.test(e.type)) {
        end = events.at(-1);
        break;
      }
    }
  } catch (err) {
    if (!["TimeoutError", "AbortError"].includes(err?.name)) throw Object.assign(new Error("stream failed"), { url: base, cause: err, requestFailed: true });
  }
  if (!end) return fail(`no complete answer within ${secs(ANSWER_WAIT_MS)} (${events.length} events)`, "Check the console (Conversations) and the server log");
  const after = (type) => {
    const e = events.find((x) => x.type === type);
    return e ? Math.round(e.at - started) : null;
  };
  const message = events.find((e) => e.type === "message.completed")?.data?.message;
  const preview = typeof message?.content === "string" ? message.content.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  const data = {
    firstEventMs: Math.round(events[0].at - started),
    firstTextMs: after("message.delta"),
    doneMs: Math.round(end.at - started),
    modelAlias: events.find((e) => e.type === "run.started")?.data?.modelAlias ?? null,
    mode: message?.mode ?? null,
    citations: Array.isArray(message?.citations) ? message.citations.length : 0,
    preview,
  };
  if (end.type === "run.failed") return fail(`the answer failed: ${end.data.code}: ${end.data.message}`, "Check the model in the console, Build > AI models (Test), and the server log", data);
  if (end.type === "run.cancelled") return fail("the answer was cancelled", "Check the server log", data);
  const f = findings();
  if (burst(events)) {
    const written = Date.parse(end.ts) - Date.parse(events[0].ts);
    f.fail(`the answer arrived in one burst at the end, though written over ${secs(written)}: a proxy buffers it`, BUFFER_HINT);
  }
  // Quotes only is a supported mode without a model: a warning that says so, with the marker scripts look for.
  if (data.mode === "quotes_fallback") {
    f.warn(
      `quotes-only mode: no AI model connected (or none could answer), so answers are passages from the sources; fine if intended [${QUOTES_ONLY_MARKER}]`,
      "To get written answers, connect a model in the console, Build > AI models, and use Test on it (a wrong key or no credit shows there); for quotes only, nothing to do",
    );
  }
  if (data.mode === "quotes_budget") f.warn("the daily token budget is used up: the answer is only quotes from the sources", "Raise the daily token budget in the console (Widgets > Edit > Daily token budget, or Settings > Daily token budget per widget), or wait for the next day (UTC)");
  const text = data.firstTextMs === null ? "no text" : `first text after ${secs(data.firstTextMs)}`;
  return f.result(`answered in ${secs(data.doneMs)} (first event after ${secs(data.firstEventMs)}, ${text}), model ${data.modelAlias ?? "?"}, ${data.citations} sources`, data, true);
}

function summarize(report) {
  const count = (s) => report.checks.filter((c) => c.status === s).length;
  report.failures = count("FAIL");
  report.warnings = count("WARN");
  report.ok = report.failures === 0;
  return report;
}

const plural = (n, word) => `${n === 0 ? "no" : n} ${word}${n === 1 ? "" : "s"}`;

export function formatText(report) {
  const pad = " ".repeat(22);
  const lines = [`embed-assistant deployment check of ${report.base}${report.widget ? `, widget ${report.widget} on ${report.origin}` : ""}`, ""];
  for (const c of report.checks) {
    lines.push(`${c.status.padEnd(5)} ${c.title.padEnd(15)} ${c.message}`);
    const preview = c.data?.preview;
    if (preview) lines.push(`${pad}"${preview}${preview.length >= 200 ? "..." : ""}"`);
    if (c.hint && (c.status === "FAIL" || c.status === "WARN")) lines.push(`${pad}To do: ${c.hint}`);
  }
  lines.push("", report.failures || report.warnings ? `Result: ${plural(report.failures, "failure")}, ${plural(report.warnings, "warning")}.` : "Result: all checks passed.");
  if (report.version && (report.failures || report.warnings)) lines.push(`In the server log these requests have ids starting with ${report.requestIds.slice(0, -2)}.`);
  return lines.join("\n");
}

/** Options from the command line, then the SMOKE_* environment variables. */
export function readOptions(argv, env = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        widget: { type: "string" },
        origin: { type: "string" },
        ask: { type: "string" },
        "user-token": { type: "string" },
        loader: { type: "string" },
        timeout: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    throw new UsageError(err.message);
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  const pick = (name, envName) => values[name] || env[envName] || undefined;
  const url = (raw, what) => {
    try {
      return normalBase(raw);
    } catch {
      throw new UsageError(`${what} is not an http(s) address: ${raw}`);
    }
  };
  if (positionals.length > 1) throw new UsageError(`one server address only, not: ${positionals.join(" ")}`);
  const rawBase = positionals[0] || env.SMOKE_URL;
  if (!rawBase) throw new UsageError("give the server's public address, e.g. https://assistant.example.com");
  const base = url(rawBase, "the server address");
  const widget = pick("widget", "SMOKE_WIDGET");
  const rawOrigin = pick("origin", "SMOKE_ORIGIN");
  const origin = rawOrigin ? new URL(url(rawOrigin, "--origin")).origin : undefined;
  if (!widget !== !origin) throw new UsageError("--widget and --origin go together: a widget's id and a website in its Allowed websites");
  const ask = pick("ask", "SMOKE_ASK");
  const userToken = pick("user-token", "SMOKE_USER_TOKEN");
  if ((ask || userToken) && !widget) throw new UsageError("--ask and --user-token need --widget and --origin");
  const rawLoader = pick("loader", "SMOKE_LOADER");
  if (rawLoader) url(rawLoader, "--loader");
  const loader = rawLoader ? new URL(rawLoader).href : undefined;
  const timeout = Number(pick("timeout", "SMOKE_TIMEOUT") ?? 10);
  if (!(timeout > 0 && timeout <= 600)) throw new UsageError("--timeout is in seconds, from 1 to 600");
  return { base, widget, origin, ask, userToken, loader, timeoutMs: timeout * 1000, json: Boolean(values.json) || env.SMOKE_JSON === "1" };
}

async function main() {
  let opts;
  try {
    opts = readOptions(process.argv.slice(2), process.env);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`${err.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const report = await runChecks(opts);
  console.log(opts.json ? JSON.stringify(report, null, 2) : formatText(report));
  process.exitCode = report.failures ? 1 : 0;
}

const self = fileURLToPath(import.meta.url);
const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
if (process.platform === "win32" ? self.toLowerCase() === invoked.toLowerCase() : self === invoked) await main();
