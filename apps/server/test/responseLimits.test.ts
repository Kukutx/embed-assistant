/**
 * What model servers answer is read within limits (MODEL_RESPONSE_MAX_BYTES for an answer read whole, 2 MB by default;
 * MODEL_STREAM_LINE_MAX_BYTES for a line of a stream, 1 MB): an oversized answer or an endless line ends the call with
 * `too_large`, and the rest is not downloaded. Error answers are read only as far as the logs need.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { buildChatModel, connectionError, listProviderModels, testConnection } from "../src/models/connections.js";
import { DEFAULT_RESPONSE_MAX_BYTES, DEFAULT_STREAM_LINE_MAX_BYTES, ResponseTooLarge, responseLimits, setResponseLimits } from "../src/models/limits.js";
import { OpenAICompatibleChat } from "../src/models/openaiCompatible.js";
import { readSseData } from "../src/models/sse.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createSql } from "../src/db/pool.js";
import { createLogger } from "../src/lib/log.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

/** Bytes each endless answer sent before the client stopped reading it. */
const sent: Record<string, number> = {};

/** Writes `piece` until the client goes away (or 64 MB, so that a test that fails cannot hang). */
function endless(path: string, rs: ServerResponse, head: Record<string, string>, first: string, piece: string, status = 200) {
  rs.writeHead(status, head);
  rs.write(first);
  sent[path] = 0;
  let open = true;
  rs.on("close", () => (open = false));
  const pump = () => {
    while (open && sent[path]! < 64 * 1024 * 1024) {
      sent[path]! += piece.length;
      if (!rs.write(piece)) return void rs.once("drain", pump);
    }
    rs.end();
  };
  pump();
}

const json = (rs: ServerResponse, body: string, head: Record<string, string> = {}) => rs.writeHead(200, { "content-type": "application/json", ...head }).end(body);
const list = (n: number) => JSON.stringify({ data: Array.from({ length: n }, (_, i) => ({ id: `model-${i}-${"x".repeat(80)}` })) });

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((rq, rs) => {
    rq.resume();
    const path = new URL(rq.url ?? "/", "http://x").pathname;
    switch (path) {
      case "/small/models":
        return json(rs, list(10));
      case "/big/models": // 3 MB, streamed without a length
        return endless(path, rs, { "content-type": "application/json" }, '{"data":[', '{"id":"padding-padding-padding-padding-padding"},', 200);
      case "/declared/models": {
        const body = list(30_000); // about 3 MB, with its length
        return json(rs, body, { "content-length": String(Buffer.byteLength(body)) });
      }
      case "/sized/models":
        return json(rs, list(1000)); // about 100 KB
      case "/line/chat/completions":
      case "/line/v1/messages":
        return endless(path, rs, { "content-type": "text/event-stream" }, "data: ", "a".repeat(16 * 1024));
      case "/event/chat/completions": // short data lines, never a blank line to end the event
        return endless(path, rs, { "content-type": "text/event-stream" }, "", `data: ${"b".repeat(100)}\n`);
      case "/error/chat/completions":
        return endless(path, rs, { "content-type": "text/plain" }, "upstream failure: ", "c".repeat(16 * 1024), 500);
      case "/long/chat/completions": {
        // A long answer in short lines: 4,000 events, about 400 KB in all.
        rs.writeHead(200, { "content-type": "text/event-stream" });
        for (let i = 0; i < 4000; i++) rs.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(50) } }] })}

`);
        return void rs.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}

data: [DONE]

`);
      }
      case "/ok/chat/completions":
        return rs
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(`data: ${JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      default:
        rs.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
});

afterEach(() => setResponseLimits({}));

const target = (path: string, provider: "anthropic" | "openai-compatible" = "openai-compatible") => ({ id: "test", provider, baseUrl: `${base}${path}`, model: "m", apiKey: "sk-test-limits" });

describe("model server answers within limits", () => {
  it("has the documented defaults, and settings that change them", () => {
    expect(responseLimits()).toEqual({ bodyBytes: DEFAULT_RESPONSE_MAX_BYTES, lineBytes: DEFAULT_STREAM_LINE_MAX_BYTES });
    expect(DEFAULT_RESPONSE_MAX_BYTES).toBe(2 * 1024 * 1024);
    const cfg = loadConfig({ SECRET_KEY: "x".repeat(32), MODEL_RESPONSE_MAX_BYTES: "100000", MODEL_STREAM_LINE_MAX_BYTES: "20000" });
    expect([cfg.MODEL_RESPONSE_MAX_BYTES, cfg.MODEL_STREAM_LINE_MAX_BYTES]).toEqual([100_000, 20_000]);
    const plain = loadConfig({ SECRET_KEY: "x".repeat(32) });
    expect([plain.MODEL_RESPONSE_MAX_BYTES, plain.MODEL_STREAM_LINE_MAX_BYTES]).toEqual([DEFAULT_RESPONSE_MAX_BYTES, DEFAULT_STREAM_LINE_MAX_BYTES]);
  });

  it("refuses a model list larger than the limit, read or declared, with too_large", async () => {
    expect(await listProviderModels(target("/small"), true)).toHaveLength(10);
    for (const path of ["/big", "/declared"]) {
      const err = await listProviderModels(target(path), true).catch((e: unknown) => e);
      expect(err, path).toBeInstanceOf(ResponseTooLarge);
      expect(connectionError(err, true).details, path).toEqual({ reason: "too_large" });
    }
    // Stopped at the limit, not read to the end.
    expect(sent["/big/models"]).toBeLessThan(8 * 1024 * 1024);
  });

  it("follows MODEL_RESPONSE_MAX_BYTES", async () => {
    expect(await listProviderModels(target("/sized"), true)).toHaveLength(1000);
    setResponseLimits({ bodyBytes: 64 * 1024 });
    await expect(listProviderModels(target("/sized"), true)).rejects.toBeInstanceOf(ResponseTooLarge);
  });

  it("ends a streamed answer whose line never ends: console connections (OpenAI-compatible and Claude)", async () => {
    setResponseLimits({ lineBytes: 64 * 1024 });
    for (const [path, provider] of [["/line", "openai-compatible"], ["/line", "anthropic"]] as const) {
      const started = Date.now();
      const r = await testConnection(target(path, provider), true);
      expect(r, provider).toMatchObject({ ok: false, code: "too_large" });
      expect(Date.now() - started, provider).toBeLessThan(10_000);
    }
    expect(sent["/line/chat/completions"]).toBeLessThan(8 * 1024 * 1024);
    expect(sent["/line/v1/messages"]).toBeLessThan(8 * 1024 * 1024);
    expect((await testConnection(target("/ok"), true)).ok).toBe(true);
  });

  it("ends a streamed answer whose line never ends: the server's own models (no console connection)", async () => {
    setResponseLimits({ lineBytes: 64 * 1024 });
    for (const path of ["/line", "/event"]) {
      const model = new OpenAICompatibleChat({ id: "own", baseUrl: `${base}${path}`, model: "m", requiresKey: false });
      const run = async () => {
        for await (const _ of model.stream({ system: "s", messages: [{ role: "user", content: "q" }], question: "q", sources: [], maxOutputTokens: 10, signal: AbortSignal.timeout(30_000) })) void _;
      };
      await expect(run(), path).rejects.toBeInstanceOf(ResponseTooLarge);
    }
    expect(sent["/event/chat/completions"]).toBeLessThan(8 * 1024 * 1024);
  });

  it("caps a line in the SSE reader itself", async () => {
    const enc = new TextEncoder();
    const of = (...parts: string[]) => new ReadableStream<Uint8Array>({ start: (c) => (parts.forEach((p) => c.enqueue(enc.encode(p))), c.close()) });
    const read = async (s: ReadableStream<Uint8Array>, max: number) => {
      const out: string[] = [];
      for await (const d of readSseData(s, max)) out.push(d);
      return out;
    };
    expect(await read(of("data: one\n\n", "data: two\n", "data: more\n\n"), 100)).toEqual(["one", "two\nmore"]);
    await expect(read(of(`data: ${"x".repeat(200)}`), 100)).rejects.toBeInstanceOf(ResponseTooLarge);
    await expect(read(of(...Array.from({ length: 10 }, () => `data: ${"y".repeat(20)}\n`)), 100)).rejects.toBeInstanceOf(ResponseTooLarge);
  });

  it("reads only the start of an error answer", async () => {
    const started = Date.now();
    const r = await testConnection(target("/error"), true);
    expect(r).toMatchObject({ ok: false, code: "upstream_error", status: 500 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(sent["/error/chat/completions"]).toBeLessThan(8 * 1024 * 1024);
    // The server's own models too.
    const model = new OpenAICompatibleChat({ id: "own", baseUrl: `${base}/error`, model: "m", requiresKey: false });
    const err = await (async () => {
      for await (const _ of model.stream({ system: "s", messages: [{ role: "user", content: "q" }], question: "q", sources: [], maxOutputTokens: 10, signal: AbortSignal.timeout(30_000) })) void _;
    })().catch((e: unknown) => e as { status?: number; detail?: string });
    expect(err).toMatchObject({ status: 500 });
    expect(err.detail?.length).toBeLessThanOrEqual(300);
    expect(sent["/error/chat/completions"]).toBeLessThan(8 * 1024 * 1024);
  });

  it("lets a long answer in short lines through, past the line limit in all", async () => {
    setResponseLimits({ lineBytes: 64 * 1024 });
    for (const model of [buildChatModel(target("/long"), true), new OpenAICompatibleChat({ id: "own", baseUrl: `${base}/long`, model: "m", requiresKey: false })]) {
      let text = "";
      for await (const c of model.stream({ system: "s", messages: [{ role: "user", content: "q" }], question: "q", sources: [], maxOutputTokens: 10, signal: AbortSignal.timeout(30_000) })) {
        if (c.type === "text") text += c.text;
      }
      expect(text.length).toBe(4000 * 50);
    }
  });

});

describe.skipIf(!DB)("limits set at start-up (postgres)", () => {
  it("applies MODEL_RESPONSE_MAX_BYTES and MODEL_STREAM_LINE_MAX_BYTES", async () => {
    // No query runs: the services are only built.
    const sql = createSql(DB!, 1);
    try {
      const cfg = loadConfig({ SECRET_KEY: "x".repeat(32), DATABASE_URL: DB, LOG_LEVEL: "silent", MODEL_RESPONSE_MAX_BYTES: "100000", MODEL_STREAM_LINE_MAX_BYTES: "20000" });
      const s = createServices(cfg, { sql, log: createLogger("silent"), models: new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }) });
      expect(responseLimits()).toEqual({ bodyBytes: 100_000, lineBytes: 20_000 });
      await s.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
