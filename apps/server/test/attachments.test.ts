/** Images (for vision models) and files (read as text, any language model) that visitors attach to a question. */
import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { cleanName, readFileText, sniffImage } from "../src/attachments/attachments.js";
import { parseInWorker, zipInflatedSize } from "../src/knowledge/parse.js";
import { extractDocument } from "../src/knowledge/extract.js";
import { HTML_LIMITS } from "../src/knowledge/html.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { purgeExpired } from "../src/lib/retention.js";
import { toAnthropicMessages } from "../src/models/anthropic.js";
import { toOpenAIMessages } from "../src/models/openaiCompatible.js";
import { ModelRegistry, withoutImages } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = Uint8Array.from([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBPVP8 ")]);
const SVG = Uint8Array.from(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
const fixture = (name: string) => Uint8Array.from(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

describe("attachments (unit)", () => {
  it("detects the type from the bytes, never from the name", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(WEBP)).toBe("image/webp");
    expect(sniffImage(Uint8Array.from(Buffer.from("GIF89a....")))).toBe("image/gif");
    expect(sniffImage(SVG)).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });

  it("measures what a Word file really unpacks to, so zip bombs are refused before they are opened", async () => {
    const docx = Buffer.from(readFileSync(new URL("./fixtures/shipping.docx", import.meta.url)));
    const size = zipInflatedSize(docx, 64 * 1024 * 1024);
    expect(size).toBeGreaterThan(docx.length);
    expect(size).toBeLessThan(1024 * 1024);
    // The archive's own size claims are not trusted: a lying directory changes nothing.
    const liar = Buffer.from(docx);
    const end = liar.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    liar.writeUInt32LE(0xfffffff0, liar.readUInt32LE(end + 16) + 24);
    expect(zipInflatedSize(liar, 64 * 1024 * 1024)).toBe(size);
    // A real bomb (50 MiB of zeros in a few KiB) stops at the cap without unpacking it all.
    expect(zipInflatedSize(zipOf("word/document.xml", Buffer.alloc(50 * 1024 * 1024)), 1024 * 1024)).toBe(1024 * 1024 + 1);
    expect(zipInflatedSize(Buffer.from("not a zip at all, just text padding......"), 1024)).toBeNull();
    // An end record that hides entries (count 0, or a directory size that skips some) is refused:
    // zip readers find entries by their signatures, so every one must be measured.
    const hidden = Buffer.from(docx);
    const eocd = hidden.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    hidden.writeUInt16LE(0, eocd + 8);
    hidden.writeUInt16LE(0, eocd + 10);
    expect(zipInflatedSize(hidden, 64 * 1024 * 1024)).toBeNull();
    const short = Buffer.from(docx);
    short.writeUInt16LE(short.readUInt16LE(eocd + 10) - 1, eocd + 10);
    short.writeUInt16LE(short.readUInt16LE(eocd + 8) - 1, eocd + 8);
    expect(zipInflatedSize(short, 64 * 1024 * 1024)).toBeNull();
    // A directory that stops short of the end record leaves a gap where a reader finds more
    // entries (or shifted offsets): the last entry is moved out of the counted directory.
    const gap = Buffer.from(docx);
    let lastEntry = gap.readUInt32LE(eocd + 16);
    for (let n = 1, at = lastEntry; n < gap.readUInt16LE(eocd + 10); n++) {
      at += 46 + gap.readUInt16LE(at + 28) + gap.readUInt16LE(at + 30) + gap.readUInt16LE(at + 32);
      lastEntry = at;
    }
    gap.writeUInt16LE(gap.readUInt16LE(eocd + 10) - 1, eocd + 10);
    gap.writeUInt16LE(gap.readUInt16LE(eocd + 8) - 1, eocd + 8);
    gap.writeUInt32LE(lastEntry - gap.readUInt32LE(eocd + 16), eocd + 12);
    expect(zipInflatedSize(gap, 64 * 1024 * 1024)).toBeNull();
    // ZIP64 markers point readers elsewhere, so they are refused too.
    const zip64 = Buffer.from(docx);
    zip64.writeUInt32LE(0xffffffff, eocd + 12);
    expect(zipInflatedSize(zip64, 64 * 1024 * 1024)).toBeNull();
    await expect(parseInWorker("docx", zipOf("word/document.xml", Buffer.alloc(8 * 1024 * 1024)), { maxPages: 10, timeoutMs: 5000, maxUnpackedBytes: 1024 * 1024, partial: true })).rejects.toThrow(/too large/);
    // Measuring happens in the worker too: unpacking a big file never stalls the server's event loop.
    const big = zipOf("word/document.xml", Buffer.alloc(128 * 1024 * 1024));
    let lag = 0;
    let last = Date.now();
    const tick = setInterval(() => {
      lag = Math.max(lag, Date.now() - last);
      last = Date.now();
    }, 10);
    await expect(parseInWorker("docx", big, { maxPages: 10, timeoutMs: 20_000, maxUnpackedBytes: 64 * 1024 * 1024, partial: true })).rejects.toThrow(/too large/);
    clearInterval(tick);
    expect(lag).toBeLessThan(150);
    expect((await parseInWorker("docx", docx, { maxPages: 10, timeoutMs: 20_000, maxUnpackedBytes: 1024 * 1024, partial: true })).kind).toBe("docx");
  });

  it("reads a Word file as a page is read, within its limits", async () => {
    const read = (breaks: number) =>
      extractDocument(zipOf("word/document.xml", Buffer.from(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Inizio</w:t>${"<w:br/>".repeat(breaks)}<w:t>Fine</w:t></w:r></w:p></w:body></w:document>`)), { contentType: "", name: "f.docx" });
    const whole = await read(HTML_LIMITS.elements - 10);
    expect(whole.text).toBe("Inizio\n\nFine");
    expect(whole.truncated).toBeUndefined();
    expect(await read(HTML_LIMITS.elements)).toMatchObject({ text: "Inizio", truncated: true });
  });

  it("reads PDFs in a worker with a time limit and a page cap", async () => {
    const pdf = Buffer.from(readFileSync(new URL("./fixtures/returns.pdf", import.meta.url)));
    const r = await parseInWorker("pdf", pdf, { maxPages: 1, timeoutMs: 20_000, maxUnpackedBytes: 1, partial: true });
    expect(r.kind === "pdf" && r.pages.length).toBe(1);
    await expect(parseInWorker("pdf", pdf, { maxPages: 10, timeoutMs: 1, maxUnpackedBytes: 1, partial: true })).rejects.toThrow(/too long/);
    await expect(parseInWorker("pdf", Buffer.from("%PDF-1.7 broken"), { maxPages: 10, timeoutMs: 20_000, maxUnpackedBytes: 1, partial: true })).rejects.toThrow();
  });

  it("gives visitors' files a queue of their own, and says when it is full", async () => {
    const pdf = Buffer.from(readFileSync(new URL("./fixtures/returns.pdf", import.meta.url)));
    const visitor = { maxPages: 1, timeoutMs: 20_000, maxUnpackedBytes: 1, partial: true, lane: "visitor" as const };
    // One running and 16 waiting fill the visitors' queue: the next one is told the server is busy...
    const queued = Array.from({ length: 17 }, () => parseInWorker("pdf", pdf, visitor));
    await expect(parseInWorker("pdf", pdf, visitor)).rejects.toMatchObject({ badFile: false, message: expect.stringMatching(/busy/) });
    // ...while knowledge work goes ahead in its own queue.
    expect((await parseInWorker("pdf", pdf, { ...visitor, lane: "knowledge" })).kind).toBe("pdf");
    expect((await Promise.all(queued)).every((r) => r.kind === "pdf")).toBe(true);
  }, 60_000);

  it("lets a visitor who leaves give up their place, queued or running", async () => {
    const pdf = Buffer.from(readFileSync(new URL("./fixtures/returns.pdf", import.meta.url)));
    const visitor = { maxPages: 1, timeoutMs: 20_000, maxUnpackedBytes: 1, partial: true, lane: "visitor" as const };
    const left = Array.from({ length: 17 }, () => new AbortController());
    const gone = left.map((a) => parseInWorker("pdf", pdf, visitor, a.signal).then(() => null, (err: Error) => err.message));
    // The queue is full; every visitor leaves, the running one and the 16 waiting...
    for (const a of left) a.abort();
    expect(await Promise.all(gone)).toEqual(left.map(() => "the upload was cancelled"));
    // ...so the queue is free again at once, and a new visitor is read.
    const stayed = Array.from({ length: 17 }, () => parseInWorker("pdf", pdf, visitor));
    expect((await Promise.all(stayed)).every((r) => r.kind === "pdf")).toBe(true);
    const already = new AbortController();
    already.abort();
    await expect(parseInWorker("pdf", pdf, visitor, already.signal)).rejects.toThrow(/cancelled/);
  }, 60_000);

  it("reads a visitor's text file in the charset its upload declares", async () => {
    const gbk = Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3]);
    const r = await readFileText(gbk, { name: "note.txt", contentType: "text/plain; charset=gbk" });
    expect(r).toMatchObject({ mediaType: "text/plain", text: "你好" });
  });

  it("cleans display names", () => {
    expect(cleanName("../../etc/passwd")).toBe(".._.._etc_passwd");
    expect(cleanName("shot\u0000.png")).toBe("shot.png");
    expect(cleanName("   ")).toBeNull();
  });

  it("maps images to each provider's format", () => {
    const turns = [{ role: "user" as const, content: "What is this?", images: [{ mediaType: "image/png" as const, data: "AAAA" }] }];
    expect(toAnthropicMessages(turns)[0]).toEqual({
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        { type: "text", text: "What is this?" },
      ],
    });
    expect(toOpenAIMessages(turns)[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    });
    // Plain turns keep the plain string form every server understands.
    expect(toOpenAIMessages([{ role: "user", content: "Hi" }])[0]).toEqual({ role: "user", content: "Hi" });
  });

  it("replaces images with a note for models that cannot see them", () => {
    const req = { system: "", question: "q", sources: [], maxOutputTokens: 1, signal: new AbortController().signal };
    const out = withoutImages({ ...req, messages: [{ role: "user", content: "Look", images: [{ mediaType: "image/png", data: "A" }, { mediaType: "image/png", data: "B" }] }] });
    expect(out.messages[0]).toEqual({ role: "user", content: expect.stringContaining("attached 2 images, but you cannot see images") });
    expect(JSON.stringify(out)).not.toContain('"images"');
  });
});

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://shop.example";

/** Reports how many images it received and the user turn text. */
class EyeModel implements ChatModel {
  readonly provider = "test";
  readonly model = "eye";
  requests: ChatRequest[] = [];
  constructor(
    readonly id: string,
    readonly vision: boolean,
  ) {}
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    if (!req.tools && req.system.includes("follow-up")) return;
    this.requests.push(req);
    const last = req.messages.at(-1)!;
    const n = last.role === "user" ? (last.images?.length ?? 0) : 0;
    const bytes = last.role === "user" ? (last.images ?? []).map((i) => `${i.mediaType}:${Buffer.from(i.data, "base64").length}`).join(",") : "";
    yield { type: "text", text: `saw ${n} [${bytes}]` };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("attachments (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let assistantId: string;
  let widgetId: string;
  const eye = new EyeModel("eye", true);
  const blind = new EyeModel("blind", false);

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; raw?: Uint8Array; type?: string } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.raw ? { "content-type": opts.type ?? "application/octet-stream" } : {}),
      },
      body: opts.raw ? opts.raw : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status?: number) => json(req(method, `/v1/admin${path}`, { token: adminKey, body }), status);
  const session = async (anonymousId: string) => (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId } }), 201)).token as string;
  const conversation = async (token: string) => (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  const upload = (token: string, conv: string, data: Uint8Array, name = "shot.png") =>
    req("POST", `/v1/conversations/${conv}/attachments?name=${encodeURIComponent(name)}`, { token, raw: data, type: "image/png" });
  const ask = async (token: string, conv: string, body: Record<string, unknown>) => {
    const r = await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body }), 202);
    for (let i = 0; i < 100; i++) {
      const run = await json(req("GET", `/v1/runs/${r.run.id}`, { token }));
      if (run.status !== "queued" && run.status !== "running") break;
      await new Promise((ok) => setTimeout(ok, 30));
    }
    const msgs = await json(req("GET", `/v1/conversations/${conv}/messages`, { token }));
    return { created: r, answer: msgs.items.at(-1).content as string, messages: msgs.items };
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: process.env.TEST_LOG ?? "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    models.register(eye, ["standard"]);
    models.register(blind, ["text-only"]);
    s = createServices(cfg, { sql, log: createLogger((process.env.TEST_LOG ?? "silent") as "silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Attachments");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ci", k.hash, k.prefix);
    adminKey = k.key;
    assistantId = (await admin("POST", "/assistants", { name: "Help", followUps: false, queryRewrite: false }, 201)).id;
    const w = await admin("POST", "/widgets", { assistantId, name: "Shop", allowedOrigins: [ORIGIN] }, 201);
    expect(w.widget.features.attachments).toBe(false);
    widgetId = w.widget.id;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("is off unless the widget enables it", async () => {
    expect((await json(req("GET", `/v1/widgets/${widgetId}/config`))).features.attachments).toBe(false);
    const token = await session("att-visitor-aaaaaaaaaaaaaaaa");
    const conv = await conversation(token);
    await json(upload(token, conv, PNG), 400);
    await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "Hi", attachmentIds: ["att_x"] } }), 400);
  });

  it("sends uploaded images to a vision model with the question", async () => {
    await admin("PATCH", `/widgets/${widgetId}`, { features: { attachments: true } }, 200);
    const token = await session("att-visitor-bbbbbbbbbbbbbbbb");
    const conv = await conversation(token);
    let cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`));
    // The widget cache may hold the old row for a moment.
    for (let i = 0; i < 40 && !cfg.features.attachments; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`));
    }
    expect(cfg.features.attachments).toBe(true);

    // Only real images; the declared type is ignored.
    await json(upload(token, conv, SVG), 400);
    await json(upload(token, conv, new Uint8Array()), 400);
    const a = await json(upload(token, conv, PNG, "../error shot.png"), 201);
    expect(a).toMatchObject({ mediaType: "image/png", name: ".._error shot.png", size: PNG.length });
    const b = await json(upload(token, conv, JPEG, "photo.jpg"), 201);
    expect(b.mediaType).toBe("image/jpeg");

    // Another visitor can neither read nor send them.
    const other = await session("att-visitor-cccccccccccccccc");
    const otherConv = await conversation(other);
    await json(req("GET", `/v1/conversations/${conv}/attachments/${a.id}`, { token: other }), 404);
    await json(req("POST", `/v1/conversations/${otherConv}/runs`, { token: other, body: { content: "Hi", attachmentIds: [a.id] } }), 400);

    const { created, answer, messages } = await ask(token, conv, { content: "What is wrong here?", attachmentIds: [b.id, a.id] });
    expect(answer).toBe(`saw 2 [image/jpeg:${JPEG.length},image/png:${PNG.length}]`);
    expect(created.userMessage.attachments.map((x: { id: string }) => x.id)).toEqual([b.id, a.id]);
    expect(messages[0].attachments).toHaveLength(2);
    const turn = eye.requests.at(-1)!.messages.at(-1)!;
    expect(turn.role === "user" && turn.content).toContain("attached 2 images");

    // The owner can download them, served as an image only.
    const img = await req("GET", `/v1/conversations/${conv}/attachments/${a.id}`, { token });
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
    const adm = await req("GET", `/v1/admin/conversations/${conv}/attachments/${a.id}`, { token: adminKey });
    expect(adm.status).toBe(200);

    // A sent image cannot be sent again or removed; the next turn only mentions it.
    await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "again", attachmentIds: [a.id] } }), 400);
    await json(req("DELETE", `/v1/conversations/${conv}/attachments/${a.id}`, { token }), 404);
    const next = await ask(token, conv, { content: "And now?" });
    expect(next.answer).toBe("saw 0 []");
    const history = eye.requests.at(-1)!.messages.find((m) => m.role === "user");
    expect(history?.role === "user" && history.content).toContain("attached 2 image(s)");
  });

  it("limits pending uploads and removes unsent ones", async () => {
    const token = await session("att-visitor-dddddddddddddddd");
    const conv = await conversation(token);
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await json(upload(token, conv, PNG), 201)).id);
    await json(upload(token, conv, PNG), 400);
    await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "five", attachmentIds: ids.slice(0, 5) } }), 400);
    await json(req("DELETE", `/v1/conversations/${conv}/attachments/${ids[0]}`, { token }), 204);
    await json(upload(token, conv, PNG), 201);

    // Unsent uploads older than a day are purged; deleting the conversation removes the rest.
    await sql`UPDATE attachments SET created_at = now() - interval '25 hours' WHERE id = ${ids[1]!}`;
    await purgeExpired(sql, 0);
    expect((await sql`SELECT 1 FROM attachments WHERE id = ${ids[1]!}`).length).toBe(0);
    await json(req("DELETE", `/v1/conversations/${conv}`, { token }), 204);
    expect((await sql`SELECT count(*)::int AS n FROM attachments WHERE conversation_id = ${conv}`)[0]!.n).toBe(0);
  });

  it("tells a model without vision that an image was attached", async () => {
    // An image uploaded while the model could see it is refused once the model cannot.
    const early = await session("att-visitor-eeeeeeeeeeeeeee2");
    const earlyConv = await conversation(early);
    const shot = await json(upload(early, earlyConv, PNG), 201);
    await admin("PATCH", `/assistants/${assistantId}`, { modelAlias: "text-only" }, 200);
    await json(req("POST", `/v1/conversations/${earlyConv}/runs`, { token: early, body: { content: "What is this?", attachmentIds: [shot.id] } }), 400);
    expect((await json(req("GET", `/v1/conversations/${earlyConv}/messages`, { token: early }))).items).toHaveLength(0);
    const cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`));
    expect(cfg.features.attachments).toBe(false);
    const token = await session("att-visitor-eeeeeeeeeeeeeeee");
    const conv = await conversation(token);
    await json(upload(token, conv, PNG), 400);
    await admin("PATCH", `/assistants/${assistantId}`, { modelAlias: "standard" }, 200);
  });

  it("reads files as text, for any language model, in this question and later ones", async () => {
    await admin("PATCH", `/assistants/${assistantId}`, { modelAlias: "text-only" }, 200);
    let cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`));
    for (let i = 0; i < 40 && cfg.features.attachments; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`));
    }
    expect(cfg.features).toMatchObject({ attachments: false, files: true });
    const token = await session("att-visitor-ffffffffffffffff");
    const conv = await conversation(token);
    const file = (data: Uint8Array, name: string, type = "application/octet-stream") =>
      req("POST", `/v1/conversations/${conv}/attachments?name=${encodeURIComponent(name)}`, { token, raw: data, type });

    const pdf = await json(file(fixture("returns.pdf"), "returns.pdf", "application/pdf"), 201);
    expect(pdf).toMatchObject({ mediaType: "application/pdf", name: "returns.pdf" });
    const docx = await json(file(fixture("shipping.docx"), "shipping.docx"), 201);
    expect(docx.mediaType).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    const csv = await json(file(Uint8Array.from(Buffer.from("order,total\nA-17,42.00\n")), "orders.csv", "text/csv"), 201);
    expect(csv.mediaType).toBe("text/csv");
    // Not readable as text, a web page, a fake document, or an image this model cannot see.
    await json(file(Uint8Array.from([0, 1, 2, 3, 255, 254, 0, 9]), "tool.exe"), 400);
    await json(file(Uint8Array.from(Buffer.from("<!doctype html><p>hi")), "page.html", "text/html"), 400);
    await json(file(Uint8Array.from(Buffer.from("not a zip")), "fake.docx"), 400);
    await json(file(PNG, "shot.png", "image/png"), 400);

    const first = await ask(token, conv, { content: "Summarize my files", attachmentIds: [pdf.id, docx.id, csv.id] });
    expect(first.messages[0].attachments.map((x: { name: string }) => x.name)).toEqual(["returns.pdf", "shipping.docx", "orders.csv"]);
    let turn = blind.requests.at(-1)!.messages.at(-1)!;
    const text = turn.role === "user" ? turn.content : "";
    expect(text).toContain("<user_files>");
    expect(text).toContain('<file name="returns.pdf" sent="with this question">');
    expect(text).toContain("Returns are accepted within 45 days");
    expect(text).toContain("## Express");
    expect(text).toContain("A-17,42.00");
    expect(turn.role === "user" && turn.images).toBeFalsy();

    // A later question still has the files, marked as sent earlier, and the history names them.
    await ask(token, conv, { content: "And the refund time?" });
    turn = blind.requests.at(-1)!.messages.at(-1)!;
    expect(turn.role === "user" && turn.content).toContain('<file name="returns.pdf" sent="earlier in this conversation">');
    const past = blind.requests.at(-1)!.messages.find((m) => m.role === "user");
    expect(past?.role === "user" && past.content).toContain('attached "returns.pdf", "shipping.docx", "orders.csv"');

    // Files download as files, never shown inline.
    const dl = await req("GET", `/v1/conversations/${conv}/attachments/${pdf.id}`, { token });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment; filename="returns.pdf"/);
    expect(dl.headers.get("content-security-policy")).toContain("sandbox");
    await admin("PATCH", `/assistants/${assistantId}`, { modelAlias: "standard" }, 200);
  });
});

/** A one-entry ZIP archive (deflated), enough for the unpacked-size checks. */
function zipOf(name: string, content: Buffer): Buffer {
  const data = deflateRawSync(content, { level: 9 });
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(n.length, 28);
  central.writeUInt32LE(0, 42);
  const dirAt = local.length + n.length + data.length;
  const endRec = Buffer.alloc(22);
  endRec.writeUInt32LE(0x06054b50, 0);
  endRec.writeUInt16LE(1, 8);
  endRec.writeUInt16LE(1, 10);
  endRec.writeUInt32LE(central.length + n.length, 12);
  endRec.writeUInt32LE(dirAt, 16);
  return Buffer.concat([local, n, data, central, n, endRec]);
}
