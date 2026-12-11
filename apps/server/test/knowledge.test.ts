/**
 * Knowledge ingestion: file uploads (PDF, DOCX, Markdown), llms.txt and PDF
 * crawling, source edits that re-tag passages, and scheduled re-syncs.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { crawlScope, inScope, normalizeUrl, parseRobots, robotsAllows } from "../src/knowledge/crawl.js";
import { detectKind, DocumentReadError, extractDocument, parseLlmsTxt } from "../src/knowledge/extract.js";
import { embedSourceDescriptions, embedStale, embedStaleChunks, failSourceSync, ingestSource, scheduleDueSyncs, upsertDocument } from "../src/knowledge/ingest.js";
import { enqueueJob, JobWorker, STOPPED_ERROR } from "../src/knowledge/jobs.js";
import { lockSourceAnswers } from "../src/knowledge/answers.js";
import { retrieve, SECTION_COPIES } from "../src/knowledge/retrieve.js";
import { ExtractiveChat } from "../src/models/extractive.js";
import { buildUserTurn, toCitation } from "../src/runs/prompt.js";
import { extractPage, kickerAfterHeading } from "../src/knowledge/html.js";
import { chunkText } from "../src/knowledge/chunk.js";
import { flatHeadings } from "../src/knowledge/answerText.js";
import { parseRerank } from "../src/models/rerank.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

describe("flatHeadings", () => {
  it("turns headings into bold lines outside code blocks only", () => {
    expect(flatHeadings("# Title\n   ## Sub\n    # indented code")).toBe("**Title**\n**Sub**\n    # indented code");
    // A line that starts like a fence but has text after it does not close the block.
    expect(flatHeadings("```text\n```not a closing fence\n# code text\n```\n# Heading")).toBe("```text\n```not a closing fence\n# code text\n```\n**Heading**");
    // A shorter or different marker does not close it either; a backtick in the info string means no fence opened.
    expect(flatHeadings("````\n```\n# code\n~~~\n````  \n# After")).toBe("````\n```\n# code\n~~~\n````  \n**After**");
    expect(flatHeadings("``` a`b\n# Heading")).toBe("``` a`b\n**Heading**");
  });
});

describe("document extraction", () => {
  it("detects kinds from type, name and bytes", () => {
    expect(detectKind("", "x.bin", fixture("returns.pdf"))).toBe("pdf");
    expect(detectKind("application/octet-stream", "shipping.docx", fixture("shipping.docx"))).toBe("docx");
    expect(detectKind("", "fake.docx", Buffer.from("not a zip"))).toBeNull();
    expect(detectKind("text/plain", "a.txt", Buffer.from("<!doctype html><p>x"))).toBe("html");
    expect(detectKind("", "README.md", Buffer.from("# Hi"))).toBe("markdown");
    expect(detectKind("", "blob", Buffer.from([0, 1, 2, 3, 255, 254]))).toBeNull();
  });

  it("reads PDF pages, DOCX headings and Markdown front matter", async () => {
    const pdf = await extractDocument(fixture("returns.pdf"), { contentType: "application/pdf", name: "returns.pdf" });
    expect(pdf.title).toBe("Returns guide");
    expect(pdf.text).toMatch(/## Page 1\s+Returns are accepted within 45 days[\s\S]*## Page 2\s+Refunds reach your card/);
    const docx = await extractDocument(fixture("shipping.docx"), { contentType: "", name: "shipping.docx" });
    expect(docx).toMatchObject({ title: "Shipping policy" });
    expect(docx.text).toContain("## Express");
    const md = await extractDocument(Buffer.from("---\ntitle: \"FAQ page\"\n---\n# Ignored heading\nBody"), { contentType: "text/markdown", name: "faq.md" });
    expect(md).toEqual({ title: "FAQ page", text: "# Ignored heading\nBody", published: null, modified: null });
    const dated = await extractDocument(Buffer.from("---\ntitle: News\ndate: 2026-11-20\nlastmod: 2026-11-25T08:00:00Z\n---\nBody"), { contentType: "text/markdown", name: "n.md" });
    expect(dated).toMatchObject({ published: "2026-11-20", modified: "2026-11-25T08:00:00Z" });
    await expect(extractDocument(Buffer.from([0, 1, 2, 255]), { contentType: "image/png", name: "a.png" })).rejects.toThrow(/unsupported/);
    // Knowledge is never stored in part: a PDF over the page cap is refused, not cut.
    const limits = { maxPages: 1, timeoutMs: 20_000, maxUnpackedBytes: 1, partial: false };
    await expect(extractDocument(fixture("returns.pdf"), { contentType: "application/pdf", name: "returns.pdf", limits })).rejects.toThrow(/2 pages, more than the 1/);
    // A failed read of a supported file is a failure (a crawl keeps the copy stored before), not a skippable type.
    await expect(extractDocument(fixture("returns.pdf"), { contentType: "application/pdf", name: "returns.pdf", limits })).rejects.toBeInstanceOf(DocumentReadError);
    await expect(extractDocument(Buffer.from("%PDF-1.7 broken"), { contentType: "application/pdf", name: "broken.pdf" })).rejects.toBeInstanceOf(DocumentReadError);
    expect((await extractDocument(fixture("returns.pdf"), { contentType: "application/pdf", name: "returns.pdf", limits: { ...limits, partial: true } })).truncated).toBe(true);
  });

  it("reads text in the encoding it was written in", async () => {
    const read = async (bytes: Buffer, contentType: string, name: string) => (await extractDocument(bytes, { contentType, name })).text;
    // A spreadsheet's CSV export in Windows-1252, with no charset anywhere.
    expect(await read(Buffer.from([0x43, 0x69, 0x74, 0x74, 0xe0, 0x3b, 0x80, 0x0a, 0x4e, 0xe4, 0x63, 0x68, 0x73, 0x74, 0x65]), "", "export.csv")).toBe("Città;€\nNächste");
    // UTF-16 text with a byte order mark.
    expect(await read(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Prénom, 名前", "utf16le")]), "", "names.txt")).toBe("Prénom, 名前");
    // A page that declares GBK in a meta tag (common on older Chinese sites).
    const gbk = Buffer.concat([Buffer.from('<html><head><meta charset="gbk"><title>t</title></head><body><main><p>'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), Buffer.from("</p></main></body></html>")]);
    expect(await read(gbk, "text/html", "page.html")).toContain("你好");
    // Declared Latin-1 but really UTF-8 (a frequent server misconfiguration): the bytes win.
    expect(await read(Buffer.from("Perché sì"), "text/plain; charset=ISO-8859-1", "a.txt")).toBe("Perché sì");
    expect(await read(Buffer.from([0x63, 0x61, 0x66, 0xe9]), "text/plain; charset=iso-8859-1", "b.txt")).toBe("café");
  });

  it("reads rerank responses in their common shapes", () => {
    expect(parseRerank({ results: [{ index: 1, relevance_score: 0.2 }, { index: 0, relevance_score: 0.9 }] }, 2)).toEqual([0, 1]);
    expect(parseRerank({ data: [{ index: 2, relevance_score: 0.5 }, { index: 7, relevance_score: 1 }] }, 3)).toEqual([2]);
    expect(parseRerank([{ index: 0, score: 0.1 }, { index: 0, score: 0.3 }, { index: 1, score: 0.2 }], 2)).toEqual([1, 0]);
    expect(parseRerank({ nope: true }, 2)).toEqual([]);
  });

  it("reads robots.txt and keeps crawls in scope", () => {
    const r = parseRobots("User-agent: *\nDisallow: /admin\nDisallow: /*?q=\nAllow: /admin/help$\n\nUser-agent: other\nDisallow: /\nSitemap: https://x.example/s.xml\n");
    expect(r.sitemaps).toEqual(["https://x.example/s.xml"]);
    expect(robotsAllows(r, "/admin/users")).toBe(false);
    expect(robotsAllows(r, "/admin/help")).toBe(true);
    expect(robotsAllows(r, "/admin/help/x")).toBe(false);
    expect(robotsAllows(r, "/search?q=x")).toBe(false);
    expect(robotsAllows(r, "/docs")).toBe(true);
    // A group for our own agent replaces the * group.
    expect(robotsAllows(parseRobots("User-agent: *\nDisallow: /\nUser-agent: m-ai-a\nDisallow: /tmp"), "/docs")).toBe(true);
    expect(normalizeUrl("/a/b?utm_source=x&id=2#top", "https://x.example/c")).toBe("https://x.example/a/b?id=2");
    expect(normalizeUrl("mailto:a@b.c")).toBeNull();
    const scope = crawlScope("https://x.example/help/start");
    expect(scope).toEqual({ origin: "https://x.example", prefix: "/help/" });
    expect(inScope("https://x.example/help/faq", scope)).toBe(true);
    expect(inScope("https://x.example/blog", scope)).toBe(false);
    expect(inScope("https://y.example/help/faq", scope)).toBe(false);
    expect(inScope("https://x.example/help/logo.png", scope)).toBe(false);
  });

  it("keeps a listing card's label with the card, not the card before it", () => {
    const card = (label: string, title: string, body: string) =>
      `<div class="card"><div><span>${label}</span> <span>20/11/2026</span></div><h3><a href="/x">${title}</a></h3><p>${body}</p><a href="/x">Read more</a></div>`;
    const html = `<html><body><main><h1>Updates</h1>${card("Release notes", "Dark mode is here", "Turn it on in your profile settings.")}${card("Support", "New support hours", "Live chat opens at nine.")}</main></body></html>`;
    const chunks = chunkText(extractPage(html, "https://x.example/").text, "Updates");
    expect(chunks.map((c) => [c.heading, c.content.split("\n")[0]])).toEqual([
      ["Updates › Dark mode is here", "Release notes 20/11/2026"],
      ["Updates › New support hours", "Support 20/11/2026"],
    ]);
    expect(chunks[0]!.content).not.toContain("Support");
    // A sentence before a heading is text of its own and stays where it is.
    expect(kickerAfterHeading("Read this first. It matters.\n## Title\nBody")).toBe("Read this first. It matters.\n## Title\nBody");
  });

  it("parses llms.txt links", () => {
    const md = "# Docs\n\n> Summary\n\n## Guides\n\n- [Install](/docs/install.md): how to\n- [API](https://x.example/api.md \"API\")\n- [Mail](mailto:a@b.c)\n- [Install again](/docs/install.md#top)\n";
    expect(parseLlmsTxt(md, "https://x.example/llms.txt")).toEqual(["https://x.example/docs/install.md", "https://x.example/api.md"]);
  });
});

describe.skipIf(!DB)("knowledge sources (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let site: Server;
  let base: string;
  let adminKey: string;
  let tenantId: string;
  const reranked: { model: string; query: string; documents: string[]; top_n: number }[] = [];

  let fullDeep = 0;
  let notModified = 0;
  /** What /help/after-hidden answers instead of its page (a status code), when set. */
  let afterHiddenStatus: number | null = null;
  /** /moved/old.pdf and /moved/alias fail (500) when set. */
  let movedFail = false;
  /** Runs before /help/faq answers (to act while a sync is under way). */
  let beforeFaq: (() => Promise<unknown>) | null = null;
  const admin = async (method: string, path: string, body?: unknown, status?: number) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };

  beforeAll(async () => {
    site = createServer((rq, rs) => {
      const send = (type: string, body: string | Buffer) => rs.writeHead(200, { "content-type": type }).end(body);
      if (rq.url === "/llms.txt") return send("text/plain", "# Site\n\n- [Setup](/setup.md)\n- [Returns](/returns.pdf)\n- [Gone](/missing.md)\n");
      if (rq.url === "/rerank") {
        // Puts the documents that mention "store credit" first.
        let raw = "";
        rq.on("data", (c) => (raw += c));
        rq.on("end", () => {
          reranked.push(JSON.parse(raw));
          const { documents } = JSON.parse(raw) as { documents: string[] };
          send("application/json", JSON.stringify({ results: documents.map((d, index) => ({ index, relevance_score: d.includes("store credit") ? 1 : 0 })) }));
        });
        return;
      }
      const page = (title: string, body: string, head = "") =>
        send("text/html", `<!doctype html><html><head><title>${title} | Example Help</title>${head}</head><body><nav><a href="/help/">Help</a> <a href="/blog/">Blog</a></nav><main><h1>${title}</h1>${body}</main></body></html>`);
      if (rq.url === "/robots.txt") return send("text/plain", "User-agent: *\nDisallow: /help/private\n");
      if (rq.url === "/help/") return page("Help center", `<p>Start here for questions about orders.</p><a href="faq?utm_source=nav">FAQ</a> <a href="/help/hidden">Hidden</a> <a href="/help/private">Private</a> <a href="/help/nofollow-target" rel="nofollow">x</a> <a href="/help/logo.png">logo</a>`);
      if (rq.url === "/help/faq") {
        const respond = () => page("FAQ", `<p>Orders ship within two working days from our warehouse.</p><a href="/help/deep#a">Deep</a> <a href="/help/gone">Gone</a> <a href="/help/members">Members</a>`);
        const hook = beforeFaq;
        beforeFaq = null;
        return void (hook ? hook().then(respond) : respond());
      }
      if (rq.url === "/help/gone") return void rs.writeHead(404).end("not found");
      if (rq.url === "/help/members") return void rs.writeHead(403).end("sign in");
      if (rq.url === "/help/deep") {
        // Answers conditional requests, like most web servers and CDNs.
        if (rq.headers["if-none-match"] === '"deep-v1"') return void (notModified++, rs.writeHead(304).end());
        fullDeep++;
        rs.setHeader("etag", '"deep-v1"');
        return page("Deep page", "<p>Tracking numbers arrive by email once the parcel leaves.</p>");
      }
      if (rq.url === "/help/hidden") return page("Hidden", "<p>This page asks search engines not to index it at all.</p><a href=\"/help/after-hidden\">next</a>", '<meta name="robots" content="noindex">');
      if (rq.url === "/help/after-hidden" && afterHiddenStatus) return void rs.writeHead(afterHiddenStatus).end("unavailable");
      if (rq.url === "/help/after-hidden") return page("After hidden", "<p>Reached through a noindex page, which still passes on its links.</p>");
      if (rq.url?.startsWith("/help/") || rq.url?.startsWith("/blog/")) return page("Should not be crawled", "<p>This page is out of scope or disallowed for crawlers.</p>");
      if (rq.url === "/moved/llms.txt")
        return send("text/plain", `# Moved\n\n- [Old](/moved/old.pdf)\n- [Alias](/moved/alias)\n${Array.from({ length: 8 }, (_, i) => `- [P${i}](/moved/p${i}.md)`).join("\n")}\n`);
      if ((rq.url === "/moved/old.pdf" || rq.url === "/moved/alias") && movedFail) return void rs.writeHead(500).end("down");
      if (rq.url === "/moved/old.pdf") return void rs.writeHead(301, { location: "/moved/new.pdf" }).end();
      if (rq.url === "/moved/new.pdf") return send("application/pdf", fixture("returns.pdf"));
      if (rq.url === "/moved/alias")
        return send("text/html", `<!doctype html><html><head><title>Canonical page</title><link rel="canonical" href="${base}/moved/canonical"></head><body><main><h1>Canonical page</h1><p>Stored under its canonical address, not the one it was read from.</p></main></body></html>`);
      const moved = /^\/moved\/p(\d)\.md$/.exec(rq.url ?? "");
      if (moved) return send("text/markdown", `# Page ${moved[1]}\n\nOne of several plain pages, there so the crawl prunes.`);
      if (rq.url === "/setup.md") return send("text/markdown", "# Setup guide\n\nInstall the agent with one command and restart.");
      if (rq.url === "/returns.pdf") return send("application/pdf", fixture("returns.pdf"));
      rs.writeHead(404).end();
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      INGEST_ALLOW_PRIVATE_NETWORKS: "true",
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Knowledge");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    site?.close();
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("uploads files to a manual source", async () => {
    const src = await admin("POST", "/sources", { name: "Policies", type: "manual" }, 201);
    expect(src).toMatchObject({ maxPages: 200, syncIntervalHours: null });
    const form = new FormData();
    form.append("file", new File([fixture("returns.pdf")], "returns.pdf", { type: "application/pdf" }));
    form.append("file", new File([fixture("shipping.docx")], "shipping.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
    form.append("file", new File(["# Contact\n\nWrite to help@shop.example."], "contact.md", { type: "text/markdown" }));
    form.append("file", new File([new Uint8Array([0, 1, 2, 255])], "logo.png", { type: "image/png" }));
    const upload = () => app.request(`/v1/admin/sources/${src.id}/files`, { method: "POST", headers: { authorization: `Bearer ${adminKey}` }, body: form });
    const res = await upload();
    expect(res.status).toBe(200);
    const { results } = await res.json();
    expect(results.map((r: { title: string | null }) => r.title)).toEqual(["Returns guide", "Shipping policy", "Contact", null]);
    expect(results[3].error).toMatch(/unsupported/);
    expect(results.slice(0, 3).every((r: { changed: boolean }) => r.changed)).toBe(true);
    // Same files again: no changes.
    const again = await (await upload()).json();
    expect(again.results.slice(0, 3).map((r: { changed: boolean }) => r.changed)).toEqual([false, false, false]);
    const docs = await admin("GET", `/sources/${src.id}/documents`, undefined, 200);
    expect(docs).toHaveLength(3);

    const crawled = await admin("POST", "/sources", { name: "Site", type: "url", url: `${base}/setup.md` }, 201);
    const refused = await app.request(`/v1/admin/sources/${crawled.id}/files`, { method: "POST", headers: { authorization: `Bearer ${adminKey}` }, body: form });
    expect(refused.status).toBe(400);
    const empty = await app.request(`/v1/admin/sources/${src.id}/files`, { method: "POST", headers: { authorization: `Bearer ${adminKey}` }, body: new FormData() });
    expect(empty.status).toBe(400);

    // An HTML page larger than a sync reads whole would be stored in part: it is refused, to be split.
    const large = new FormData();
    large.append("file", new File([`<html><body><main><h1>Albo</h1>${"<p>atto".repeat(100_001)}</main></body></html>`], "albo.html", { type: "text/html" }));
    const tooLarge = await (await app.request(`/v1/admin/sources/${src.id}/files`, { method: "POST", headers: { authorization: `Bearer ${adminKey}` }, body: large })).json();
    expect(tooLarge.results).toMatchObject([{ name: "albo.html", documentId: null, code: "file_too_large", error: "the file is too large to read whole (more than 8,388,608 characters of HTML (scripts, styles, comments and noscript aside), 100,000 elements or 200,000 texts): split it into smaller files" }]);
    expect(tooLarge.results[0].limit).toBeUndefined();
    expect(tooLarge.results[0].pageLimits).toEqual({ chars: 8 * 1024 * 1024, elements: 100_000, texts: 200_000 });
    expect(await admin("GET", `/sources/${src.id}/documents`, undefined, 200)).toHaveLength(3);
  });

  it("ends a sync as failed when its job is found stale after its last attempt, so the source can be synced again; one that ended stays as it is", async () => {
    const src = await admin("POST", "/sources", { name: "Stopped", type: "url", url: `${base}/setup.md` }, 201);
    // Its worker stopped during its last attempt (3 at most), with the sync running; its lease has expired.
    await sql`UPDATE knowledge_sources SET status = 'running' WHERE id = ${src.id}`;
    await sql`INSERT INTO source_sync_leases (source_id, holder, expires_at) VALUES (${src.id}, 'stopped-worker', now() - interval '10 minutes')`;
    await sql`UPDATE jobs SET status = 'running', attempts = 3, locked_at = now() - interval '16 minutes' WHERE type = 'ingest_source' AND payload->>'sourceId' = ${src.id}`;
    // Left running, it would never be synced again.
    expect((await admin("POST", `/sources/${src.id}/sync`, undefined, 202)).status).toBe("running");
    const worker = new JobWorker(sql, s.log, { deliver_webhook: async () => {} }, 1000, undefined, {
      gaveUp: { ingest_source: (job, error) => failSourceSync(sql, job.tenant_id, String(job.payload.sourceId), error) },
    });
    expect(await worker.tick(["deliver_webhook"])).toBe(false);
    expect(await admin("GET", `/sources/${src.id}`, undefined, 200)).toMatchObject({ status: "failed", lastError: STOPPED_ERROR });
    expect((await admin("POST", `/sources/${src.id}/sync`, undefined, 202)).status).toBe("queued");
    // One that has ended (its sync ended after all) keeps its status.
    await sql`UPDATE knowledge_sources SET status = 'succeeded', last_error = NULL WHERE id = ${src.id}`;
    await failSourceSync(sql, tenantId, src.id, STOPPED_ERROR);
    expect(await admin("GET", `/sources/${src.id}`, undefined, 200)).toMatchObject({ status: "succeeded", lastError: null });
  });

  it("leaves a source alone when a job of it fails as stale while another sync of it runs or waits", async () => {
    const syncing = await admin("POST", "/sources", { name: "Syncing", type: "url", url: `${base}/setup.md` }, 201);
    const waiting = await admin("POST", "/sources", { name: "Waiting", type: "url", url: `${base}/setup.md` }, 201);
    const stale = sql`status = 'running', attempts = 3, locked_at = now() - interval '16 minutes'`;
    // A sync of the first runs under a live lease, while a job of it is found stale at its last attempt.
    await sql`UPDATE knowledge_sources SET status = 'running' WHERE id = ${syncing.id}`;
    await sql`INSERT INTO source_sync_leases (source_id, holder, expires_at) VALUES (${syncing.id}, 'other-worker', now() + interval '5 minutes')`;
    await sql`UPDATE jobs SET ${stale} WHERE type = 'ingest_source' AND payload->>'sourceId' = ${syncing.id}`;
    // A sync of the second waits (its job queued), while an earlier job of it is found stale at its last attempt.
    const earlier = await enqueueJob(sql, tenantId, "ingest_source", { sourceId: waiting.id });
    await sql`UPDATE jobs SET ${stale} WHERE id = ${earlier}`;
    const worker = new JobWorker(sql, s.log, { deliver_webhook: async () => {} }, 1000, undefined, {
      gaveUp: { ingest_source: (job, error) => failSourceSync(sql, job.tenant_id, String(job.payload.sourceId), error) },
    });
    expect(await worker.tick(["deliver_webhook"])).toBe(false);
    expect((await sql`SELECT count(*)::int AS n FROM jobs WHERE status = 'failed' AND payload->>'sourceId' IN ${sql([syncing.id, waiting.id])}`)[0]!.n).toBe(2);
    expect(await admin("GET", `/sources/${syncing.id}`, undefined, 200)).toMatchObject({ status: "running", lastError: null });
    expect(await admin("GET", `/sources/${waiting.id}`, undefined, 200)).toMatchObject({ status: "queued", lastError: null });
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${syncing.id}`;
  });

  it("finds and deletes pushed documents by externalId, only in manual sources", async () => {
    const src = await admin("POST", "/sources", { name: "CMS", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { externalId: "cms-1", title: "Opening hours", content: "We are open from 9 to 17." }, 200);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Parking", content: "Parking is free for visitors." }, 200);
    const all = await admin("GET", `/sources/${src.id}/documents`, undefined, 200);
    expect(all.map((d: { externalId: string }) => d.externalId).sort()).toEqual(["Parking", "cms-1"]);
    const one = await admin("GET", `/sources/${src.id}/documents?externalId=cms-1`, undefined, 200);
    expect(one).toEqual([expect.objectContaining({ externalId: "cms-1", title: "Opening hours" })]);
    await admin("DELETE", `/sources/${src.id}/documents?externalId=cms-1`, undefined, 204);
    await admin("DELETE", `/sources/${src.id}/documents?externalId=cms-1`, undefined, 404);
    await admin("DELETE", `/sources/${src.id}/documents`, undefined, 400);
    expect(await admin("GET", `/sources/${src.id}/documents?externalId=cms-1`, undefined, 200)).toEqual([]);

    const crawled = await admin("POST", "/sources", { name: "Crawled", type: "url", url: `${base}/setup.md` }, 201);
    await admin("PUT", `/sources/${crawled.id}/documents`, { title: "x", content: "y" }, 400);
  });

  it("keeps verified answers editable, marks them in search and lets the model follow them", async () => {
    const src = await admin("POST", "/sources", { name: "Checked answers", type: "answers" }, 201);
    expect(src).toMatchObject({ url: null, syncIntervalHours: null });
    const pages = await admin("POST", "/sources", { name: "Billing pages", type: "manual" }, 201);
    const page = "Invoices are emailed on the first day of each month and can be downloaded from the account page.";
    await admin("PUT", `/sources/${pages.id}/documents`, { title: "Billing", content: `# Billing\n\n${page}` }, 200);
    const saved = await admin("PUT", `/sources/${src.id}/answers`, {
      question: "When are invoices sent?\n# What day do invoices arrive?\nwhen are invoices sent?",
      answer: "## Timing\n\nInvoices are emailed on the third working day of each month.",
    }, 200);
    // Blank, repeated and heading-marked question lines are cleaned up; the first line is the question.
    expect(saved).toMatchObject({ question: "When are invoices sent?\nWhat day do invoices arrive?", updatedBy: "test" });
    const again = await admin("PUT", `/sources/${src.id}/answers`, { id: saved.id, question: saved.question, answer: saved.answer }, 200);
    expect(again.updatedAt).toBe(saved.updatedAt);
    expect(await admin("GET", `/sources/${src.id}`, undefined, 200)).toMatchObject({ status: "succeeded", documentCount: 1 });

    const found = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id, pages.id], access: ["public"], query: "what day do invoices arrive" });
    const verified = found.find((x) => x.verified);
    expect(verified).toMatchObject({ title: "When are invoices sent?", url: null });
    expect(verified!.content).toContain("**Timing**");
    expect(found.find((x) => x.title === "Billing")?.verified).toBeUndefined();
    expect(buildUserTurn({ question: "x", sources: [verified!], context: undefined })).toContain('verified="true"');
    expect(toCitation(verified!)).toMatchObject({ verified: true, snippet: "**Timing** Invoices are emailed on the third working day of each month." });
    // The offline model quotes a verified answer ranked first on its own, without the question lines.
    let text = "";
    const req = { system: "", messages: [], question: "x", sources: [{ ...verified!, index: 1 }], maxOutputTokens: 100, signal: AbortSignal.timeout(1000) };
    for await (const c of new ExtractiveChat().stream(req)) if (c.type === "text") text += c.text;
    expect(text).toBe("**Timing**\n\nInvoices are emailed on the third working day of each month. [1]");

    // A long answer is indexed in several chunks, but the model gets it once and whole.
    const steps = Array.from({ length: 12 }, (_, i) => `Step ${i + 1}: open the export page, choose the period and the columns you need, then confirm the download of the archive.`).join("\n\n");
    const long = await admin("PUT", `/sources/${src.id}/answers`, { question: "How do I export my invoices?", answer: steps }, 200);
    const [chunks] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM chunks WHERE document_id = ${long.documentId}`;
    expect(chunks!.n).toBeGreaterThan(1);
    const exported = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query: "export invoices step period columns archive" });
    expect(exported.filter((x) => x.documentId === long.documentId)).toHaveLength(1);
    expect(exported.find((x) => x.documentId === long.documentId)!.content).toBe(`How do I export my invoices?\n\n${steps}`);
    // A page that copies part of the answer gives way to it, whichever chunk of the answer search picked.
    const tail = steps.split("\n\n").slice(-3).join("\n\n");
    await upsertDocument(s.ingest, { id: pages.id, tenant_id: tenantId, access: ["public"] }, { externalId: "export-copy", title: "Exports", url: null, content: tail });
    const withCopy = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id, pages.id], access: ["public"], query: "export invoices step period columns archive", limit: 4 });
    expect(withCopy.some((x) => x.title === "Exports")).toBe(false);
    expect(withCopy.filter((x) => x.documentId === long.documentId)).toHaveLength(1);
    await sql`DELETE FROM documents WHERE source_id = ${pages.id} AND external_id = 'export-copy'`;

    // Concurrent edits of one answer leave the row and the indexed text in agreement.
    await Promise.all(["First edit of the answer.", "Second edit of the answer."].map((answer) => admin("PUT", `/sources/${src.id}/answers`, { id: long.id, question: long.question, answer }, 200)));
    const [row] = await sql<{ answer: string }[]>`SELECT answer FROM verified_answers WHERE id = ${long.id}`;
    const [indexed] = await sql<{ content: string }[]>`SELECT string_agg(content, ' ' ORDER BY ord) AS content FROM chunks WHERE document_id = ${long.documentId}`;
    expect(indexed!.content).toContain(row!.answer);
    await admin("DELETE", `/sources/${src.id}/answers/${long.id}`, undefined, 204);

    // Headings become bold lines, but a "# comment" inside a code block stays code.
    const code = await admin("PUT", `/sources/${src.id}/answers`, { question: "How do I call the API from Python?", answer: "## Example\n\n```python\n# send the key\nrequests.get(url)\n```" }, 200);
    const [codeHit] = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query: "call the API from Python" });
    expect(codeHit!.content).toBe("How do I call the API from Python?\n\n**Example**\n\n```python\n# send the key\nrequests.get(url)\n```");
    await admin("DELETE", `/sources/${src.id}/answers/${code.id}`, undefined, 204);

    // A document pushed into the source without an answer row (an older server) is not verified.
    await upsertDocument(s.ingest, { id: src.id, tenant_id: tenantId, access: ["public"] }, { externalId: "stray", title: "When are invoices sent? (stray)", url: null, content: "When are invoices sent? On no particular day." });
    const stray = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query: "when are invoices sent" });
    expect(stray.find((x) => x.title.endsWith("(stray)"))?.verified).toBeUndefined();
    await sql`DELETE FROM documents WHERE source_id = ${src.id} AND external_id = 'stray'`;

    // Adding the source to an assistant keeps its other sources.
    const assistant = await admin("POST", "/assistants", { name: "Billing help", sourceIds: [pages.id] }, 201);
    const attached = await admin("POST", `/assistants/${assistant.id}/sources`, { sourceId: src.id }, 200);
    expect(attached.sourceIds).toEqual([pages.id, src.id]);
    expect((await admin("POST", `/assistants/${assistant.id}/sources`, { sourceId: src.id }, 200)).sourceIds).toEqual([pages.id, src.id]);
    await admin("POST", `/assistants/${assistant.id}/sources`, { sourceId: "src_missing" }, 404);
    // An edit of other fields at the same time does not write back the source list it read before.
    const third = await admin("POST", "/sources", { name: "More answers", type: "answers", url: null }, 201);
    await Promise.all([
      admin("PATCH", `/assistants/${assistant.id}`, { instructions: "Be brief." }, 200),
      admin("POST", `/assistants/${assistant.id}/sources`, { sourceId: third.id }, 200),
      admin("PATCH", `/assistants/${assistant.id}`, { greeting: "Hello!" }, 200),
    ]);
    const after = await admin("GET", `/assistants/${assistant.id}`, undefined, 200);
    expect(after).toMatchObject({ sourceIds: [pages.id, src.id, third.id], instructions: "Be brief.", greeting: "Hello!" });
    await admin("DELETE", `/sources/${third.id}`, undefined, 204);

    // Spreadsheet import: a known first question replaces its answer, a new one is added.
    const imported = await admin("POST", `/sources/${src.id}/answers/import`, {
      items: [
        { question: "WHEN are invoices sent?", answer: "On the second working day." },
        { question: "Can I pay by bank transfer?", answer: "Yes, from the billing page." },
      ],
    }, 200);
    expect(imported).toEqual({ created: 1, updated: 1, unchanged: 0, skipped: 0, errors: [] });
    const list = await admin("GET", `/sources/${src.id}/answers`, undefined, 200);
    expect(list.map((a: { answer: string }) => a.answer).sort()).toEqual(["On the second working day.", "Yes, from the billing page."]);

    // Answers are written as answers, never as documents, and an answers source is not crawled.
    await admin("PUT", `/sources/${src.id}/documents`, { title: "x", content: "y" }, 400);
    await admin("POST", `/sources/${src.id}/sync`, undefined, 400);
    await admin("PUT", `/sources/${pages.id}/answers`, { question: "q", answer: "a" }, 400);
    await admin("PUT", `/sources/${src.id}/answers`, { id: "ans_missing", question: "q", answer: "a" }, 404);
    await admin("PUT", `/sources/${src.id}/answers`, { question: "#", answer: "a" }, 400);

    // Deleting an answer removes its document; deleting the document removes its answer.
    const [first, second] = list as { id: string; documentId: string }[];
    await admin("DELETE", `/sources/${src.id}/answers/${first!.id}`, undefined, 204);
    await admin("DELETE", `/sources/${src.id}/documents/${second!.documentId}`, undefined, 204);
    expect(await admin("GET", `/sources/${src.id}/answers`, undefined, 200)).toEqual([]);
    expect(await admin("GET", `/sources/${src.id}/documents`, undefined, 200)).toEqual([]);
  });

  it("deletes an answer's document from the documents list after a write of many to its answers", async () => {
    const src = await admin("POST", "/sources", { name: "Risposte in attesa", type: "answers" }, 201);
    const items = [{ question: "Opening hours?", answer: "From 9 to 12." }, { question: "Where to park?", answer: "Behind the town hall." }];
    await admin("POST", `/sources/${src.id}/answers/import`, { items }, 200);
    const [a, b] = (await admin("GET", `/sources/${src.id}/answers`, undefined, 200)) as { id: string; documentId: string }[];
    // A write of many (an import) holds the source's answers.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const holds = new Promise<void>((r) => (locked = r));
    const writing = sql.begin(async (tx) => {
      await lockSourceAnswers(tx, src.id);
      locked();
      await released;
    });
    await holds;
    const deletes = [
      admin("DELETE", `/sources/${src.id}/documents/${a!.documentId}`, undefined, 204),
      admin("DELETE", `/sources/${src.id}/documents?externalId=${encodeURIComponent(`answer:${b!.id}`)}`, undefined, 204),
    ];
    try {
      // Both deletes wait for it before they lock the document.
      for (let i = 0; ; i++) {
        const [w] = await sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        if (w!.n === 2) break;
        if (i > 300) throw new Error(`${w!.n} of the 2 deletes waited for the write of many`);
        await new Promise((ok) => setTimeout(ok, 10));
      }
    } finally {
      release();
      await Promise.allSettled([writing, ...deletes]);
    }
    await Promise.all(deletes);
    expect(await admin("GET", `/sources/${src.id}/answers`, undefined, 200)).toEqual([]);
    expect(await admin("GET", `/sources/${src.id}/documents`, undefined, 200)).toEqual([]);
  });

  it("reorders search results with a reranker, and falls back to the fused order", async () => {
    const src = await admin("POST", "/sources", { name: "Refunds", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Refund policy", content: "# Refunds\n\nRefund requests are paid back to the card within 30 days." }, 200);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Gift cards", content: "# Gift cards\n\nA refund for a gift card purchase is given as store credit." }, 200);
    const p = { tenantId, sourceIds: [src.id], access: ["public"], query: "refund" };
    const fused = await retrieve(sql, { embeddings: null }, s.log, p);
    expect(fused.map((x) => x.title).sort()).toEqual(["Gift cards", "Refund policy"]);

    const withRerank = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] }, rerank: { id: "r", baseUrl: base, model: "rr-1" } });
    const out = await retrieve(sql, withRerank, s.log, p);
    expect(out.map((x) => x.title)).toEqual(["Gift cards", "Refund policy"]);
    expect(out.map((x) => x.index)).toEqual([1, 2]);
    expect(reranked.at(-1)).toMatchObject({ model: "rr-1", query: "refund", top_n: 2 });
    expect(reranked.at(-1)!.documents[0]).toMatch(/^(Refund policy|Gift cards)\n/);

    const broken = { embeddings: null, reranker: { id: "x", model: "x", rerank: async () => Promise.reject(new Error("down")) } };
    expect((await retrieve(sql, broken, s.log, p)).map((x) => x.title)).toEqual(fused.map((x) => x.title));
  });

  it("keeps one copy of text repeated on a listing page, preferring the fuller passage", async () => {
    const src = await admin("POST", "/sources", { name: "Status updates", type: "manual" }, 201);
    const summary = "Card payments in the EU region are delayed by up to two hours from 10 to 21 November during bank maintenance.";
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Status updates", content: `# Status updates\n\n## Payments delayed\n\n${summary}\n\n## Autumn sale\n\nDiscounts of up to 30% on yearly plans until Sunday.` }, 200);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Payments delayed", content: `# Payments delayed\n\n${summary} Failed payments are retried automatically. Invoices are not affected.` }, 200);
    const out = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query: "payments delayed EU region" });
    const withSummary = out.filter((x) => x.content.includes("bank maintenance"));
    expect(withSummary).toHaveLength(1);
    expect(withSummary[0]!.title).toBe("Payments delayed");
    expect(withSummary[0]!.index).toBe(1);
    await admin("DELETE", `/sources/${src.id}`, undefined, 204);
  });

  it("keeps same-named sections of different pages that say the same", async () => {
    const src = await admin("POST", "/sources", { name: "Desks", type: "manual" }, 201);
    const hours = "Monday to Friday from 9 to 12, Thursday also from 15 to 17, closed on public holidays.";
    for (const desk of ["Billing desk", "Returns desk"]) {
      await admin("PUT", `/sources/${src.id}/documents`, { title: desk, content: `# ${desk}\n\n## Opening hours\n\n${hours}\n\n## Contacts\n\nWrite to the ${desk.toLowerCase()} from the contact form.` }, 200);
    }
    const out = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query: "opening hours returns desk" });
    // Each desk's hours, under its own name: one is not a copy of the other.
    const titles = out.filter((x) => x.content.includes("public holidays")).map((x) => x.title);
    expect(titles.sort()).toEqual(["Billing desk", "Returns desk"]);
    await admin("DELETE", `/sources/${src.id}`, undefined, 204);
  });

  it("drops a keyword match on one word of a three-word question, without vectors", async () => {
    const src = await admin("POST", "/sources", { name: "Parking", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Parking", content: "# Parking\n\nResidents park for free in the blue zones." }, 200);
    const titles = async (query: string) => (await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query })).map((x) => x.title);
    expect(await titles("parking permit renewal")).toEqual([]);
    expect(await titles("parking zones renewal")).toEqual(["Parking"]);
    await admin("DELETE", `/sources/${src.id}`, undefined, 204);
  });

  it("keeps one more copy of a section repeated on many pages, no more", async () => {
    const src = await admin("POST", "/sources", { name: "Services", type: "manual" }, 201);
    const contacts = "Tax office phone 0123 456 789, tax office email tax@example.org, tax office desk on the ground floor.";
    for (const service of ["Waste fee", "Property tax", "Advertising fee", "Parking permits", "School meals", "Street stalls"]) {
      await admin("PUT", `/sources/${src.id}/documents`, { title: service, content: `# ${service}\n\nHow to apply for ${service.toLowerCase()} online.\n\n## Contacts\n\n${contacts}` }, 200);
    }
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Tax office", content: "# Tax office\n\nThe tax office handles local taxes and fees for residents and businesses. Call 0123 456 789 on weekday mornings or write to the phone desk." }, 200);
    const p = { tenantId, sourceIds: [src.id], access: ["public"], query: "tax office phone", limit: 4 };
    const out = await retrieve(sql, { embeddings: null }, s.log, p);
    expect(out.filter((x) => x.content === contacts)).toHaveLength(1 + SECTION_COPIES);
    expect(out.map((x) => x.title)).toContain("Tax office");
    await admin("DELETE", `/sources/${src.id}`, undefined, 204);
  });

  it("drops a listing's copy of a page's section, wherever the page is named in its headings", async () => {
    const src = await admin("POST", "/sources", { name: "Offices", type: "manual" }, 201);
    const hours = "Monday to Friday from 9 to 12, Thursday also from 15 to 17, closed on public holidays.";
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Offices", content: `# Offices\n\n## Registry office\n\n### Opening hours\n\n${hours}\n\n## Tax office\n\n### Opening hours\n\nMonday and Wednesday from 9 to 13.` }, 200);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Registry office", content: `# Registry office\n\n## Opening hours\n\n${hours}` }, 200);
    const out = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query: "registry office opening hours public holidays" });
    expect(out.filter((x) => x.content.includes("public holidays")).map((x) => x.title)).toEqual(["Registry office"]);
    await admin("DELETE", `/sources/${src.id}`, undefined, 204);
  });

  it("prefers the article over a listing card that repeats it, even when the card is longer", async () => {
    const src = await admin("POST", "/sources", { name: "News", type: "manual" }, 201);
    const body = "From 1 December live chat support is open Monday to Friday from 8:30 to 18:30 and on Saturday and Sunday mornings.";
    const card = `${body} Read more about New support hours. Status 16/11/2026 Incident history updated weekly.`;
    await admin("PUT", `/sources/${src.id}/documents`, { title: "News", content: `# News\n\n## New support hours\n\n${card}` }, 200);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "New support hours", content: `# New support hours\n\nPublished on 18/11/2026. ${body} Email support is unchanged.` }, 200);
    const out = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query: "support hours" });
    const copies = out.filter((x) => x.content.includes("Sunday mornings"));
    expect(copies.map((x) => x.title)).toEqual(["New support hours"]);
    // A fuller mirror that no card names does not displace the named article, whatever the order.
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Weekly digest", content: `# Weekly digest\n\nPublished on 18/11/2026. ${body} Email support is unchanged. Have your account ID and the error message ready when you contact us.` }, 200);
    const again = await retrieve(sql, { embeddings: null }, s.log, { tenantId, sourceIds: [src.id], access: ["public"], query: "support hours" });
    expect(again.filter((x) => x.content.includes("Sunday mornings")).map((x) => x.title)).toEqual(["New support hours"]);
    await admin("DELETE", `/sources/${src.id}`, undefined, 204);
  });

  it("stores a source's description, embeds it when saved and drops the vector of an old one", async () => {
    const seen: string[] = [];
    const fake = { id: "fake", model: "description-model", embed: async (texts: string[]) => (seen.push(...texts), texts.map(() => [1, 0, 0])) };
    const ingest = s.ingest as { embeddings: unknown };
    ingest.embeddings = fake;
    try {
      const vectors = async (id: string) => sql<{ description: string; model: string }[]>`SELECT description, embedding_model AS model FROM source_description_embeddings WHERE source_id = ${id}`;
      const src = await admin("POST", "/sources", { name: "Desks", type: "manual", description: "  Opening hours and contacts of every desk. " }, 201);
      expect(src.description).toBe("Opening hours and contacts of every desk.");
      expect(await vectors(src.id)).toEqual([{ description: "Opening hours and contacts of every desk.", model: "description-model" }]);
      // Left out: unchanged, and not embedded again.
      const renamed = await admin("PATCH", `/sources/${src.id}`, { name: "Desks and offices" }, 200);
      expect(renamed.description).toBe("Opening hours and contacts of every desk.");
      expect(seen).toHaveLength(1);
      await admin("PATCH", `/sources/${src.id}`, { description: "Desks: hours, addresses and phone numbers." }, 200);
      expect((await admin("GET", `/sources/${src.id}`)).description).toBe("Desks: hours, addresses and phone numbers.");
      expect(await vectors(src.id)).toEqual([{ description: "Desks: hours, addresses and phone numbers.", model: "description-model" }]);
      // Empty or null removes it, and its vector.
      expect((await admin("PATCH", `/sources/${src.id}`, { description: "" }, 200)).description).toBeNull();
      expect(await vectors(src.id)).toEqual([]);
      await admin("PATCH", `/sources/${src.id}`, { description: "x".repeat(501) }, 400);
      expect((await admin("GET", "/sources")).find((x: { id: string }) => x.id === src.id).description).toBeNull();
      // Without an embeddings model (or with one that fails) the description is saved all the same.
      ingest.embeddings = { ...fake, embed: async () => Promise.reject(new Error("model down")) };
      expect((await admin("PATCH", `/sources/${src.id}`, { description: "Desks." }, 200)).description).toBe("Desks.");
      expect(await vectors(src.id)).toEqual([]);
      await admin("DELETE", `/sources/${src.id}`, undefined, 204);
    } finally {
      ingest.embeddings = null;
    }
  });

  it("re-tags passages when access changes", async () => {
    const [src] = (await admin("GET", "/sources")).filter((x: { name: string }) => x.name === "Policies");
    await admin("PATCH", `/sources/${src.id}`, { access: ["staff"], name: "Policies (internal)" }, 200);
    const tags = await sql<{ access: string[] }[]>`SELECT DISTINCT access FROM chunks WHERE source_id = ${src.id}`;
    expect(tags.map((t) => t.access)).toEqual([["staff"]]);
    const updated = await admin("GET", `/sources/${src.id}`);
    expect(updated).toMatchObject({ name: "Policies (internal)", access: ["staff"], syncIntervalHours: null });
    await admin("PATCH", `/sources/${src.id}`, { syncIntervalHours: 0 }, 400);
  });

  it("crawls llms.txt, including PDFs", async () => {
    const src = await admin("POST", "/sources", { name: "llms", type: "sitemap", url: `${base}/llms.txt`, syncIntervalHours: 24 }, 201);
    expect(src.syncIntervalHours).toBe(24);
    await ingestSource(s.ingest, tenantId, src.id);
    const after = await admin("GET", `/sources/${src.id}`);
    expect(after).toMatchObject({ status: "succeeded", documentCount: 2, lastError: "1 page(s) failed" });
    const titles = (await admin("GET", `/sources/${src.id}/documents`)).map((d: { title: string }) => d.title).sort();
    expect(titles).toEqual(["Returns guide", "Setup guide"]);
  });

  it("names INGEST_ALLOW_PRIVATE_NETWORKS when a source's address is on a private network", async () => {
    const closed = { ...s.ingest, allowPrivate: false };
    for (const [type, url] of [["url", `${base}/setup.md`], ["website", `${base}/help/`], ["sitemap", `${base}/llms.txt`], ["sitemap", `${base}/sitemap.xml`]] as const) {
      const src = await admin("POST", "/sources", { name: `private ${type}`, type, url }, 201);
      await expect(ingestSource(closed, tenantId, src.id)).rejects.toThrow();
      const after = await admin("GET", `/sources/${src.id}`);
      expect([url, after.status, after.lastError]).toEqual([url, "failed", expect.stringMatching(/private network.*INGEST_ALLOW_PRIVATE_NETWORKS=true/)]);
    }
  });

  it("keeps the document of a failed page stored under another address (a redirect, a canonical url)", async () => {
    const src = await admin("POST", "/sources", { name: "moved", type: "sitemap", url: `${base}/moved/llms.txt` }, 201);
    await ingestSource(s.ingest, tenantId, src.id);
    const titles = async () => (await admin("GET", `/sources/${src.id}/documents`)).map((d: { title: string }) => d.title).sort();
    const before = await titles();
    expect(before).toEqual(expect.arrayContaining(["Canonical page", "Returns guide"]));
    expect(before).toHaveLength(10);
    // Both now fail (2 of 10, so the crawl still prunes): what they stored elsewhere stays.
    movedFail = true;
    await ingestSource(s.ingest, tenantId, src.id);
    expect(await admin("GET", `/sources/${src.id}`)).toMatchObject({ status: "succeeded", lastError: "2 page(s) failed" });
    expect(await titles()).toEqual(before);
    movedFail = false;
  });

  it("crawls a website by following links in scope", async () => {
    const src = await admin("POST", "/sources", { name: "Help site", type: "website", url: `${base}/help/` }, 201);
    expect(src.type).toBe("website");
    await ingestSource(s.ingest, tenantId, src.id);
    const after = await admin("GET", `/sources/${src.id}`);
    expect(after).toMatchObject({ status: "succeeded", lastError: null });
    const titles = (await admin("GET", `/sources/${src.id}/documents`)).map((d: { title: string }) => d.title).sort();
    // Not: /blog (out of scope), /help/private (robots.txt), the nofollow link, the image, the noindex page itself.
    expect(titles).toEqual(["After hidden", "Deep page", "FAQ", "Help center"]);
    await admin("POST", "/sources", { name: "No url", type: "website" }, 400);

    // A re-sync asks whether the page changed: 304 keeps the stored document without reading it again.
    expect([fullDeep, notModified]).toEqual([1, 0]);
    await ingestSource(s.ingest, tenantId, src.id);
    expect([fullDeep, notModified]).toEqual([1, 1]);
    const again = (await admin("GET", `/sources/${src.id}/documents`)).map((d: { title: string }) => d.title).sort();
    expect(again).toEqual(titles);
    // Pages read by an older reader version are read in full again.
    await sql`UPDATE page_validators SET reader = reader - 1 WHERE source_id = ${src.id}`;
    await ingestSource(s.ingest, tenantId, src.id);
    expect([fullDeep, notModified]).toEqual([2, 1]);
    // ...and so is a page whose document no longer holds what that page stored.
    await sql`UPDATE documents SET content_hash = 'replaced' WHERE source_id = ${src.id} AND title = 'Deep page'`;
    await ingestSource(s.ingest, tenantId, src.id);
    expect([fullDeep, notModified]).toEqual([3, 1]);
    // Two syncs of one source at once: the second leaves it to the first.
    await Promise.all([ingestSource(s.ingest, tenantId, src.id), ingestSource(s.ingest, tenantId, src.id)]);
    expect([fullDeep, notModified]).toEqual([3, 2]);
    // A live lease held by another worker blocks a sync; a lapsed one (a crashed worker) does not.
    await sql`INSERT INTO source_sync_leases (source_id, holder, expires_at) VALUES (${src.id}, 'other', now() + interval '1 minute')`;
    await ingestSource(s.ingest, tenantId, src.id);
    expect([fullDeep, notModified]).toEqual([3, 2]);
    await sql`UPDATE source_sync_leases SET expires_at = now() - interval '1 second' WHERE source_id = ${src.id}`;
    await ingestSource(s.ingest, tenantId, src.id);
    expect([fullDeep, notModified]).toEqual([3, 3]);
    expect(await sql`SELECT 1 FROM source_sync_leases WHERE source_id = ${src.id}`).toHaveLength(0);
    // The guard holds no connection during the run, so a pool of one connection still syncs.
    const single = createSql(DB!, 1);
    try {
      await ingestSource({ ...s.ingest, sql: single }, tenantId, src.id);
    } finally {
      await single.end();
    }
    expect([fullDeep, notModified]).toEqual([3, 4]);
    // Another worker takes the source over mid-run: this sync's next write is refused, it stops,
    // and it leaves the source status to the new owner.
    await sql`UPDATE documents SET content_hash = 'stale' WHERE source_id = ${src.id} AND title = 'FAQ'`;
    beforeFaq = () => sql`UPDATE source_sync_leases SET holder = 'other' WHERE source_id = ${src.id}`;
    await ingestSource(s.ingest, tenantId, src.id);
    const [faq] = await sql<{ content_hash: string }[]>`SELECT content_hash FROM documents WHERE source_id = ${src.id} AND title = 'FAQ'`;
    expect(faq?.content_hash).toBe("stale");
    expect((await admin("GET", `/sources/${src.id}`)).status).toBe("running");
    expect(await sql`SELECT holder FROM source_sync_leases WHERE source_id = ${src.id}`).toEqual([{ holder: "other" }]);
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${src.id}`;
    await ingestSource(s.ingest, tenantId, src.id);
    expect((await admin("GET", `/sources/${src.id}`)).status).toBe("succeeded");
    // A takeover right after the claim: even the first status write is refused, and no page is fetched.
    const counts = [fullDeep, notModified];
    await sql`UPDATE knowledge_sources SET status = 'queued' WHERE id = ${src.id}`;
    let first = true;
    const racing = new Proxy(sql, {
      get(target, prop, receiver) {
        if (prop !== "begin" || !first) return Reflect.get(target, prop, receiver);
        first = false;
        return async (...args: unknown[]) => {
          await sql`UPDATE source_sync_leases SET holder = 'other' WHERE source_id = ${src.id}`;
          return (target.begin as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
    await ingestSource({ ...s.ingest, sql: racing }, tenantId, src.id);
    expect((await admin("GET", `/sources/${src.id}`)).status).toBe("queued");
    expect([fullDeep, notModified]).toEqual(counts);
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${src.id}`;
    // The same holds for an unchanged page, which only refreshes its dates.
    await sql`UPDATE documents SET updated_at = '2000-01-01T00:00:00Z' WHERE source_id = ${src.id} AND title = 'FAQ'`;
    beforeFaq = () => sql`UPDATE source_sync_leases SET holder = 'other' WHERE source_id = ${src.id}`;
    await ingestSource(s.ingest, tenantId, src.id);
    const [untouched] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM documents WHERE source_id = ${src.id} AND title = 'FAQ'`;
    expect(untouched?.updated_at.getUTCFullYear()).toBe(2000);
    expect((await admin("GET", `/sources/${src.id}`)).status).toBe("running");
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${src.id}`;
    await ingestSource(s.ingest, tenantId, src.id);
    expect((await admin("GET", `/sources/${src.id}`)).status).toBe("succeeded");
    // A page that fails this time keeps the document it stored before, and the pages only it links to may still be
    // there: the read is partial, and removes nothing...
    afterHiddenStatus = 500;
    await ingestSource(s.ingest, tenantId, src.id);
    expect(await admin("GET", `/sources/${src.id}`)).toMatchObject({
      status: "succeeded",
      lastError: "1 page(s) failed; could not read the pages linked only from the 1 page(s) that could not be read, so nothing was removed",
      syncNotes: [{ code: "pages_unread", params: { count: 1 } }],
    });
    expect((await admin("GET", `/sources/${src.id}/documents`)).map((d: { title: string }) => d.title)).toContain("After hidden");
    // ...while a page that is gone loses it.
    afterHiddenStatus = 404;
    await ingestSource(s.ingest, tenantId, src.id);
    expect((await admin("GET", `/sources/${src.id}/documents`)).map((d: { title: string }) => d.title)).not.toContain("After hidden");
    afterHiddenStatus = null;
  });

  it("embeds unchanged documents again when an embedding model is added or changed", async () => {
    const src = await admin("POST", "/sources", { name: "Re-embed", type: "manual" }, 201);
    const source = { id: src.id, tenant_id: tenantId, access: ["public"] };
    const doc = { externalId: "faq", title: "FAQ", url: null, content: "Parcels ship within two working days from the warehouse." };
    const fake = (model: string) => ({ id: "fake", model, embed: async (texts: string[]) => texts.map(() => [1, 0, 0]) });
    const models = async (id: string) => (await sql<{ m: string | null }[]>`SELECT DISTINCT embedding_model AS m FROM chunks WHERE document_id = ${id}`).map((r) => r.m);
    const first = await upsertDocument({ ...s.ingest, embeddings: null }, source, doc);
    expect(await models(first.id)).toEqual([null]);
    expect((await upsertDocument({ ...s.ingest, embeddings: null }, source, doc)).changed).toBe(false);
    expect((await upsertDocument({ ...s.ingest, embeddings: fake("a") }, source, doc)).changed).toBe(true);
    expect(await models(first.id)).toEqual(["a"]);
    expect((await upsertDocument({ ...s.ingest, embeddings: fake("a") }, source, doc)).changed).toBe(false);
    expect((await upsertDocument({ ...s.ingest, embeddings: fake("b") }, source, doc)).changed).toBe(true);
    await admin("DELETE", `/sources/${src.id}`, undefined, 204);
  });

  it("backfills vectors for documents stored without the current embedding model", async () => {
    const src = await admin("POST", "/sources", { name: "Backfill", type: "manual" }, 201);
    const source = { id: src.id, tenant_id: tenantId, access: ["public"] };
    const { id } = await upsertDocument({ ...s.ingest, embeddings: null }, source, {
      externalId: "faq", title: "FAQ", url: null, content: "Parcels ship within two working days from the warehouse.",
    });
    const seen: string[] = [];
    const fake = { id: "fake", model: "backfill-model", embed: async (texts: string[]) => (seen.push(...texts), texts.map(() => [0, 1, 0])) };
    const failing = { ...fake, embed: async () => Promise.reject(new Error("model down")) };
    expect(await embedStaleChunks({ ...s.ingest, embeddings: failing })).toBe(0);
    expect(await embedStaleChunks({ ...s.ingest, embeddings: fake })).toBeGreaterThan(0);
    expect(seen.some((t) => t.startsWith("FAQ\n") && t.includes("Parcels ship"))).toBe(true);
    const rows = await sql<{ m: string; dim: number }[]>`SELECT embedding_model AS m, embedding_dim AS dim FROM chunks WHERE document_id = ${id}`;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.m === "backfill-model" && r.dim === 3)).toBe(true);
    expect(await embedStaleChunks({ ...s.ingest, embeddings: fake })).toBe(0);
    expect(await embedStaleChunks({ ...s.ingest, embeddings: null })).toBe(0);
    await admin("DELETE", `/sources/${src.id}`, undefined, 204);
  });

  it("embeds descriptions past a deleted source and one the model gives no vector, and backfills passages anyway", async () => {
    // Stands in for what the database does when a source is deleted while its description is embedded.
    await sql.unsafe(`
      CREATE FUNCTION test_description_insert() RETURNS trigger AS $$ BEGIN
        IF NEW.description LIKE 'Gone%' THEN RAISE EXCEPTION 'source deleted' USING ERRCODE = 'foreign_key_violation'; END IF;
        IF NEW.description LIKE 'Broken%' THEN RAISE EXCEPTION 'broken'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_description_insert BEFORE INSERT ON source_description_embeddings FOR EACH ROW EXECUTE FUNCTION test_description_insert();`);
    const fake = { id: "fake", model: "race-model", embed: async (texts: string[]) => texts.map((t) => (t.startsWith("Unreadable") ? [] : [0, 0, 1])) };
    const deps = { ...s.ingest, embeddings: fake };
    const ingest = s.ingest as { embeddings: unknown };
    const ids: string[] = [];
    try {
      ingest.embeddings = fake;
      const gone = await admin("POST", "/sources", { name: "Gone", type: "manual", description: "Gone: deleted while embedded." }, 201);
      ids.push(gone.id);
      await admin("PATCH", `/sources/${gone.id}`, { description: "Gone again." }, 200);
      // More descriptions the model gives no vector for than one batch, before one it reads.
      ingest.embeddings = null;
      for (let i = 1; i <= 33; i++) ids.push((await admin("POST", "/sources", { name: `Unreadable ${i}`, type: "manual", description: `Unreadable ${i}.` }, 201)).id);
      const readable = await admin("POST", "/sources", { name: "Readable", type: "manual", description: "Readable: opening hours." }, 201);
      ids.push(readable.id);
      await embedSourceDescriptions(deps);
      const stored = await sql<{ source_id: string }[]>`SELECT source_id FROM source_description_embeddings WHERE embedding_model = 'race-model'`;
      expect(stored.map((r) => r.source_id)).toEqual([readable.id]);
      // A failure with the descriptions does not stop the passages' backfill.
      await admin("PATCH", `/sources/${readable.id}`, { description: "Broken: cannot be stored." }, 200);
      await upsertDocument({ ...s.ingest, embeddings: null }, { id: readable.id, tenant_id: tenantId, access: ["public"] }, { externalId: "hours", title: "Hours", url: null, content: "Open from 9 to 12 on weekdays." });
      await expect(embedSourceDescriptions(deps)).rejects.toThrow("broken");
      expect(await embedStale(deps)).toBeGreaterThan(0);
      expect(await sql`SELECT 1 FROM chunks WHERE source_id = ${readable.id} AND embedding_model = 'race-model'`).toHaveLength(1);
    } finally {
      ingest.embeddings = null;
      await sql.unsafe("DROP TRIGGER test_description_insert ON source_description_embeddings; DROP FUNCTION test_description_insert();");
      for (const id of ids) await admin("DELETE", `/sources/${id}`, undefined, 204);
    }
  });

  it("leaves out only the description the model gives an invalid vector for, saying so once", async () => {
    const invalid = await admin("POST", "/sources", { name: "Invalid", type: "manual", description: "Invalid: NaN from the model." }, 201);
    const valid = await admin("POST", "/sources", { name: "Valid", type: "manual", description: "Valid: opening hours." }, 201);
    const fake = { id: "fake", model: "nan-model", embed: async (texts: string[]) => texts.map((t) => (t.startsWith("Invalid") ? [Number.NaN, 0, 1] : [0, 1, 0])) };
    const warned: unknown[] = [];
    const log = Object.assign(Object.create(s.log), { warn: (...args: unknown[]) => void warned.push(args[0]) }) as typeof s.log;
    try {
      for (let run = 1; run <= 2; run++) {
        await embedSourceDescriptions({ ...s.ingest, log, embeddings: fake });
        const stored = await sql<{ source_id: string }[]>`SELECT source_id FROM source_description_embeddings WHERE embedding_model = 'nan-model'`;
        expect(stored.map((r) => r.source_id)).toEqual([valid.id]);
        expect(warned).toEqual(Array.from({ length: run }, () => ({ sourceId: invalid.id })));
      }
    } finally {
      for (const id of [invalid.id, valid.id]) await admin("DELETE", `/sources/${id}`, undefined, 204);
    }
  });

  it("schedules due re-syncs", async () => {
    await sql`UPDATE knowledge_sources SET updated_at = now() - interval '2 days' WHERE type <> 'manual'`;
    await sql`DELETE FROM jobs`;
    // Only the llms.txt source has an interval.
    expect(await scheduleDueSyncs(sql)).toBe(1);
    expect(await scheduleDueSyncs(sql)).toBe(0); // now queued
    const jobs = await sql<{ type: string }[]>`SELECT type FROM jobs`;
    expect(jobs).toEqual([{ type: "ingest_source" }]);
  });
});
