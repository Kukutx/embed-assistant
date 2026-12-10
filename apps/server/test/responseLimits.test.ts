/**
 * What model servers answer is read within limits (MODEL_RESPONSE_MAX_BYTES for an answer read whole, 2 MB by default;
 * MODEL_STREAM_LINE_MAX_BYTES for a line or an event of a stream and a tool call's arguments, 1 MB; MODEL_STREAM_MAX_BYTES
 * for a stream in all, 16 MB): past one the call ends with `too_large`, and the rest is not downloaded. Error answers are
 * read only as far as the logs need, whatever their type. Console connections and the server's own models alike.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { checkConfig, loadConfig } from "../src/config.js";
import { buildChatModel, connectionError, listProviderModels, testConnection } from "../src/models/connections.js";
import { DEFAULT_RESPONSE_MAX_BYTES, DEFAULT_STREAM_LINE_MAX_BYTES, DEFAULT_STREAM_MAX_BYTES, ResponseTooLarge, responseLimits, setResponseLimits } from "../src/models/limits.js";
import { HttpReranker } from "../src/models/rerank.js";
import { EMBEDDING_BYTES_PER_TEXT, EMBEDDINGS_ANSWER_MAX_BYTES, embeddingsAnswerBytes, OpenAICompatibleChat, OpenAICompatibleEmbeddings } from "../src/models/openaiCompatible.js";
import { readSseData } from "../src/models/sse.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createSql } from "../src/db/pool.js";
import { createLogger } from "../src/lib/log.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

/** Bytes each endless answer sent before the client stopped reading it, and whether the client closed it. */
const sent: Record<string, number> = {};
const closed: Record<string, boolean> = {};

/** Writes `piece` until the client goes away (or 64 MB, so that a test that fails cannot hang). */
function endless(path: string, rs: ServerResponse, head: Record<string, string>, first: string, piece: string, status = 200) {
  rs.writeHead(status, head);
  rs.write(first);
  sent[path] = 0;
  closed[path] = false;
  let open = true;
  rs.on("close", () => {
    open = false;
    closed[path] = true;
  });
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

/** The start of an Anthropic Messages stream. */
const START = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`;
const ask = { system: "s", messages: [{ role: "user" as const, content: "q" }], question: "q", sources: [], maxOutputTokens: 10 };
/** Reads a model's whole answer; the error it ends with, if any. */
const drain = async (model: { stream: (r: typeof ask & { signal: AbortSignal }) => AsyncIterable<unknown> }) => {
  try {
    for await (const _ of model.stream({ ...ask, signal: AbortSignal.timeout(30_000) })) void _;
    return null;
  } catch (err) {
    return err;
  }
};
const MB8 = 8 * 1024 * 1024;
/** Embeddings of a batch of 64 texts in 4,096 dimensions, every number written in full. */
const WIDE = JSON.stringify({ data: Array.from({ length: 64 }, (_, index) => ({ object: "embedding", index, embedding: Array.from({ length: 4096 }, (_, i) => -0.0012345678901234567 - i * 1e-19) })) });
/** Thirty long passages, as a search reranks them. */
const ECHOED = Array.from({ length: 30 }, (_, i) => `${i} ${"Città è aperta. ".repeat(250)}`);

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
      case "/anth-datalines/v1/messages": // data lines, never a blank line to end the event
        return endless(path, rs, { "content-type": "text/event-stream" }, `${START}event: content_block_delta\n`, `data: ${"d".repeat(1000)}\n`);
      case "/anth-crlf/v1/messages": // data lines ending in CRLF, never a blank line
        return endless(path, rs, { "content-type": "text/event-stream" }, `${START}event: content_block_delta\r\n`, `data: ${"d".repeat(1000)}\r\n`);
      case "/anth-comments/v1/messages": // comment lines, never a blank line
        return endless(path, rs, { "content-type": "text/event-stream" }, START, `: ${"c".repeat(1000)}\n`);
      // Blocks that end but hand nothing on (no data, no event name): the SDK holds their lines with the next event.
      case "/anth-comment-blocks/v1/messages":
        return endless(path, rs, { "content-type": "text/event-stream" }, START, `: ${"c".repeat(1000)}\n\n`);
      case "/anth-id-blocks/v1/messages":
        return endless(path, rs, { "content-type": "text/event-stream" }, START, `id: ${"i".repeat(1000)}\n\n`);
      case "/anth-datax-blocks/v1/messages": // a field that only starts like `data`
        return endless(path, rs, { "content-type": "text/event-stream" }, START, `datax: ${"x".repeat(1000)}\n\n`);
      case "/anth-unnamed-blocks/v1/messages":
        return endless(path, rs, { "content-type": "text/event-stream" }, START, `: ${"c".repeat(1000)}\nevent: \n\n`);
      case "/anth-overrun/v1/messages": // one 8 KB event, ended in the same write, then a whole answer
        rs.writeHead(200, { "content-type": "text/event-stream" });
        return void rs.end(`${START}event: ping\ndata: ${JSON.stringify({ type: "ping", pad: "p".repeat(8 * 1024) })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`);
      case "/anth-nrn/v1/messages":
      case "/anth-named/v1/messages": {
        // A whole answer after many pings: events that end with LF then CRLF (a blank line to the SDK too), or pings
        // with a name and no data (handed on all the same).
        const named = path.startsWith("/anth-named");
        const events: [string, object][] = [
          ...Array.from({ length: 2000 }, (): [string, object] => ["ping", { type: "ping" }]),
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
          ["message_stop", { type: "message_stop" }],
        ];
        rs.writeHead(200, { "content-type": "text/event-stream" });
        const block = ([name, data]: [string, object]) =>
          named && name === "ping" ? `event: ping\n\n` : `event: ${name}\ndata: ${JSON.stringify(data)}${named ? "\n\n" : "\n\r\n"}`;
        return void rs.end(START + events.map(block).join(""));
      }
      case "/anth-err-sse/v1/messages": // an error answer labelled as a stream, in complete events: only the error cut ends it early
        return endless(path, rs, { "content-type": "text/event-stream" }, "", `data: ${"e".repeat(1000)}\n\n`, 500);
      case "/anth-json/v1/messages": // not a stream, and endless
        return endless(path, rs, { "content-type": "application/json" }, '{"pad":"', "j".repeat(16 * 1024));
      case "/events/chat/completions": // complete events, without end
        return endless(path, rs, { "content-type": "text/event-stream" }, "", `data: ${JSON.stringify({ choices: [{ delta: { content: "t".repeat(1000) } }] })}\n\n`);
      case "/tools/chat/completions": // one tool call whose arguments never end, in complete events
        return endless(path, rs, { "content-type": "text/event-stream" }, "", `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "f", arguments: "a".repeat(1000) } }] } }] })}\n\n`);
      case "/done-then-more/chat/completions": // a whole answer, then padding that never ends
        return endless(path, rs, { "content-type": "text/event-stream" }, `data: ${JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, `: ${"p".repeat(1000)}\n`);
      case "/error/models":
      case "/error/rerank":
      case "/error/embeddings":
        return endless(path, rs, { "content-type": "text/plain" }, "upstream failure: ", "c".repeat(16 * 1024), 500);
      case "/big/embeddings": // a vector that never ends
        return endless(path, rs, { "content-type": "application/json" }, '{"data":[{"index":0,"embedding":[', "-0.0012345678901234567,".repeat(1024));
      case "/big/rerank":
        return endless(path, rs, { "content-type": "application/json" }, '{"results":[', '{"index":0,"relevance_score":0.5},'.repeat(256));
      case "/wide/embeddings": // 64 vectors of 4,096 dimensions, every number in full: about 6 MB
        return json(rs, WIDE);
      case "/echo/rerank": // every document repeated, escaped as some servers write it
        return json(rs, JSON.stringify({ results: ECHOED.map((d, index) => ({ index, relevance_score: 1 - index / 100, document: { text: d } })) }).replace(/è/g, "\\u00e8"));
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
    expect(responseLimits()).toEqual({ bodyBytes: DEFAULT_RESPONSE_MAX_BYTES, lineBytes: DEFAULT_STREAM_LINE_MAX_BYTES, streamBytes: DEFAULT_STREAM_MAX_BYTES });
    expect([DEFAULT_RESPONSE_MAX_BYTES, DEFAULT_STREAM_LINE_MAX_BYTES, DEFAULT_STREAM_MAX_BYTES]).toEqual([2 * 1024 * 1024, 1024 * 1024, 16 * 1024 * 1024]);
    const cfg = loadConfig({ SECRET_KEY: "x".repeat(32), MODEL_RESPONSE_MAX_BYTES: "100000", MODEL_STREAM_LINE_MAX_BYTES: "20000", MODEL_STREAM_MAX_BYTES: "2000000" });
    expect([cfg.MODEL_RESPONSE_MAX_BYTES, cfg.MODEL_STREAM_LINE_MAX_BYTES, cfg.MODEL_STREAM_MAX_BYTES]).toEqual([100_000, 20_000, 2_000_000]);
    const plain = loadConfig({ SECRET_KEY: "x".repeat(32) });
    expect([plain.MODEL_RESPONSE_MAX_BYTES, plain.MODEL_STREAM_LINE_MAX_BYTES, plain.MODEL_STREAM_MAX_BYTES]).toEqual([DEFAULT_RESPONSE_MAX_BYTES, DEFAULT_STREAM_LINE_MAX_BYTES, DEFAULT_STREAM_MAX_BYTES]);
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

  it("ends a Claude answer whose event never ends, in data lines or in comments", async () => {
    setResponseLimits({ lineBytes: 64 * 1024 });
    for (const path of ["/anth-datalines", "/anth-crlf", "/anth-comments"]) {
      expect(await testConnection(target(path, "anthropic"), true), path).toMatchObject({ ok: false, code: "too_large" });
      expect(sent[`${path}/v1/messages`], path).toBeLessThan(MB8);
    }
  });

  it("counts blocks that hand no event on into the next event, as the Claude client holds them", async () => {
    setResponseLimits({ lineBytes: 64 * 1024 });
    for (const path of ["/anth-comment-blocks", "/anth-id-blocks", "/anth-datax-blocks", "/anth-unnamed-blocks"]) {
      expect(await testConnection(target(path, "anthropic"), true), path).toMatchObject({ ok: false, code: "too_large" });
      expect(sent[`${path}/v1/messages`], path).toBeLessThan(MB8);
    }
  });

  it("ends an event where the Claude client does: after LF then CRLF, and after a name without data", async () => {
    setResponseLimits({ lineBytes: 4 * 1024 });
    for (const path of ["/anth-nrn", "/anth-named"]) expect(await testConnection(target(path, "anthropic"), true), path).toMatchObject({ ok: true });
  });

  it("stops a line longer than the limit also when it ends in the same piece of the answer", async () => {
    setResponseLimits({ lineBytes: 4 * 1024 });
    expect(await testConnection(target("/anth-overrun", "anthropic"), true)).toMatchObject({ ok: false, code: "too_large" });
  });

  it("cuts an error answer whatever its type, also one labelled as a stream", async () => {
    const started = Date.now();
    expect(await testConnection(target("/anth-err-sse", "anthropic"), true)).toMatchObject({ ok: false, code: "upstream_error", status: 500 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(sent["/anth-err-sse/v1/messages"]).toBeLessThan(MB8);
  });

  it("caps a Claude answer that is not a stream as a whole", async () => {
    setResponseLimits({ bodyBytes: 64 * 1024 });
    expect(await testConnection(target("/anth-json", "anthropic"), true)).toMatchObject({ ok: false, code: "too_large" });
    expect(sent["/anth-json/v1/messages"]).toBeLessThan(MB8);
  });

  it("ends a streamed answer of complete events past MODEL_STREAM_MAX_BYTES", async () => {
    setResponseLimits({ streamBytes: 1024 * 1024 });
    const err = await drain(buildChatModel(target("/events"), true));
    expect(err).toBeInstanceOf(ResponseTooLarge);
    expect(String((err as Error).message)).toMatch(/MODEL_STREAM_MAX_BYTES/);
    expect(sent["/events/chat/completions"]).toBeLessThan(MB8);
  });

  it("ends a tool call whose arguments never end, as long as a line at most", async () => {
    setResponseLimits({ lineBytes: 64 * 1024 });
    // The server's own model without the capped fetch: the client's own count stops it.
    const err = await drain(new OpenAICompatibleChat({ id: "own", baseUrl: `${base}/tools`, model: "m", requiresKey: false }));
    expect(err).toBeInstanceOf(ResponseTooLarge);
    expect(String((err as Error).message)).toMatch(/tool call/);
    expect(sent["/tools/chat/completions"]).toBeLessThan(MB8);
  });

  it("caps the server's own Claude and OpenAI-compatible deployments as it caps console connections", async () => {
    setResponseLimits({ lineBytes: 64 * 1024, streamBytes: 1024 * 1024 });
    const own = new ModelRegistry({
      deployments: [
        { id: "own-claude", provider: "anthropic", model: "m", apiKey: "sk-test-limits", baseUrl: `${base}/line` },
        { id: "own-oai", provider: "openai-compatible", model: "m", baseUrl: `${base}/events`, requiresKey: false, vision: false },
      ],
      aliases: { standard: ["own-claude", "own-oai"] },
    });
    expect(await drain(own.deployment("own-claude")!)).toBeInstanceOf(Error);
    expect(sent["/line/v1/messages"]).toBeLessThan(MB8);
    const err = await drain(own.deployment("own-oai")!);
    expect(String((err as Error).message)).toMatch(/MODEL_STREAM_MAX_BYTES/);
    expect(sent["/events/chat/completions"]).toBeLessThan(MB8);
  });

  it("stops the download once the answer is read", async () => {
    const res = await fetch(`${base}/done-then-more/chat/completions`);
    const seen: string[] = [];
    for await (const d of readSseData(res.body!)) {
      seen.push(d);
      if (d === "[DONE]") break;
    }
    expect(seen.at(-1)).toBe("[DONE]");
    const until = Date.now() + 3000;
    while (!closed["/done-then-more/chat/completions"] && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    expect(closed["/done-then-more/chat/completions"]).toBe(true);
  });

  it("reads an embeddings or rerank answer within its limit, with room for large batches and long passages", async () => {
    // Large and legitimate: past MODEL_RESPONSE_MAX_BYTES, within the room each text has.
    expect(Buffer.byteLength(WIDE)).toBeGreaterThan(DEFAULT_RESPONSE_MAX_BYTES * 2);
    const wide = new OpenAICompatibleEmbeddings({ id: "e", baseUrl: `${base}/wide`, model: "m" });
    const vectors = await wide.embed(Array.from({ length: 64 }, (_, i) => `text ${i}`), AbortSignal.timeout(30_000));
    expect(vectors.map((v) => v.length)).toEqual(Array(64).fill(4096));
    expect(embeddingsAnswerBytes(64)).toBe(64 * EMBEDDING_BYTES_PER_TEXT);
    expect(embeddingsAnswerBytes(1)).toBe(DEFAULT_RESPONSE_MAX_BYTES);
    // Never past 256 MiB, whatever the batch.
    expect(embeddingsAnswerBytes(1024)).toBe(EMBEDDINGS_ANSWER_MAX_BYTES);
    expect(embeddingsAnswerBytes(2048)).toBe(EMBEDDINGS_ANSWER_MAX_BYTES);
    // Without end: stopped at the limit, not read to the end.
    const big = await new OpenAICompatibleEmbeddings({ id: "e", baseUrl: `${base}/big`, model: "m" }).embed(["a"], AbortSignal.timeout(30_000)).catch((e: unknown) => e);
    expect(big).toBeInstanceOf(ResponseTooLarge);
    expect(sent["/big/embeddings"]).toBeLessThan(MB8);
    const rerank = await new HttpReranker({ id: "r", baseUrl: `${base}/big`, model: "m" }).rerank("q", ["a"], 1, AbortSignal.timeout(30_000)).catch((e: unknown) => e);
    expect(rerank).toBeInstanceOf(ResponseTooLarge);
    expect(sent["/big/rerank"]).toBeLessThan(MB8);
    // A reranker that repeats each passage, under the smallest MODEL_RESPONSE_MAX_BYTES.
    setResponseLimits({ bodyBytes: 65_536 });
    expect(await new HttpReranker({ id: "r", baseUrl: `${base}/echo`, model: "m" }).rerank("q", ECHOED, 30, AbortSignal.timeout(30_000))).toHaveLength(30);
  });

  it("warns at start-up about a batch whose answers could need more than the ceiling", () => {
    const check = (env: Record<string, string>) => checkConfig(loadConfig({ SECRET_KEY: "x".repeat(32), ...env }), env).warnings.filter((w) => /embeddings answer/.test(w));
    const embeddings = { EMBEDDINGS_BASE_URL: "http://127.0.0.1:9/v1", EMBEDDINGS_MODEL: "m" };
    expect(check({ ...embeddings, EMBEDDINGS_BATCH_SIZE: "1024" })).toEqual([]);
    expect(check({ ...embeddings })).toEqual([]);
    expect(check({ ...embeddings, EMBEDDINGS_BATCH_SIZE: "2048" })).toEqual([expect.stringMatching(/^EMBEDDINGS_BATCH_SIZE is 2048: .*Set 1024 or less/)]);
  });

  it("reads only the start of an embeddings error answer", async () => {
    const err = await new OpenAICompatibleEmbeddings({ id: "e", baseUrl: `${base}/error`, model: "m" }).embed(["a"], AbortSignal.timeout(30_000)).catch((e: unknown) => e as { status?: number; message?: string });
    expect(err).toMatchObject({ status: 500 });
    expect(err.message).toMatch(/^embeddings 500: upstream failure: c+$/);
    expect(sent["/error/embeddings"]).toBeLessThan(MB8);
  });

  it("reads only the start of a model list's or a reranker's error answer", async () => {
    const list = await listProviderModels(target("/error"), true).catch((e: unknown) => e as { status?: number });
    expect(list).toMatchObject({ status: 500 });
    expect(sent["/error/models"]).toBeLessThan(MB8);
    const rerank = await new HttpReranker({ id: "r", baseUrl: `${base}/error`, model: "m" }).rerank("q", ["a"], 1, AbortSignal.timeout(30_000)).catch((e: unknown) => e as { status?: number });
    expect(rerank).toMatchObject({ status: 500 });
    expect(sent["/error/rerank"]).toBeLessThan(MB8);
  });
});

describe.skipIf(!DB)("limits set at start-up (postgres)", () => {
  it("applies MODEL_RESPONSE_MAX_BYTES, MODEL_STREAM_LINE_MAX_BYTES and MODEL_STREAM_MAX_BYTES", async () => {
    // No query runs: the services are only built.
    const sql = createSql(DB!, 1);
    try {
      const cfg = loadConfig({ SECRET_KEY: "x".repeat(32), DATABASE_URL: DB, LOG_LEVEL: "silent", MODEL_RESPONSE_MAX_BYTES: "100000", MODEL_STREAM_LINE_MAX_BYTES: "20000", MODEL_STREAM_MAX_BYTES: "2000000" });
      const s = createServices(cfg, { sql, log: createLogger("silent"), models: new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }) });
      expect(responseLimits()).toEqual({ bodyBytes: 100_000, lineBytes: 20_000, streamBytes: 2_000_000 });
      await s.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
