/** Usage export: buckets in a time zone (clock changes included), the groupings, the cost, the range limits and the CSV. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Role, UsageExport, UsageExportRow } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, createUser, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { usageCsv } from "../src/insights/usageExport.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { OpenAICompatibleChat } from "../src/models/openaiCompatible.js";
import type { ChatModel } from "../src/models/types.js";
import { newTimings, withRunTimings } from "../src/runs/timings.js";
import { createServices } from "../src/services.js";

const SECRET = "test-secret-key-0123456789abcdefghijkl";
const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";

const row = (o: Partial<UsageExportRow>): UsageExportRow => ({
  bucket: "2026-10-25",
  bucketStart: "2026-10-25T00:00:00+02:00",
  bucketEnd: "2026-10-26T00:00:00+01:00",
  groupId: "ast_1",
  groupName: "Sportello",
  conversations: 1,
  handoffs: 0,
  resolved: 1,
  runs: 2,
  failedRuns: 0,
  inputTokens: 10,
  outputTokens: 5,
  estimatedCost: 0.0125,
  costPartial: false,
  ...o,
});
const exportOf = (rows: UsageExportRow[], by: UsageExport["by"] = "assistant"): UsageExport => ({
  from: "2026-10-25T00:00:00+02:00",
  to: "2026-10-26T00:00:00+01:00",
  timeZone: "Europe/Rome",
  bucket: "day",
  by,
  costEstimated: true,
  items: rows,
});

describe("usage CSV", () => {
  it("quotes text, doubles quotes, keeps line breaks inside a cell and stops formulas", () => {
    const csv = usageCsv(exportOf([row({ groupName: 'Ufficio "Anagrafe", sede\ncentrale' }), row({ groupName: '=HYPERLINK("https://example.com","x")' }), row({ groupName: "+39 06 1234" }), row({ groupName: "-1+2" }), row({ groupName: "@SUM(A1)" }), row({ groupName: "\tcmd" }), row({ groupName: "\rcmd" })]), "comma");
    expect(csv.startsWith("﻿")).toBe(true);
    const lines = csv.slice(1).split("\r\n");
    expect(lines[0]).toBe("bucket,bucket_start,bucket_end,assistant_id,assistant_name,conversations,handoffs,resolved_by_assistant,runs,failed_runs,input_tokens,output_tokens,estimated_cost,cost_partial");
    expect(lines[1]).toBe('"2026-10-25","2026-10-25T00:00:00+02:00","2026-10-26T00:00:00+01:00","ast_1","Ufficio ""Anagrafe"", sede\ncentrale",1,0,1,2,0,10,5,0.0125,false');
    expect(lines[2]).toContain(`"'=HYPERLINK(""https://example.com"",""x"")"`);
    expect(lines[3]).toContain(`"'+39 06 1234"`);
    expect(lines[4]).toContain(`"'-1+2"`);
    expect(lines[5]).toContain(`"'@SUM(A1)"`);
    expect(lines[6]).toContain(`"'\tcmd"`);
    expect(lines[7]).toContain(`"'\rcmd"`);
    expect(lines.at(-1)).toBe("");
  });

  it("separates with semicolons and writes decimal commas for such spreadsheets; empty cells for what does not apply", () => {
    const csv = usageCsv(exportOf([row({ groupId: null, groupName: null, conversations: null, handoffs: null, resolved: null, estimatedCost: null, costPartial: true })], "connection"), "semicolon");
    const [head, line] = csv.slice(1).split("\r\n");
    expect(head).toContain(";connection_id;connection_name;");
    expect(line).toBe('"2026-10-25";"2026-10-25T00:00:00+02:00";"2026-10-26T00:00:00+01:00";;;;;;2;0;10;5;;true');
    expect(usageCsv(exportOf([row({})]), "semicolon")).toContain(";0,0125;false");
  });
});

describe.skipIf(!DB)("usage export (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  const keys: Record<"a" | "b", string> = { a: "", b: "" };
  const tenants: Record<"a" | "b", string> = { a: "", b: "" };
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};

  const request = (key: string, path: string) => app.request(`/v1/admin${path}`, { headers: { authorization: `Bearer ${key}` } });
  const get = async (path: string, status = 200, key = keys.a) => {
    const r = await request(key, path);
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return JSON.parse(text);
  };
  const admin = async (t: "a" | "b", method: string, path: string, body?: unknown, status = 200) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${keys[t]}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const exp = (q: string): Promise<UsageExport> => get(`/usage/export?format=json&${q}`);
  const conversation = async (t: "a" | "b", assistant: string, widget: string, at: string, handed = false) => {
    const id = newId("cnv");
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind, created_at, updated_at, handoff_at)
      VALUES (${id}, ${tenants[t]}, ${ids[assistant]!}, ${ids[widget]!}, 'anon:test', 'anonymous', ${at}, ${at}, ${handed ? at : null})`;
    return id;
  };
  const run = (
    t: "a" | "b",
    conversationId: string,
    widget: string,
    at: string,
    o: { dep: string | null; status?: string; code?: string; inp?: number; out?: number; sources?: number | null; helpers?: { deployment: string; inputTokens: number; outputTokens: number }[] },
  ) => sql`
    INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, error_code, model_alias, assistant_version, deployment_id,
      input_tokens, output_tokens, source_count, timings, created_at, finished_at)
    VALUES (${newId("run")}, ${tenants[t]}, ${conversationId}, ${ids[widget]!}, 'msg_none', ${o.status ?? "completed"}, ${o.code ?? null}, 'standard', 1, ${o.dep},
      ${o.inp ?? 0}, ${o.out ?? 0}, ${o.sources === undefined ? 2 : o.sources}, ${sql.json({ failovers: [], extractive: "none", helpers: o.helpers ?? [] } as never)}, ${at}, ${at})`;

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: SECRET, DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register(new OpenAICompatibleChat({ id: "cloud", model: "cloud-model", baseUrl: "https://api.example.com/v1", requiresKey: false }), ["standard"]);
    models.register(new OpenAICompatibleChat({ id: "ollama", model: "llama", baseUrl: "http://ollama:11434/v1", requiresKey: false }));
    // A model for helper calls (topic reports, drafts) that reports 40 tokens in and 10 out.
    const helper: ChatModel = {
      id: "helper-model",
      provider: "openai-compatible",
      model: "helper",
      available: () => true,
      async *stream() {
        yield { type: "text", text: "ok" };
        yield { type: "usage", inputTokens: 40, outputTokens: 10 };
      },
    };
    models.register(helper, ["fast"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    for (const t of ["a", "b"] as const) {
      tenants[t] = await createTenant(sql, t === "a" ? "Comune di Esempio" : "Other");
      const k = generateAdminKey();
      await insertAdminKey(sql, tenants[t], "ci", k.hash, k.prefix);
      keys[t] = k.key;
    }
    for (const role of ["viewer", "agent"] as Role[]) {
      const user = await createUser(sql, tenants.a, { email: `${role}@comune.example`, name: role, role });
      tokens[role] = (await redeemLoginCode(sql, await createLoginCode(sql, user!.id), 1, { ip: null, userAgent: null }))!.token;
    }
    ids.A = (await admin("a", "POST", "/assistants", { name: '=SUM(1,2) "Anagrafe", sede\ncentrale' }, 201)).id;
    ids.B = (await admin("a", "POST", "/assistants", { name: "Tributi" }, 201)).id;
    ids.WA = (await admin("a", "POST", "/widgets", { assistantId: ids.A, name: "Sito", allowedOrigins: [ORIGIN] }, 201)).widget.id;
    ids.WB = (await admin("a", "POST", "/widgets", { assistantId: ids.B, name: "App", allowedOrigins: [ORIGIN] }, 201)).widget.id;
    ids.priced = (await admin("a", "POST", "/model-connections", { name: "Priced", provider: "openai-compatible", baseUrl: "https://eu.api.openai.com/v1", model: "m", inputPricePerMillion: 2, outputPricePerMillion: 10 }, 201)).id;
    ids.OA = (await admin("b", "POST", "/assistants", { name: "Other assistant" }, 201)).id;
    ids.OW = (await admin("b", "POST", "/widgets", { assistantId: ids.OA, name: "Other widget", allowedOrigins: [ORIGIN] }, 201)).widget.id;

    // Europe/Rome: clocks go back at 01:00 UTC on 25 October 2026 and forward at 01:00 UTC on 29 March 2026.
    const c1 = await conversation("a", "A", "WA", "2026-10-24T21:30:00Z");
    await run("a", c1, "WA", "2026-10-24T21:31:00Z", { dep: ids.priced, inp: 1000, out: 500 });
    const c2 = await conversation("a", "A", "WA", "2026-10-25T00:30:00Z", true);
    await run("a", c2, "WA", "2026-10-25T00:31:00Z", { dep: "cloud", status: "failed", code: "model_error" });
    // Stopped by a pause of the widget: stored as cancelled, not a failure.
    await run("a", c2, "WA", "2026-10-25T00:40:00Z", { dep: null, status: "cancelled", code: "widget_paused" });
    const c3 = await conversation("a", "B", "WB", "2026-10-25T01:30:00Z");
    await run("a", c3, "WB", "2026-10-25T01:31:00Z", { dep: "cloud", inp: 300, out: 150, helpers: [{ deployment: ids.priced, inputTokens: 100, outputTokens: 50 }] });
    const c4 = await conversation("a", "B", "WB", "2026-10-25T22:30:00Z");
    await run("a", c4, "WB", "2026-10-25T22:31:00Z", { dep: "ollama", inp: 50, out: 50, sources: 0 });
    await conversation("a", "A", "WA", "2026-10-25T23:30:00Z");
    const c6 = await conversation("a", "A", "WA", "2026-03-29T00:30:00Z");
    await run("a", c6, "WA", "2026-03-29T00:31:00Z", { dep: "ollama", inp: 1, out: 1 });
    const c7 = await conversation("a", "A", "WA", "2026-03-29T01:30:00Z");
    await run("a", c7, "WA", "2026-03-29T01:31:00Z", { dep: "ollama", inp: 1, out: 1 });
    await conversation("a", "B", "WB", "2026-10-31T23:30:00Z");
    // The overview's rule for resolved: answered, not handed over, not rated down, not without sources.
    const handed = await conversation("a", "A", "WA", "2026-09-15T10:00:00Z", true);
    await run("a", handed, "WA", "2026-09-15T10:01:00Z", { dep: "ollama" });
    const down = await conversation("a", "A", "WA", "2026-09-15T10:10:00Z");
    await run("a", down, "WA", "2026-09-15T10:11:00Z", { dep: "ollama" });
    await sql`INSERT INTO messages (id, tenant_id, conversation_id, role, content, status, feedback) VALUES (${newId("msg")}, ${tenants.a}, ${down}, 'assistant', 'x', 'complete', 'down')`;
    const fine = await conversation("a", "A", "WA", "2026-09-15T10:20:00Z");
    await run("a", fine, "WA", "2026-09-15T10:21:00Z", { dep: "ollama" });
    // Another tenant's activity never shows.
    const o1 = newId("cnv");
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind, created_at, updated_at)
      VALUES (${o1}, ${tenants.b}, ${ids.OA!}, ${ids.OW!}, 'anon:o', 'anonymous', '2026-10-25T10:00:00Z', '2026-10-25T10:00:00Z')`;
    await sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, deployment_id, input_tokens, output_tokens, created_at)
      VALUES (${newId("run")}, ${tenants.b}, ${o1}, ${ids.OW!}, 'msg_none', 'failed', 'standard', 1, 'cloud', 999, 999, '2026-10-25T10:01:00Z')`;
  });

  afterAll(async () => {
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  const pick = (r: UsageExportRow) => ({ conversations: r.conversations, handoffs: r.handoffs, resolved: r.resolved, runs: r.runs, failedRuns: r.failedRuns, inputTokens: r.inputTokens, outputTokens: r.outputTokens });

  it("splits days at local midnight, a 25-hour day when clocks go back, and does not count a paused run as failed", async () => {
    const e = await exp("from=2026-10-24&to=2026-10-27&bucket=day&tz=Europe/Rome");
    expect(e).toMatchObject({ from: "2026-10-24T00:00:00+02:00", to: "2026-10-27T00:00:00+01:00", timeZone: "Europe/Rome", bucket: "day", by: "organisation", costEstimated: true });
    expect(e.items.map((r) => [r.bucket, r.bucketStart, r.bucketEnd, r.groupId, r.groupName])).toEqual([
      ["2026-10-24", "2026-10-24T00:00:00+02:00", "2026-10-25T00:00:00+02:00", tenants.a, "Comune di Esempio"],
      ["2026-10-25", "2026-10-25T00:00:00+02:00", "2026-10-26T00:00:00+01:00", tenants.a, "Comune di Esempio"],
      ["2026-10-26", "2026-10-26T00:00:00+01:00", "2026-10-27T00:00:00+01:00", tenants.a, "Comune di Esempio"],
    ]);
    expect(e.items.map(pick)).toEqual([
      { conversations: 1, handoffs: 0, resolved: 1, runs: 1, failedRuns: 0, inputTokens: 1000, outputTokens: 500 },
      // c2 handed over, c3 resolved, c4 found nothing; one failed run, the paused one is a run but no failure.
      { conversations: 3, handoffs: 1, resolved: 1, runs: 4, failedRuns: 1, inputTokens: 350, outputTokens: 200 },
      { conversations: 1, handoffs: 0, resolved: 0, runs: 0, failedRuns: 0, inputTokens: 0, outputTokens: 0 },
    ]);
    // Priced: 1000 in and 500 out at 2 and 10 per million; then a helper call at that price, and an unpriced cloud model (partial).
    expect(e.items.map((r) => [r.estimatedCost, r.costPartial])).toEqual([[0.007, false], [0.0007, true], [0, false]]);
    // Three answered conversations: one handed over, one rated down, one resolved.
    expect((await exp("from=2026-09-15&to=2026-09-16&tz=Europe/Rome")).items.map(pick)).toEqual([
      { conversations: 3, handoffs: 1, resolved: 1, runs: 3, failedRuns: 0, inputTokens: 0, outputTokens: 0 },
    ]);
  });

  it("gives the hour repeated when clocks go back two rows, and the day they go forward 23 hours", async () => {
    const back = await exp("from=2026-10-25T00:00:00%2B02:00&to=2026-10-25T04:00:00%2B01:00&bucket=hour&tz=Europe/Rome");
    expect(back.items.map((r) => [r.bucket, r.bucketStart, r.bucketEnd, r.runs, r.failedRuns, r.conversations])).toEqual([
      ["2026-10-25 02:00", "2026-10-25T02:00:00+02:00", "2026-10-25T02:00:00+01:00", 2, 1, 1],
      ["2026-10-25 02:00", "2026-10-25T02:00:00+01:00", "2026-10-25T03:00:00+01:00", 1, 0, 1],
    ]);
    const forward = await exp("from=2026-03-29&to=2026-03-30&bucket=hour&tz=Europe/Rome");
    expect(forward.items.map((r) => [r.bucket, r.bucketStart, r.bucketEnd])).toEqual([
      ["2026-03-29 01:00", "2026-03-29T01:00:00+01:00", "2026-03-29T03:00:00+02:00"],
      ["2026-03-29 03:00", "2026-03-29T03:00:00+02:00", "2026-03-29T04:00:00+02:00"],
    ]);
    const day = await exp("from=2026-03-29&to=2026-03-30&bucket=day&tz=Europe/Rome");
    expect(day.items.map((r) => [r.bucketStart, r.bucketEnd, r.runs])).toEqual([["2026-03-29T00:00:00+01:00", "2026-03-30T00:00:00+02:00", 2]]);
  });

  it("puts a month's edges at local midnight: the same moment falls in another month in UTC", async () => {
    const rome = await exp("from=2026-10-01&to=2026-12-01&bucket=month&tz=Europe/Rome");
    expect(rome.items.map((r) => [r.bucket, r.bucketStart, r.bucketEnd, r.conversations])).toEqual([
      ["2026-10", "2026-10-01T00:00:00+02:00", "2026-11-01T00:00:00+01:00", 5],
      ["2026-11", "2026-11-01T00:00:00+01:00", "2026-12-01T00:00:00+01:00", 1],
    ]);
    const utc = await exp("from=2026-10-01&to=2026-12-01&bucket=month");
    expect(utc.items.map((r) => [r.bucket, r.bucketStart, r.conversations])).toEqual([["2026-10", "2026-10-01T00:00:00+00:00", 6]]);
    // A day read in another zone is another span: 25 October has three conversations in Rome, four in UTC.
    expect((await exp("from=2026-10-25&to=2026-10-26&tz=UTC")).items.map((r) => r.conversations)).toEqual([4]);
  });

  it("splits by assistant and widget with their names", async () => {
    const byAssistant = await exp("from=2026-10-24&to=2026-10-27&by=assistant&tz=Europe/Rome");
    expect(byAssistant.items.map((r) => [r.bucket, r.groupId, r.groupName, r.conversations, r.runs])).toEqual([
      ["2026-10-24", ids.A, '=SUM(1,2) "Anagrafe", sede\ncentrale', 1, 1],
      ["2026-10-25", ids.A, '=SUM(1,2) "Anagrafe", sede\ncentrale', 1, 2],
      ["2026-10-25", ids.B, "Tributi", 2, 2],
      ["2026-10-26", ids.A, '=SUM(1,2) "Anagrafe", sede\ncentrale', 1, 0],
    ]);
    const byWidget = await exp("from=2026-10-24&to=2026-10-27&by=widget&tz=Europe/Rome");
    expect(byWidget.items.map((r) => [r.bucket, r.groupName, r.handoffs, r.inputTokens])).toEqual([
      ["2026-10-24", "Sito", 0, 1000],
      ["2026-10-25", "App", 0, 350],
      ["2026-10-25", "Sito", 1, 0],
      ["2026-10-26", "Sito", 0, 0],
    ]);
  });

  it("splits by the model that answered, helper calls on their own model, without conversation figures", async () => {
    const e = await exp("from=2026-10-25&to=2026-10-26&by=connection&tz=Europe/Rome");
    const byId = Object.fromEntries(e.items.map((r) => [r.groupId ?? "none", r]));
    expect(Object.keys(byId).sort()).toEqual(["cloud", "none", "ollama", ids.priced].sort());
    expect(byId.cloud).toMatchObject({ groupName: "cloud", runs: 2, failedRuns: 1, inputTokens: 200, outputTokens: 100, estimatedCost: 0, costPartial: true, conversations: null, handoffs: null, resolved: null });
    expect(byId[ids.priced!]).toMatchObject({ groupName: "Priced", runs: 0, inputTokens: 100, outputTokens: 50, estimatedCost: 0.0007, costPartial: false });
    // A model on your network costs nothing; a run stopped before any model has none.
    expect(byId.ollama).toMatchObject({ runs: 1, estimatedCost: 0, costPartial: false });
    // A row without a model has no conversation figures either: they are not any model's.
    expect(byId.none).toMatchObject({ groupName: null, runs: 1, failedRuns: 0, conversations: null, handoffs: null, resolved: null });
    expect(e.items.every((r) => r.conversations === null && r.handoffs === null && r.resolved === null)).toBe(true);
  });

  it("ends each day where the next one starts where clocks change at midnight (Santiago)", async () => {
    // America/Santiago: on 6 September 2026 clocks go from 00:00 (UTC-4) to 01:00 (UTC-3), so that day starts at 01:00.
    const before = await conversation("a", "A", "WA", "2026-09-06T02:00:00Z");
    await run("a", before, "WA", "2026-09-06T02:01:00Z", { dep: "ollama", inp: 1, out: 1 });
    const during = await conversation("a", "A", "WA", "2026-09-06T12:00:00Z");
    await run("a", during, "WA", "2026-09-06T12:01:00Z", { dep: "ollama", inp: 2, out: 2 });
    // 00:30 on 7 September (UTC-3): the next day, though within 24 hours of the 6th's start.
    const after = await conversation("a", "A", "WA", "2026-09-07T03:30:00Z");
    await run("a", after, "WA", "2026-09-07T03:31:00Z", { dep: "ollama", inp: 4, out: 4 });
    const e = await exp("from=2026-09-05&to=2026-09-08&bucket=day&tz=America/Santiago");
    expect(e.items.map((r) => [r.bucket, r.bucketStart, r.bucketEnd, r.inputTokens])).toEqual([
      ["2026-09-05", "2026-09-05T00:00:00-04:00", "2026-09-06T01:00:00-03:00", 1],
      ["2026-09-06", "2026-09-06T01:00:00-03:00", "2026-09-07T00:00:00-03:00", 2],
      ["2026-09-07", "2026-09-07T00:00:00-03:00", "2026-09-08T00:00:00-03:00", 4],
    ]);
    // Each bucket ends where the next starts.
    for (let i = 1; i < e.items.length; i++) expect(Date.parse(e.items[i - 1]!.bucketEnd)).toBe(Date.parse(e.items[i]!.bucketStart));
  });

  it("starts a day at its first midnight where clocks go back at midnight (Azores)", async () => {
    // Atlantic/Azores: at 01:00 UTC on 25 October 2026 clocks go back from 01:00 (UTC+0) to 00:00 (UTC-1), so the 25th
    // starts at its first 00:00 (+00:00); the conversation at 00:30 UTC is in it, and the 24th ends there.
    const e = await exp("from=2026-10-24&to=2026-10-26&bucket=day&tz=Atlantic/Azores");
    expect(e.items.map((r) => [r.bucket, r.bucketStart, r.bucketEnd])).toEqual([
      ["2026-10-24", "2026-10-24T00:00:00+00:00", "2026-10-25T00:00:00+00:00"],
      ["2026-10-25", "2026-10-25T00:00:00+00:00", "2026-10-26T00:00:00-01:00"],
    ]);
    expect(Date.parse(e.items[1]!.bucketStart)).toBeLessThanOrEqual(Date.parse("2026-10-25T00:30:00Z"));
  });

  it("gives an hour cut by a half-hour clock change only its own part (Lord Howe)", async () => {
    // Australia/Lord_Howe: at 15:00 UTC on 4 April 2026 clocks go back from 02:00 (UTC+11) to 01:30 (UTC+10:30).
    const c = await conversation("a", "A", "WA", "2026-04-04T14:10:00Z");
    await run("a", c, "WA", "2026-04-04T14:10:00Z", { dep: "ollama", inp: 1, out: 1 });
    await run("a", c, "WA", "2026-04-04T15:10:00Z", { dep: "ollama", inp: 2, out: 2 });
    const e = await exp("from=2026-04-04T14:00:00Z&to=2026-04-04T16:00:00Z&bucket=hour&tz=Australia/Lord_Howe");
    expect(e.items.map((r) => [r.bucket, r.bucketStart, r.bucketEnd, r.inputTokens])).toEqual([
      ["2026-04-05 01:00", "2026-04-05T01:00:00+11:00", "2026-04-05T01:30:00+10:30", 1],
      ["2026-04-05 01:30", "2026-04-05T01:30:00+10:30", "2026-04-05T02:00:00+10:30", 2],
    ]);
  });

  it("counts model calls outside runs only within the range", async () => {
    await sql`INSERT INTO model_usage (tenant_id, hour, deployment_id, input_tokens, output_tokens)
      VALUES (${tenants.a}, '2026-08-10T10:00:00Z', 'cloud', 7, 3), (${tenants.a}, '2026-08-12T10:00:00Z', 'cloud', 11, 5), (${tenants.a}, '2026-08-14T10:00:00Z', 'cloud', 13, 7)`;
    try {
      const e = await exp("from=2026-08-11&to=2026-08-13&bucket=day");
      expect(e.items.map((r) => [r.bucket, r.inputTokens, r.outputTokens])).toEqual([["2026-08-12", 11, 5]]);
    } finally {
      await sql`DELETE FROM model_usage WHERE tenant_id = ${tenants.a} AND hour < '2026-09-01'`;
    }
  });

  it("limits the range by bucket, counted in local days", async () => {
    // 31 local days that are 31 days and an hour long.
    expect((await exp("from=2026-10-01&to=2026-11-01&bucket=hour&tz=Europe/Rome")).items.length).toBe(5);
    const long = await get("/usage/export?from=2026-10-01&to=2026-11-02&bucket=hour&tz=Europe/Rome", 400);
    expect(long.error.details[0]).toMatchObject({ path: "to", reason: "range_too_long", maximum: 31 });
    await get("/usage/export?from=2026-01-01&to=2027-01-02&bucket=day", 200);
    expect((await get("/usage/export?from=2026-01-01&to=2027-01-03&bucket=month", 400)).error.details[0]).toMatchObject({ reason: "range_too_long", maximum: 366 });
    expect((await get("/usage/export?from=2026-10-25&to=2026-10-25", 400)).error.details[0]).toMatchObject({ reason: "range_empty" });
    expect((await get("/usage/export?from=2026-10-25T10:00:00Z&to=2026-10-25T09:00:00Z", 400)).error.details[0]).toMatchObject({ reason: "range_empty" });
    for (const q of ["from=2026-13-01", "from=yesterday", "from=2026-10-25T10:00:00", "from=2026-10-25&tz=Mars/Base", "from=2026-10-25&tz=%2B02:00", "from=2026-10-25&bucket=week", "from=2026-10-25&by=user"]) {
      expect((await request(keys.a, `/usage/export?${q}`)).status, q).toBe(400);
    }
  });

  it("downloads a CSV a spreadsheet reads as text, in either separator", async () => {
    const r = await request(keys.a, "/usage/export?from=2026-10-24&to=2026-10-25&by=assistant&tz=Europe/Rome&format=csv");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/csv; charset=utf-8; header=present");
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="usage-2026-10-24-2026-10-25-day-assistant.csv"');
    const bytes = new Uint8Array(await r.arrayBuffer());
    // The byte order mark tells spreadsheets the file is UTF-8.
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = new TextDecoder().decode(bytes).split("\r\n");
    expect(lines[0]!.split(",").slice(3, 5)).toEqual(["assistant_id", "assistant_name"]);
    expect(lines[1]).toBe(`"2026-10-24","2026-10-24T00:00:00+02:00","2026-10-25T00:00:00+02:00","${ids.A}","'=SUM(1,2) ""Anagrafe"", sede\ncentrale",1,0,1,1,0,1000,500,0.007,false`);
    const semi = await (await request(keys.a, "/usage/export?from=2026-10-24&to=2026-10-25&tz=Europe/Rome&format=csv&separator=semicolon")).text();
    expect(semi.split("\r\n")[1]).toBe(`"2026-10-24";"2026-10-24T00:00:00+02:00";"2026-10-25T00:00:00+02:00";"${tenants.a}";"Comune di Esempio";1;0;1;1;0;1000;500;0,007;false`);
  });

  it("counts model calls outside runs (topic reports, drafts, tests) once, and not those of a run again", async () => {
    const before = new Date(Date.now() - 3_600_000).toISOString();
    const tenantModels = s.models.forTenant(tenants.a);
    expect(await tenantModels.complete("fast", { system: "s", prompt: "a topic report" })).toBe("ok");
    // Inside a run its tokens go with the run, not here.
    await withRunTimings(newTimings(), () => tenantModels.complete("fast", { system: "s", prompt: "a run's helper" }));
    await vi.waitFor(async () => {
      const [u] = await sql<{ input: number; output: number }[]>`SELECT sum(input_tokens)::int AS input, sum(output_tokens)::int AS output FROM model_usage WHERE tenant_id = ${tenants.a}`;
      expect(u).toEqual({ input: 40, output: 10 });
    });
    // A second call outside runs adds to the same hour.
    await tenantModels.complete("fast", { system: "s", prompt: "a draft" });
    await vi.waitFor(async () => expect((await sql`SELECT input_tokens::int AS i FROM model_usage WHERE tenant_id = ${tenants.a}`)[0]).toEqual({ i: 80 }));
    // Another organisation's call is its own, and never in this one's export.
    await s.models.forTenant(tenants.b).complete("fast", { system: "s", prompt: "another tenant's report" });
    await vi.waitFor(async () => expect((await sql`SELECT input_tokens::int AS i FROM model_usage WHERE tenant_id = ${tenants.b}`)[0]).toEqual({ i: 40 }));

    const q = `from=${encodeURIComponent(before)}&bucket=hour`;
    const byModel = (await exp(`${q}&by=connection`)).items;
    expect(byModel).toHaveLength(1);
    expect(byModel[0]).toMatchObject({ groupId: "helper-model", runs: 0, inputTokens: 80, outputTokens: 20, estimatedCost: 0, costPartial: true });
    // Not tied to an assistant: a row without a group; the organisation's total includes it.
    expect((await exp(`${q}&by=assistant`)).items.map((r) => [r.groupId, r.inputTokens, r.conversations])).toEqual([[null, 80, 0]]);
    expect((await exp(`${q}&by=organisation`)).items.map((r) => [r.groupId, r.inputTokens, r.outputTokens])).toEqual([[tenants.a, 80, 20]]);
  });

  it("is statistics: a viewer may export, an agent may not", async () => {
    expect((await request(tokens.viewer!, "/usage/export?from=2026-10-24")).status).toBe(200);
    const denied = await request(tokens.agent!, "/usage/export?from=2026-10-24");
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.details).toMatchObject({ permission: "analytics:read", role: "agent" });
  });
});
