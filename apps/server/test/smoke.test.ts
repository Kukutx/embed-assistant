/**
 * The deployment check (scripts/smoke.mjs) run against a real server and Postgres (TEST_DATABASE_URL;
 * the schema is dropped and recreated): all OK on a correct setup, and the problems it must find,
 * made by a widget open to any site and by proxies with common mistakes (buffering, CORS, admin API,
 * widget files). Answers come from a stand-in model, never a cloud one. Its plain-words helpers are
 * tested without a database.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { SignJWT } from "jose";
import { pino } from "pino";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addressFinding, addressKind, appFileName, burst, httpsFinding, networkProblem, QUOTES_ONLY_MARKER, readOptions } from "../../../scripts/smoke.mjs";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import type { Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { ModelRegistry } from "../src/models/registry.js";
import { ModelError, type ChatChunk, type ChatModel, type ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRIPT = join(root, "scripts", "smoke.mjs");
const SITE = "https://www.example.com";
const APP = "assistant.0123456789.js";
const QUESTION = "Come richiedo la carta d'identità?";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Streams `chunks` pieces `gapMs` apart: an answer written over about a second. */
class StreamModel implements ChatModel {
  readonly id = "stream";
  readonly provider = "test";
  readonly model = "stream";
  constructor(
    private readonly chunks: number,
    private readonly gapMs: number,
  ) {}
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    for (let i = 0; i < this.chunks; i++) {
      if (req.signal.aborted) throw req.signal.reason;
      yield { type: "text", text: `parola${i} ` };
      await sleep(this.gapMs);
    }
    yield { type: "usage", inputTokens: 10, outputTokens: this.chunks };
  }
}

/** Refuses every request, as a provider does with a bad request: the answer fails. */
class RejectsModel implements ChatModel {
  readonly id = "rejects";
  readonly provider = "test";
  readonly model = "rejects";
  available() {
    return true;
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<ChatChunk> {
    throw new ModelError("HTTP 400 bad request", false);
  }
}

interface Run {
  code: number | null;
  out: string;
  err: string;
}
type Check = { id: string; status: string; message: string; hint?: string; data?: Record<string, any> };

/** Runs the script as an operator would, without SMOKE_* variables from this shell. */
function smoke(args: string[], env: Record<string, string> = {}): Promise<Run> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SMOKE_")));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}
const checks = (r: Run): Record<string, Check> => {
  const report = JSON.parse(r.out) as { checks: Check[] };
  return Object.fromEntries(report.checks.map((c) => [c.id, c]));
};

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** What a test proxy does wrong. */
interface ProxyRules {
  /** Answers some requests itself instead of passing them on. */
  answer?: (req: IncomingMessage) => { status: number; type?: string; body?: string } | undefined;
  /** Changes the request headers sent to the server. */
  request?: (headers: IncomingHttpHeaders) => void;
  /** Changes the headers of the server's answers. */
  response?: (path: string, headers: OutgoingHttpHeaders) => void;
  /** Holds event streams until they end (proxy buffering). */
  bufferStreams?: boolean;
  /** Holds the start of event streams this long. */
  delayStreamsMs?: number;
}

describe.skipIf(!DB)("deployment check (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let base: string;
  let adminKey: string;
  let widget: string;
  let openWidget: string;
  let quotesWidget: string;
  let brokenWidget: string;
  let signedInWidget: string;
  let identitySecret: string;
  const servers: Server[] = [];

  /** A reverse proxy in front of the server, with the given mistakes. */
  async function proxy(rules: ProxyRules, target = base): Promise<string> {
    const server = createServer((req, res) => {
      const own = rules.answer?.(req);
      if (own) {
        res.writeHead(own.status, { "content-type": own.type ?? "text/plain" });
        res.end(own.body ?? "");
        return;
      }
      const headers = { ...req.headers };
      rules.request?.(headers);
      const up = request(`${target}${req.url}`, { method: req.method, headers }, (answer) => {
        const out: OutgoingHttpHeaders = { ...answer.headers };
        rules.response?.(req.url ?? "", out);
        const stream = String(answer.headers["content-type"] ?? "").includes("text/event-stream");
        if (stream && rules.bufferStreams) {
          const chunks: Buffer[] = [];
          answer.on("data", (c: Buffer) => chunks.push(c));
          answer.on("end", () => {
            res.writeHead(answer.statusCode ?? 502, out);
            res.end(Buffer.concat(chunks));
          });
          return;
        }
        const pass = () => {
          res.writeHead(answer.statusCode ?? 502, out);
          answer.pipe(res);
        };
        if (stream && rules.delayStreamsMs) setTimeout(pass, rules.delayStreamsMs);
        else pass();
      });
      up.on("error", () => {
        if (res.headersSent) res.destroy();
        else res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway");
      });
      res.on("close", () => up.destroy());
      req.pipe(up);
    });
    servers.push(server);
    return listen(server);
  }

  const admin = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    expect(res.ok, text).toBe(true);
    return JSON.parse(text);
  };

  beforeAll(async () => {
    const setup = postgres(DB!, { max: 1, onnotice: () => {} });
    await setup.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(setup as unknown as Sql);
    await setup.end();

    const http = createServer();
    servers.push(http);
    base = await listen(http);
    // Widget files shaped like the build's: the loader names the chat UI file it loads.
    const widgetDir = mkdtempSync(join(tmpdir(), "ga-smoke-widget-"));
    writeFileSync(join(widgetDir, "loader.js"), `void "${APP}";`);
    writeFileSync(join(widgetDir, APP), "void 0;");
    writeFileSync(join(widgetDir, "m-ai-a.d.ts"), "export {};\n");
    const cfg = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      PUBLIC_BASE_URL: base,
      SERVE_WIDGET: "true",
      WIDGET_DIST_DIR: widgetDir,
      SERVE_CONSOLE: "false",
      METRICS_TOKEN: "test-metrics-token-0123456789",
    });
    sql = postgres(DB!, { max: 5, onnotice: () => {}, transform: { undefined: null } }) as unknown as Sql;
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register(new StreamModel(30, 40), ["stream"]);
    models.register(new RejectsModel(), ["broken"]);
    s = createServices(cfg, { sql, log: pino({ level: "silent" }), models });
    await s.bus.listen();
    writeFileSync(join(widgetDir, "manifest.json"), JSON.stringify({ version: s.version, loader: "loader.js", app: APP }));
    http.on("request", getRequestListener(createApp(s).fetch));

    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const src = await admin("POST", "/sources", { name: "Servizi", type: "manual" });
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Carta d'identità", content: "# Carta d'identità\n\nLa carta d'identità elettronica si richiede all'ufficio anagrafe su appuntamento." });
    const assistant = await admin("POST", "/assistants", { name: "Sportello", sourceIds: [src.id], followUps: false, queryRewrite: false, modelAlias: "stream" });
    // Without a language model: answers are quotes from the sources.
    const quotes = await admin("POST", "/assistants", { name: "Citazioni", sourceIds: [src.id], followUps: false, queryRewrite: false, modelAlias: "standard" });
    const broken = await admin("POST", "/assistants", { name: "Guasto", sourceIds: [src.id], followUps: false, queryRewrite: false, modelAlias: "broken" });
    widget = (await admin("POST", "/widgets", { assistantId: assistant.id, name: "Portale", allowedOrigins: [SITE] })).widget.id;
    brokenWidget = (await admin("POST", "/widgets", { assistantId: broken.id, name: "Broken", allowedOrigins: [SITE] })).widget.id;
    openWidget = (await admin("POST", "/widgets", { assistantId: assistant.id, name: "Any site", allowedOrigins: ["*"] })).widget.id;
    quotesWidget = (await admin("POST", "/widgets", { assistantId: quotes.id, name: "Quotes", allowedOrigins: [SITE] })).widget.id;
    const signedIn = await admin("POST", "/widgets", { assistantId: assistant.id, name: "Area riservata", allowedOrigins: [SITE], access: "signed-in" });
    signedInWidget = signedIn.widget.id;
    identitySecret = signedIn.identitySecret;
  });

  afterAll(async () => {
    for (const server of servers) server.closeAllConnections?.();
    await Promise.all(servers.map((server) => new Promise((r) => server.close(r))));
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql?.end({ timeout: 5 });
    }
  });

  const conversations = async () => Number((await sql<{ n: string }[]>`SELECT count(*) AS n FROM conversations`)[0]!.n);
  const site = (id: string) => ["--widget", id, "--origin", SITE];

  it("serves the type declarations under their name before 1.0.45 too (alias until 1.0.48)", async () => {
    const now = await fetch(`${base}/widget/m-ai-a.d.ts`);
    const old = await fetch(`${base}/widget/embed-assistant.d.ts`); // alias until 1.0.48
    expect([now.status, old.status]).toEqual([200, 200]);
    expect(await old.text()).toBe(await now.text());
  });

  it("passes every check on a correct setup, in plain text and as JSON", async () => {
    const text = await smoke([base, ...site(widget)]);
    expect(text.code, text.out + text.err).toBe(0);
    expect(text.out).toMatch(/^OK {4}Server {10}version \d+\.\d+\.\d+ answers, database reachable$/m);
    expect(text.out).toMatch(/Result: all checks passed\./);
    expect(text.out).not.toMatch(/FAIL|WARN/);

    const json = await smoke([base, ...site(widget), "--json"]);
    expect(json.code).toBe(0);
    const c = checks(json);
    expect(Object.keys(c)).toEqual(["server", "address", "https", "widget-files", "public-url", "admin", "metrics", "config", "other-sites", "session", "streaming"]);
    for (const check of Object.values(c)) expect(check.status, `${check.id}: ${check.message}`).toBe("OK");
    expect(c["widget-files"]).toMatchObject({ message: `loader.js (cached 5 min) and ${APP} load on other sites`, data: { app: APP } });
    expect(c.streaming!.data!.firstDataMs).toBeLessThan(2000);
    expect(c.admin!.message).toMatch(/\/v1\/admin\/widgets 401/);
    expect(c.metrics!.message).toBe("/metrics needs METRICS_TOKEN");
    // No session token (a JWT) in the output, and the test conversation is gone.
    expect(json.out).not.toMatch(/eyJ/);
    expect(await conversations()).toBe(0);
  });

  it("asks one question with --ask and reports how the answer streamed", async () => {
    const r = await smoke([base, "--json"], { SMOKE_ASK: QUESTION, SMOKE_WIDGET: widget, SMOKE_ORIGIN: SITE });
    expect(r.code, r.out + r.err).toBe(0);
    const answer = checks(r).answer!;
    expect(answer.status, answer.message).toBe("OK");
    expect(answer.data).toMatchObject({ modelAlias: "stream", mode: null });
    expect(answer.data!.preview).toMatch(/^parola0 parola1/);
    expect(answer.data!.firstTextMs).toBeLessThan(answer.data!.doneMs);
    // The answer was written over about a second and arrived the same way.
    expect(answer.data!.doneMs - answer.data!.firstTextMs).toBeGreaterThan(500);
    expect(await conversations()).toBe(0);
  });

  it("reports the quotes-only mode without a language model, with the stable marker scripts look for", async () => {
    const r = await smoke([base, ...site(quotesWidget), "--ask", QUESTION, "--json"]);
    expect(r.code).toBe(0);
    const answer = checks(r).answer!;
    expect(answer).toMatchObject({ status: "WARN", message: expect.stringMatching(/^answered in .*; quotes-only mode: no AI model connected/), data: { mode: "quotes_fallback" } });
    // Package scripts grep these two phrases: they must stay.
    expect(answer.message).toContain(QUOTES_ONLY_MARKER);
    expect(QUOTES_ONLY_MARKER).toContain("no AI model answered");
    expect(QUOTES_ONLY_MARKER).toContain("only quotes");
    expect(answer.hint).toMatch(/^To get written answers, connect a model in the console, Build > AI models/);
    expect(answer.hint).not.toMatch(/check the model and its key/);

    const text = await smoke([base, ...site(quotesWidget), "--ask", QUESTION]);
    expect(text.code).toBe(0);
    expect(text.out).toMatch(/^WARN {2}Answer {10}answered in .*; quotes-only mode: no AI model connected .*\[no AI model answered, only quotes from the sources\]$/m);
  });

  it("fails when the answer fails, with the server's reason", async () => {
    const r = await smoke([base, ...site(brokenWidget), "--ask", QUESTION, "--json"]);
    expect(r.code).toBe(1);
    expect(checks(r).answer).toMatchObject({ status: "FAIL", message: expect.stringMatching(/^the answer failed: model_error: /) });
    expect(await conversations()).toBe(0);
  });

  it("warns, without failing, when any website may use the widget (\"*\")", async () => {
    const r = await smoke([base, ...site(openWidget), "--json"]);
    expect(r.code).toBe(0);
    const c = checks(r);
    expect(c["other-sites"]).toMatchObject({
      status: "WARN",
      message: `any website can embed this widget and use its daily token budget ("*" in Allowed websites): https://not-allowed.invalid gets the configuration and a session`,
      hint: expect.stringMatching(/^If that is not intended: in the console, Widgets > Edit > Allowed websites/),
    });
    expect(c.config!.status).toBe("OK");
  });

  it("fails for a site that is not allowed, and skips the session", async () => {
    const r = await smoke([base, "--widget", widget, "--origin", "https://other.example.org"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^FAIL {2}Widget config {3}https:\/\/other\.example\.org is not in the widget's Allowed websites$/m);
    expect(r.out).toMatch(/^SKIP {2}Session/m);
    expect(r.out).toMatch(/To do: In the console, Widgets > Edit > Allowed websites/);
  });

  it("fails when a proxy answers the admin API without a key, and warns about public metrics", async () => {
    const url = await proxy({
      answer: (req) =>
        req.url?.startsWith("/v1/admin/") ? { status: 200, type: "application/json", body: "[]" } : req.url === "/metrics" ? { status: 200, body: "# HELP ga_runs Runs\n" } : undefined,
    });
    const r = await smoke([url, "--json"]);
    expect(r.code).toBe(1);
    const c = checks(r);
    expect(c.admin).toMatchObject({ status: "FAIL", message: "/v1/admin/widgets answers without a key (HTTP 200)" });
    expect(c.metrics).toMatchObject({ status: "WARN", message: expect.stringMatching(/readable by anyone/) });
    // Through another address: the server's own address is reported.
    expect(c["public-url"]).toMatchObject({ status: "WARN", data: { publicBaseUrl: base } });
    expect(c.widget!.status).toBe("SKIP");
  });

  it("fails when the proxy cannot reach the server, or the server is not ready", async () => {
    const closed = createServer();
    const down = await listen(closed);
    await new Promise((r) => closed.close(r));
    const r = await smoke([await proxy({}, down), "--json"]);
    expect(r.code).toBe(1);
    expect(checks(r).server).toMatchObject({ status: "FAIL", message: "the health check (/healthz) answered HTTP 502: Bad Gateway", hint: expect.stringMatching(/proxy cannot reach the server/) });

    const notReady = await proxy({ answer: (req) => (req.url === "/readyz" ? { status: 503, type: "application/json", body: '{"status":"unavailable"}' } : undefined) });
    const c = checks(await smoke([notReady, "--json"]));
    expect(c.server).toMatchObject({ status: "FAIL", message: expect.stringMatching(/is not ready \(\/readyz 503\): it cannot reach its database/) });
    expect(c.admin!.status).toBe("OK");
  });

  it("fails when a proxy breaks the widget files: a page instead, same-origin only, no CORS, cached a year", async () => {
    const url = await proxy({
      response: (path, h) => {
        if (!path.startsWith("/widget/")) return;
        h["content-type"] = "text/html";
        h["cross-origin-resource-policy"] = "same-origin";
        h["cache-control"] = "public, max-age=31536000";
        delete h["access-control-allow-origin"];
      },
    });
    const r = await smoke([url, ...site(widget), "--json"]);
    expect(r.code).toBe(1);
    const files = checks(r)["widget-files"]!;
    expect(files.status).toBe("FAIL");
    expect(files.message).toContain("loader.js comes as text/html, not JavaScript");
    expect(files.message).toContain("loader.js has Cross-Origin-Resource-Policy: same-origin");
    expect(files.message).toContain("loader.js may be cached for 365 days");
    expect(files.message).toContain(`${APP} has no Access-Control-Allow-Origin header`);
  });

  it("finds an old loader.js left in a cache after an upgrade", async () => {
    const url = await proxy({
      answer: (req) =>
        req.url === "/widget/loader.js"
          ? { status: 200, type: "text/javascript", body: 'void "assistant.aaaaaaaaaa.js";' }
          : req.url === "/widget/manifest.json"
            ? { status: 200, type: "application/json", body: '{"version":"0.0.1","app":"assistant.aaaaaaaaaa.js"}' }
            : undefined,
    });
    const r = await smoke([url, "--json"]);
    const files = checks(r)["widget-files"]!;
    expect(files.status).toBe("FAIL");
    expect(files.message).toMatch(/^assistant\.aaaaaaaaaa\.js, which loader\.js loads, answered HTTP 404 not_found/);
    expect(files.message).toMatch(/the widget files are version 0\.0\.1, the server \d/);
  });

  it("fails when a proxy drops the Origin header: the server cannot tell sites apart", async () => {
    const url = await proxy({ request: (h) => delete h.origin });
    const r = await smoke([url, ...site(widget), "--json"]);
    expect(r.code).toBe(1);
    const c = checks(r);
    expect(c.config).toMatchObject({ status: "FAIL", message: `the configuration for ${SITE} has no Access-Control-Allow-Origin header: browsers block it` });
    expect(c["other-sites"]).toMatchObject({ status: "FAIL", message: expect.stringMatching(/the server did not see its Origin/) });
    expect(c.session).toMatchObject({ status: "FAIL", message: expect.stringMatching(/the session answer has no Access-Control-Allow-Origin header/) });

    // The same proxy answering CORS itself with "*": the site still gets in, and it is not "*" in Allowed websites.
    const own = await proxy({
      request: (h) => delete h.origin,
      response: (path, h) => void (path.startsWith("/v1/") && (h["access-control-allow-origin"] = "*")),
    });
    const o = checks(await smoke([own, ...site(widget), "--json"]));
    expect(o.config!.status).toBe("OK");
    expect(o["other-sites"]).toMatchObject({ status: "FAIL", message: expect.stringMatching(/"Access-Control-Allow-Origin: \*" from in front of the server/) });
  });

  it("fails when a proxy adds CORS headers of its own, or refuses the browser's CORS check", async () => {
    const twice = await proxy({
      response: (path, h) => {
        if (path.startsWith("/v1/") && h["access-control-allow-origin"]) h["access-control-allow-origin"] = [String(h["access-control-allow-origin"]), "*"];
      },
    });
    const a = checks(await smoke([twice, ...site(widget), "--json"]));
    expect(a.config).toMatchObject({ status: "FAIL", message: expect.stringMatching(/has two Access-Control-Allow-Origin values \(https:\/\/www\.example\.com, \*\)/) });

    const fewHeaders = await proxy({ response: (_path, h) => void (h["access-control-allow-headers"] &&= "content-type") });
    const f = checks(await smoke([fewHeaders, ...site(widget), "--json"]));
    expect(f.session).toMatchObject({ status: "FAIL", message: "the browser's CORS check of /v1/conversations does not allow authorization" });

    const noOptions = await proxy({ answer: (req) => (req.method === "OPTIONS" ? { status: 405, body: "Method Not Allowed" } : undefined) });
    const b = checks(await smoke([noOptions, ...site(widget), "--json"]));
    expect(b.session).toMatchObject({ status: "FAIL", message: expect.stringMatching(/^the browser's CORS check \(OPTIONS \/v1\/sessions\) answered HTTP 405: Method Not Allowed/) });
    expect(await conversations()).toBe(0);
  });

  it("fails when a proxy buffers event streams: the conversation stream and the answer", async () => {
    const url = await proxy({ bufferStreams: true });
    const r = await smoke([url, ...site(widget), "--ask", QUESTION, "--json"]);
    expect(r.code).toBe(1);
    const c = checks(r);
    expect(c.streaming).toMatchObject({ status: "FAIL", message: expect.stringMatching(/no data on the event stream within 5\.0 s: a proxy holds it back/) });
    expect(c.streaming!.hint).toMatch(/proxy_buffering off/);
    expect(c.answer).toMatchObject({ status: "FAIL", message: expect.stringMatching(/arrived in one burst at the end/) });
    expect(c.session!.status).toBe("OK");
    expect(await conversations()).toBe(0);
  }, 30_000);

  it("warns when the first data of an event stream comes late", async () => {
    const url = await proxy({ delayStreamsMs: 2500 });
    const c = checks(await smoke([url, ...site(widget), "--json"]));
    expect(c.streaming).toMatchObject({ status: "WARN", message: expect.stringMatching(/^the first data took 2\.\d s/) });
  }, 30_000);

  it("reports widgets for signed-in users instead of failing, and checks them with a user token", async () => {
    const anonymous = await smoke([base, ...site(signedInWidget), "--json"]);
    expect(anonymous.code).toBe(0);
    let c = checks(anonymous);
    expect(c.config!.message).toMatch(/for signed-in users only/);
    expect(c.session).toMatchObject({ status: "OK", message: expect.stringMatching(/anonymous visitors are refused, as set/) });
    expect(c.streaming).toMatchObject({ status: "SKIP", message: expect.stringMatching(/pass --user-token/) });

    const token = await new SignJWT({ name: "Mario Rossi" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("mario")
      .setExpirationTime("10m")
      .sign(new TextEncoder().encode(identitySecret));
    const user = await smoke([base, ...site(signedInWidget), "--json"], { SMOKE_USER_TOKEN: token });
    expect(user.code, user.out).toBe(0);
    c = checks(user);
    expect(c.session!.message).toBe("a signed-in user's session starts");
    expect(c.streaming!.status).toBe("OK");
    expect(user.out).not.toContain(token);

    const wrong = await smoke([base, ...site(signedInWidget), "--json"], { SMOKE_USER_TOKEN: `${token.slice(0, -4)}AAAA` });
    expect(wrong.code).toBe(1);
    expect(checks(wrong).session).toMatchObject({ status: "FAIL", message: expect.stringMatching(/the user token was refused/) });
    expect(await conversations()).toBe(0);
  });

  it("explains a server it cannot reach: nothing listening, or HTTPS on a plain-http port", async () => {
    const closed = createServer();
    const url = await listen(closed);
    await new Promise((r) => closed.close(r));
    const refused = await smoke([url]);
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/^FAIL {2}Server {10}127\.0\.0\.1:\d+ refuses the connection/m);
    // One line: nothing else can be checked.
    expect(refused.out.match(/^(OK|WARN|FAIL|SKIP) /gm)).toHaveLength(1);

    const tls = await smoke([base.replace("http:", "https:"), "--json"]);
    expect(tls.code).toBe(1);
    expect(checks(tls).server!.message).toMatch(/the HTTPS handshake with 127\.0\.0\.1:\d+ failed/);
  });

  it("refuses unclear arguments with exit status 2", async () => {
    const none = await smoke([]);
    expect(none.code).toBe(2);
    expect(none.err).toMatch(/give the server's public address/);
    const half = await smoke([base, "--widget", widget]);
    expect(half.code).toBe(2);
    expect(half.err).toMatch(/--widget and --origin go together/);
  });
});

describe("deployment check helpers", () => {
  it("wants HTTPS with HSTS, except on this computer", () => {
    expect(httpsFinding("http://localhost:8787", SITE, null).status).toBe("OK");
    expect(httpsFinding("http://127.0.0.1:8787", SITE, null).status).toBe("OK");
    expect(httpsFinding("http://assistant.example.com", SITE, null)).toMatchObject({ status: "FAIL", message: expect.stringMatching(/mixed content/) });
    expect(httpsFinding("http://10.0.0.5:8787", "http://intranet.example", null).status).toBe("WARN");
    expect(httpsFinding("https://assistant.example.com", SITE, null)).toMatchObject({ status: "WARN", message: expect.stringMatching(/Strict-Transport-Security/) });
    expect(httpsFinding("https://assistant.example.com", SITE, "max-age=31536000").status).toBe("OK");
    expect(httpsFinding("https://assistant.example.com", SITE, "max-age=0").status).toBe("WARN");
  });

  it("tells this computer, private networks and public addresses apart", () => {
    for (const ip of ["127.0.0.1", "127.8.0.1", "::1", "::ffff:127.0.0.1"]) expect(addressKind(ip), ip).toBe("loopback");
    for (const ip of ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.1.1", "100.64.0.1", "fd12::1", "fe80::1", "::ffff:192.168.0.1"]) expect(addressKind(ip), ip).toBe("private");
    for (const ip of ["8.8.8.8", "172.32.0.1", "192.169.0.1", "100.128.0.1", "2001:db8::1"]) expect(addressKind(ip), ip).toBe("public");
  });

  it("warns about a server on a private address only for a public site", () => {
    expect(addressFinding("assistant.example.com", ["203.0.113.5"], SITE, []).message).toBe("assistant.example.com is 203.0.113.5 (public)");
    expect(addressFinding("localhost", ["::1", "127.0.0.1"], SITE, []).message).toMatch(/this computer/);
    expect(addressFinding("assistant.intranet", ["10.0.0.5"], SITE, ["93.184.215.14"])).toMatchObject({ status: "WARN", message: expect.stringMatching(/Local Network Access/) });
    expect(addressFinding("assistant.intranet", ["10.0.0.5"], "https://intranet.example", ["10.0.0.9"])).toMatchObject({ status: "OK", message: expect.stringMatching(/private network/) });
    expect(addressFinding("assistant.intranet", [], SITE, []).status).toBe("SKIP");
  });

  it("says what is wrong with a certificate, a name or a timeout", () => {
    const failed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
    const url = "https://assistant.example.com/healthz";
    expect(networkProblem(failed("SELF_SIGNED_CERT_IN_CHAIN"), url, 10_000)).toMatchObject({ message: expect.stringMatching(/not trusted/), hint: expect.stringMatching(/NODE_EXTRA_CA_CERTS/) });
    expect(networkProblem(failed("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"), url, 10_000).message).toMatch(/not trusted/);
    expect(networkProblem(failed("CERT_HAS_EXPIRED"), url, 10_000).message).toMatch(/has expired/);
    expect(networkProblem(failed("ERR_TLS_CERT_ALTNAME_INVALID"), url, 10_000).message).toMatch(/not for assistant\.example\.com/);
    expect(networkProblem(failed("ENOTFOUND"), url, 10_000).message).toMatch(/does not resolve \(DNS\)/);
    expect(networkProblem(Object.assign(new Error("timed out"), { name: "TimeoutError" }), url, 10_000).message).toBe("no answer from assistant.example.com within 10.0 s");
  });

  it("sees a burst only when events written over time arrive together", () => {
    const ev = (writtenMs: number, at: number) => ({ ts: new Date(1_800_000_000_000 + writtenMs).toISOString(), at });
    expect(burst([ev(0, 100), ev(600, 700), ev(1500, 1600)])).toBe(false);
    expect(burst([ev(0, 1600), ev(600, 1601), ev(1500, 1603)])).toBe(true);
    // Too fast to tell.
    expect(burst([ev(0, 100), ev(300, 101), ev(600, 102)])).toBe(false);
  });

  it("reads the options from the command line, then from SMOKE_* variables", () => {
    expect(readOptions(["https://a.example/", "--origin", "https://www.example.com/page"], { SMOKE_WIDGET: "wgt_1", SMOKE_TIMEOUT: "3" })).toMatchObject({
      base: "https://a.example",
      widget: "wgt_1",
      origin: "https://www.example.com",
      timeoutMs: 3000,
      json: false,
    });
    expect(readOptions([], { SMOKE_URL: "http://localhost:8787", SMOKE_JSON: "1" })).toMatchObject({ base: "http://localhost:8787", json: true });
    expect(() => readOptions(["ftp://a.example"], {})).toThrow(/not an http\(s\) address/);
    expect(() => readOptions(["https://a.example", "--timeout", "0"], {})).toThrow(/--timeout/);
  });

  it("names settings and console pages in its hints, not documentation files a release package lacks", () => {
    const code = readFileSync(SCRIPT, "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*\*)/.test(line))
      .join("\n");
    expect(code).not.toMatch(/docs\/|\.md\b|status\.sh/);
  });

  // The real build, when there is one: the loader names the file the manifest lists.
  const dist = join(root, "packages", "widget", "dist");
  it.skipIf(!existsSync(join(dist, "manifest.json")))("finds the chat UI file in the built loader", () => {
    const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8")) as { app: string };
    expect(appFileName(readFileSync(join(dist, "loader.js"), "utf8"))).toBe(manifest.app);
  });
});
