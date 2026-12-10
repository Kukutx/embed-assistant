/**
 * Functions that also run in a transaction they are given (plan row 51, before the import of a configuration): each
 * writes with the caller's handle, so its writes roll back with the caller's transaction, and its rules still hold
 * inside it. Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { randomBytes } from "node:crypto";
import { ActionInput, ApiSourceConfig, AssistantInput, EvalCaseInput, KnowledgeSourceInput, KnowledgeSourcePatch, McpServerInput, PlaybookInput } from "@m-ai-a/protocol";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAction, updateAction } from "../src/actions/actions.js";
import { assertWidgetAssistant, validateAssistantRefs } from "../src/assistants/refs.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createAssistant, createSource, createTenant, deleteDocument, getSource, updateSource, type SourceRow } from "../src/db/store.js";
import { addCases, createSuite, MAX_CASES_PER_SUITE } from "../src/evals/evals.js";
import { deleteAnswer, deleteSourceDocument, importAnswers, prepareAnswers, saveAnswer, writeAnswers } from "../src/knowledge/answers.js";
import { questionLines } from "../src/knowledge/answerText.js";
import { storedSettings } from "../src/knowledge/connectors/jsonApi.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { enqueueJob } from "../src/knowledge/jobs.js";
import { createSourceChecked, updateSourceChecked } from "../src/knowledge/sources.js";
import { createLogger } from "../src/lib/log.js";
import { createMcpServer, updateMcpServer } from "../src/mcp/servers.js";
import type { ModelRegistry } from "../src/models/registry.js";
import { createPlaybook, getPlaybook, updatePlaybook } from "../src/playbooks/playbooks.js";
import * as olderAnswers from "./fixtures/answers-1.0.43.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");
const KEY = randomBytes(32);
const apiInput = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "page" as const, size: 2 } };
const api = ApiSourceConfig.parse(apiInput);

class Rollback extends Error {}

describe.skipIf(!DB)("functions that run in the caller's transaction (postgres)", () => {
  let sql: Sql;
  let tenantId: string;
  const deps = () => ({ sql, log, embeddings: null, allowPrivate: true });

  /**
   * Whether the row was last written by the transaction itself, not by a savepoint inside it: an import that changes
   * hundreds of objects would otherwise open a subtransaction for each (Postgres keeps 64 per session in memory).
   */
  const writtenByTop = async (tx: import("postgres").TransactionSql<{}>, table: string, id: string) =>
    (await tx<{ same: boolean }[]>`SELECT xmin = pg_current_xact_id()::xid AS same FROM ${tx(table)} WHERE id = ${id}`)[0]?.same;

  /** Runs `fn` in a transaction that is then rolled back, and returns what it returned. */
  async function rolledBack<T>(fn: (tx: import("postgres").TransactionSql<{}>) => Promise<T>): Promise<T> {
    let out!: T;
    await sql
      .begin(async (tx) => {
        out = await fn(tx);
        throw new Rollback();
      })
      .catch((err: unknown) => {
        if (!(err instanceof Rollback)) throw err;
      });
    return out;
  }

  /** Runs `fn` in a transaction and keeps it open, with the locks it took, until `release()`. */
  function holding(fn: (tx: import("postgres").TransactionSql<{}>) => Promise<unknown>) {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let ran!: () => void;
    const ready = new Promise<void>((r) => (ran = r));
    const done = sql.begin(async (tx) => {
      await fn(tx);
      ran();
      await released;
    });
    return { ready: Promise.race([ready, done]), release, done };
  }

  /** Whether `p` comes to wait for a lock before it settles: more than `already` sessions of this test's database wait. */
  async function waitsForLock(p: Promise<unknown>, ms = 3000, already = 0): Promise<boolean> {
    let settled = false;
    p.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (const until = Date.now() + ms; Date.now() < until; ) {
      if (settled) return false;
      const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (r!.n > already) return true;
      await new Promise((ok) => setTimeout(ok, 10));
    }
    return false;
  }

  /** Whether `p` comes to wait for a source's answers lock: `n` such waits in all, before it settles. */
  async function waitsForAnswersLock(p: Promise<unknown>, n: number, ms = 3000): Promise<boolean> {
    let settled = false;
    p.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (const until = Date.now() + ms; Date.now() < until; ) {
      if (settled) return false;
      const [r] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      if (r!.n >= n) return true;
      await new Promise((ok) => setTimeout(ok, 10));
    }
    return false;
  }

  /** Every answer of the source agrees with the text its document is indexed with, and no document is left without its answer. */
  async function expectAgree(sourceId: string) {
    const answers = await sql<{ answer: string; content: string | null }[]>`
      SELECT a.answer, (SELECT string_agg(c.content, ' ' ORDER BY c.ord) FROM chunks c WHERE c.document_id = a.document_id) AS content
      FROM verified_answers a WHERE a.source_id = ${sourceId}`;
    for (const a of answers) expect(a.content ?? "", `the answer "${a.answer}" and its indexed text`).toContain(a.answer);
    const [docs] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM documents WHERE source_id = ${sourceId}`;
    expect(docs!.n, "documents of the source").toBe(answers.length);
  }

  beforeAll(async () => {
    sql = createSql(DB!, 6);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Comune");
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  describe("updateSource", () => {
    it("writes with the caller's transaction, under its rules, and rolls back with it", async () => {
      const src = await createSource(sql, tenantId, {
        name: "Servizi", type: "api", url: "https://api.example/items", access: ["public"], maxPages: 10,
        config: storedSettings(api, ["Authorization"]), secretHeadersEnc: "sealed",
      });
      await upsertDocument(deps(), src, { externalId: "a", title: "Orari", url: null, content: "Lo sportello apre alle nove." });
      const inside = await rolledBack(async (tx) => {
        const row = await updateSource(tx, tenantId, src.id, { name: "Moved", url: "https://other.example/items", access: ["staff"] });
        const chunks = await tx<{ access: string[] }[]>`SELECT DISTINCT access FROM chunks WHERE source_id = ${src.id}`;
        return { row, chunks, top: await writtenByTop(tx, "knowledge_sources", src.id) };
      });
      expect(inside.top, "written in the caller's transaction itself").toBe(true);
      // Its rules inside: another origin drops the stored headers, a new access tags the stored passages again.
      expect(inside.row).toMatchObject({ name: "Moved", url: "https://other.example/items", access: ["staff"], secret_headers_enc: null });
      expect((inside.row!.config as { headerNames: string[] }).headerNames).toEqual([]);
      expect(inside.chunks).toEqual([{ access: ["staff"] }]);
      // Nothing of it outlives the caller's rollback.
      expect(await getSource(sql, tenantId, src.id)).toMatchObject({ name: "Servizi", url: "https://api.example/items", access: ["public"], secret_headers_enc: "sealed" });
      expect(await sql`SELECT DISTINCT access FROM chunks WHERE source_id = ${src.id}`).toEqual([{ access: ["public"] }]);
    });
  });

  describe("the rules of creating and changing a source", () => {
    const admin = () => ({ tenantId, role: "admin" as const, secretsKey: KEY });
    const editor = () => ({ ...admin(), role: "editor" as const });
    const named = (tx: Sql | import("postgres").TransactionSql<{}>, name: string) => tx<SourceRow[]>`SELECT * FROM knowledge_sources WHERE tenant_id = ${tenantId} AND name = ${name}`;
    const withHeaders = { ...apiInput, headers: { Authorization: "Bearer marker-key" } };

    it("creates in the caller's transaction, under the API's rules, and rolls back with it", async () => {
      const inside = await rolledBack(async (tx) => {
        const feed = await createSourceChecked(tx, admin(), KnowledgeSourceInput.parse({ name: "Più cercati", type: "suggestions", url: "https://www.example.org/feed" }));
        const api = await createSourceChecked(tx, admin(), KnowledgeSourceInput.parse({ name: "Servizi", type: "api", url: "https://api.example/items", config: withHeaders }));
        // Refused inside as through the API: a source that keeps request headers, for a role without config:write; a feed read too seldom.
        const editorApi = await createSourceChecked(tx, editor(), KnowledgeSourceInput.parse({ name: "Altro", type: "api", url: "https://api.example/x", config: apiInput })).catch((e: unknown) => e);
        const seldom = await createSourceChecked(tx, admin(), KnowledgeSourceInput.parse({ name: "Rara", type: "suggestions", url: "https://www.example.org/f2", syncIntervalHours: 720 })).catch((e: unknown) => e);
        return { feed: (await named(tx, "Più cercati"))[0], api: (await named(tx, "Servizi"))[0], ids: [feed.id, api.id], editorApi, seldom };
      });
      // A feed read every day by default, its settings without header values; an api source's headers sealed, their names kept.
      expect(inside.feed).toMatchObject({ type: "suggestions", sync_interval_hours: 24, secret_headers_enc: null });
      expect(inside.feed!.config).toMatchObject({ itemsPath: expect.any(String), headerNames: [] });
      expect(inside.api!.config).toMatchObject({ itemsPath: "data", headerNames: ["Authorization"] });
      expect(JSON.stringify(inside.api!.config)).not.toContain("marker-key");
      expect(inside.api!.secret_headers_enc).toBeTruthy();
      expect(inside.api!.secret_headers_enc).not.toContain("marker-key");
      expect(inside.editorApi).toMatchObject({ code: "forbidden" });
      expect(inside.seldom).toMatchObject({ code: "bad_request", details: { reason: "feed_interval_too_long" } });
      // Rolled back with the caller's transaction.
      expect(await sql`SELECT id FROM knowledge_sources WHERE id = ANY(${inside.ids})`).toEqual([]);
    });

    it("changes in the caller's transaction, under the API's rules, and rolls back with it", async () => {
      const api = await createSourceChecked(sql, admin(), KnowledgeSourceInput.parse({ name: "Catalogo", type: "api", url: "https://api.example/catalog", config: withHeaders }));
      const feed = await createSourceChecked(sql, admin(), KnowledgeSourceInput.parse({ name: "Ricerche", type: "suggestions", url: "https://www.example.org/feed", feed: { headers: { "X-Key": "marker-feed" } } }));
      const inside = await rolledBack(async (tx) => {
        // New settings without headers: the stored headers and their names stay, for an api source and for a feed.
        const kept = await updateSourceChecked(tx, admin(), api.id, KnowledgeSourcePatch.parse({ name: "Catalogo nuovo", config: { ...apiInput, itemsPath: "items" } }));
        const feedKept = await updateSourceChecked(tx, admin(), feed.id, KnowledgeSourcePatch.parse({ feed: { itemsPath: "data.items" } }));
        const editorApi = await updateSourceChecked(tx, editor(), api.id, KnowledgeSourcePatch.parse({ name: "Mio" })).catch((e: unknown) => e);
        const seldom = await updateSourceChecked(tx, admin(), feed.id, KnowledgeSourcePatch.parse({ syncIntervalHours: 720 })).catch((e: unknown) => e);
        const none = await updateSourceChecked(tx, admin(), "src_missing", KnowledgeSourcePatch.parse({ name: "X" }));
        return { kept, feedKept, editorApi, seldom, none, top: await writtenByTop(tx, "knowledge_sources", api.id) };
      });
      expect(inside.kept!.before.name).toBe("Catalogo");
      expect(inside.kept!.source).toMatchObject({ name: "Catalogo nuovo", secret_headers_enc: api.secret_headers_enc });
      expect(inside.kept!.source.config).toMatchObject({ itemsPath: "items", headerNames: ["Authorization"] });
      expect(feed.secret_headers_enc).toBeTruthy();
      expect(inside.feedKept!.source).toMatchObject({ secret_headers_enc: feed.secret_headers_enc, config: { itemsPath: "data.items", headerNames: ["X-Key"] } });
      expect(inside.top).toBe(true);
      expect(inside.editorApi).toMatchObject({ code: "forbidden" });
      expect(inside.seldom).toMatchObject({ code: "bad_request", details: { reason: "feed_interval_too_long" } });
      expect(inside.none).toBeNull();
      expect(await getSource(sql, tenantId, api.id)).toMatchObject({ name: "Catalogo", config: { itemsPath: "data" } });
    });
  });

  describe("writing answers", () => {
    const answersSource = (name: string) => createSource(sql, tenantId, { name, type: "answers", url: null, access: ["public"], maxPages: 10 });
    const rows = (pairs: [string, string][]) => pairs.map(([q, answer]) => ({ lines: questionLines(q), answer }));
    /** Each answer with the text its document is indexed with. */
    const indexed = (tx: Sql | import("postgres").TransactionSql<{}>, sourceId: string) =>
      tx<{ id: string; question: string; answer: string; content: string }[]>`
        SELECT a.id, a.question, a.answer, string_agg(c.content, ' ' ORDER BY c.ord) AS content
        FROM verified_answers a JOIN chunks c ON c.document_id = a.document_id
        WHERE a.source_id = ${sourceId} GROUP BY a.id ORDER BY a.question`;

    it("writes prepared rows in the caller's transaction with one lock, by the import's rules, and rolls back with it", async () => {
      const src = await answersSource("Domande frequenti");
      const known = rows([["Opening hours?", "From 9 to 12."], ["Where to park?", "Behind the town hall."], ["Lost card?", "Call the office."]]);
      await importAnswers(deps(), src, known, "staff");
      const before = await indexed(sql, src.id);
      // Existing answers matched by the first question line in any case and spacing; a question twice in one batch is one answer.
      const batch = rows([["opening  HOURS?", "From 8 to 13."], ["where to park?\nParking?", "Behind the town hall."], ["Lost card?", "Call the office."], ["Tax?", "Pay online."], ["tax?", "Pay online or at the desk."]]);
      const prepared = await prepareAnswers(deps(), src, batch);
      const inside = await rolledBack(async (tx) => {
        const counts = await writeAnswers(deps(), tx, src, batch, prepared, "import");
        const [locks] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'`;
        return { counts, locks: locks!.n, answers: await indexed(tx, src.id), top: await writtenByTop(tx, "verified_answers", before[0]!.id) };
      });
      expect(inside.counts).toEqual({ created: 1, updated: 3, unchanged: 1, vectorDim: null });
      // One lock for the source, whatever the number of answers it replaces.
      expect(inside.locks).toBe(1);
      expect(inside.top).toBe(true);
      expect(inside.answers.map((a) => a.question).sort()).toEqual(["Lost card?", "opening  HOURS?", "tax?", "where to park?\nParking?"].sort());
      // The same answers kept their ids, and each answer agrees with its indexed text.
      expect(inside.answers.filter((a) => before.some((b) => b.id === a.id))).toHaveLength(3);
      for (const a of inside.answers) expect(a.content).toContain(a.answer);
      // Nothing of it outlives the caller's rollback: rows, documents and passages as they were.
      expect(await indexed(sql, src.id)).toEqual(before);
      expect(await sql`SELECT 1 FROM documents WHERE source_id = ${src.id} AND title IN ('Tax?', 'tax?')`).toEqual([]);
    });

    it("replaces what an earlier line of the batch wrote when an existing question comes twice", async () => {
      const src = await answersSource("Due volte");
      await importAnswers(deps(), src, rows([["Opening hours?", "From 9 to 12."]]), "staff");
      const [x] = await sql<{ id: string; updated_at: Date }[]>`SELECT id, updated_at FROM verified_answers WHERE source_id = ${src.id}`;
      // The second line is the answer as stored before the batch: against what the first line wrote, it is a change.
      const counts = await importAnswers(deps(), src, rows([["Opening hours?", "From 8 to 13."], ["Opening hours?", "From 9 to 12."]]), "import");
      expect(counts).toEqual({ created: 0, updated: 2, unchanged: 0 });
      const [after] = await sql<{ id: string; answer: string; updated_at: Date }[]>`SELECT id, answer, updated_at FROM verified_answers WHERE source_id = ${src.id}`;
      expect(after).toMatchObject({ id: x!.id, answer: "From 9 to 12." });
      expect(after!.updated_at.getTime()).toBeGreaterThan(x!.updated_at.getTime());
      expect((await indexed(sql, src.id))[0]!.content).toContain("From 9 to 12.");
    });

    it("makes single saves and deletes of the source's answers wait for it before they write, and keeps all whole", async () => {
      const src = await answersSource("Sportello");
      await importAnswers(deps(), src, rows([["Opening hours?", "From 9 to 12."], ["Where to park?", "Behind the town hall."]]), "staff");
      const [hours, park] = await indexed(sql, src.id);
      const batch = rows([["Tax?", "Pay online."]]);
      const prepared = await prepareAnswers(deps(), src, batch);
      const importing = holding((tx) => writeAnswers(deps(), tx, src, batch, prepared, "import"));
      let save: Promise<unknown> | undefined;
      let del: Promise<unknown> | undefined;
      try {
        await importing.ready;
        // Each waits for the source's answers lock, before it writes the answer or its document.
        save = saveAnswer(deps(), src, { id: hours!.id, question: "Opening hours?", answer: "From 8 to 13." }, "staff");
        expect(await waitsForAnswersLock(save, 1), "the single save waits for the write of many").toBe(true);
        del = deleteAnswer(deps(), tenantId, src.id, park!.id);
        expect(await waitsForAnswersLock(del, 2), "the single delete waits for the write of many").toBe(true);
      } finally {
        importing.release();
        await Promise.allSettled([importing.done, save, del]);
      }
      await importing.done;
      await save;
      expect(await del).toBe(true);
      const after = await indexed(sql, src.id);
      expect(after.map((a) => [a.question, a.answer])).toEqual([["Opening hours?", "From 8 to 13."], ["Tax?", "Pay online."]]);
      await expectAgree(src.id);
    });
  });

  describe("answers written next to an import, also by an older instance during a rolling update", () => {
    const GATE = 5353;
    /** Writes of an older instance (1.0.43): held after each statement on answers or a deleted document while the gate is shut. */
    let older: Sql;
    /**
     * A connection held before its first document write while the gate is shut: an import's (its answers read and
     * locked), or a single save's (its locks taken).
     */
    let importer: Sql;
    const olderDeps = () => ({ sql: older, log, embeddings: null, allowPrivate: true });
    const answersSource = (name: string) => createSource(sql, tenantId, { name, type: "answers", url: null, access: ["public"], maxPages: 10 });
    const rows = (pairs: [string, string][]) => pairs.map(([q, answer]) => ({ lines: questionLines(q), answer }));
    /** A source with one answer, and that answer. */
    async function seeded(name: string) {
      const src = await answersSource(name);
      await importAnswers(deps(), src, rows([["Opening hours?", "From 9 to 12."]]), "staff");
      const [x] = await sql<{ id: string; document_id: string }[]>`SELECT id, document_id FROM verified_answers WHERE source_id = ${src.id}`;
      return { src, x: x! };
    }
    const shutGate = () => holding((tx) => tx`SELECT pg_advisory_xact_lock(${GATE})`);
    async function atGate() {
      for (let i = 0; !(await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = ${GATE} AND NOT granted`).length; i++) {
        if (i > 300) throw new Error("nothing reached the gate");
        await new Promise((ok) => setTimeout(ok, 10));
      }
    }
    const outcomes = async (ps: (Promise<unknown> | undefined)[]) =>
      (await Promise.allSettled(ps)).map((r) => (r.status === "fulfilled" ? "ok" : String((r.reason as Error).message)));
    const answersOf = async (sourceId: string) =>
      (await sql<{ question: string; answer: string }[]>`SELECT question, answer FROM verified_answers WHERE source_id = ${sourceId} ORDER BY question`).map((a) => [a.question, a.answer]);

    beforeAll(async () => {
      const as = (name: string) => postgres(DB!, { max: 3, onnotice: () => {}, transform: { undefined: null }, infer: true, connection: { application_name: name } }) as unknown as Sql;
      older = as("r51-older");
      importer = as("r51-import");
      await sql.unsafe(`CREATE FUNCTION r51_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF current_setting('application_name') = TG_ARGV[0] THEN PERFORM pg_advisory_xact_lock_shared(${GATE}); END IF; RETURN NULL; END $$`);
      await sql.unsafe(`CREATE TRIGGER r51_older_answers AFTER INSERT OR UPDATE OR DELETE ON verified_answers FOR EACH STATEMENT EXECUTE FUNCTION r51_hold('r51-older')`);
      await sql.unsafe(`CREATE TRIGGER r51_older_documents AFTER DELETE ON documents FOR EACH STATEMENT EXECUTE FUNCTION r51_hold('r51-older')`);
      await sql.unsafe(`CREATE TRIGGER r51_import_documents BEFORE INSERT OR UPDATE ON documents FOR EACH STATEMENT EXECUTE FUNCTION r51_hold('r51-import')`);
    });

    afterAll(async () => {
      await older?.end({ timeout: 5 });
      await importer?.end({ timeout: 5 });
    });

    it("an import waits for an older instance's save held before commit, and the answer agrees with its text", async () => {
      const { src, x } = await seeded("Più tardi");
      const gate = shutGate();
      await gate.ready;
      let save: Promise<unknown> | undefined;
      let imp: Promise<unknown> | undefined;
      try {
        save = olderAnswers.saveAnswer(olderDeps(), src, { id: x.id, question: "Opening hours?", answer: "From 8 to 13." }, "older");
        await atGate();
        // The file has the answer as it was stored.
        imp = importAnswers(deps(), src, rows([["Opening hours?", "From 9 to 12."]]), "import");
        expect(await waitsForLock(imp, 3000, 1), "the import waits for the older save").toBe(true);
      } finally {
        gate.release();
      }
      expect(await outcomes([gate.done, save, imp])).toEqual(["ok", "ok", "ok"]);
      expect(await answersOf(src.id)).toEqual([["Opening hours?", "From 9 to 12."]]);
      await expectAgree(src.id);
    });

    it("an import waits for an older instance's delete held before commit, without a deadlock", async () => {
      const { src, x } = await seeded("Uffici");
      const gate = shutGate();
      await gate.ready;
      let del: Promise<unknown> | undefined;
      let imp: Promise<unknown> | undefined;
      try {
        del = olderAnswers.deleteAnswer(olderDeps(), tenantId, src.id, x.id);
        await atGate();
        imp = importAnswers(deps(), src, rows([["Opening hours?", "From 9 to 12."]]), "import");
        expect(await waitsForLock(imp, 3000, 1), "the import waits for the older delete").toBe(true);
      } finally {
        gate.release();
      }
      expect(await outcomes([gate.done, del, imp])).toEqual(["ok", "ok", "ok"]);
      // Deleted first, then added again by the import.
      expect(await answersOf(src.id)).toEqual([["Opening hours?", "From 9 to 12."]]);
      await expectAgree(src.id);
    });

    it("an import waits for an older instance's delete from the documents list, which takes no answer lock", async () => {
      const { src, x } = await seeded("Documenti");
      const gate = shutGate();
      await gate.ready;
      let del: Promise<unknown> | undefined;
      let imp: Promise<unknown> | undefined;
      try {
        del = deleteDocument(older, tenantId, src.id, x.document_id);
        await atGate();
        imp = importAnswers(deps(), src, rows([["Opening hours?", "From 9 to 12."]]), "import");
        expect(await waitsForLock(imp, 3000, 1), "the import waits for the delete").toBe(true);
      } finally {
        gate.release();
      }
      expect(await outcomes([gate.done, del, imp])).toEqual(["ok", "ok", "ok"]);
      expect(await answersOf(src.id)).toEqual([["Opening hours?", "From 9 to 12."]]);
      await expectAgree(src.id);
    });

    it("an older instance's save and delete that come while an import holds the answers wait for it", async () => {
      const { src, x } = await seeded("Prima l'import");
      await importAnswers(deps(), src, rows([["Where to park?", "Behind the town hall."]]), "staff");
      const [park] = await sql<{ id: string }[]>`SELECT id FROM verified_answers WHERE source_id = ${src.id} AND question = 'Where to park?'`;
      const batch = rows([["Opening hours?", "From 10 to 11."], ["Tax?", "Pay online."]]);
      const prepared = await prepareAnswers(deps(), src, batch);
      const importing = holding((tx) => writeAnswers(deps(), tx, src, batch, prepared, "import"));
      let save: Promise<unknown> | undefined;
      let del: Promise<unknown> | undefined;
      try {
        await importing.ready;
        save = olderAnswers.saveAnswer(olderDeps(), src, { id: x.id, question: "Opening hours?", answer: "From 8 to 13." }, "older");
        expect(await waitsForLock(save, 3000), "the older save waits for the import").toBe(true);
        del = olderAnswers.deleteAnswer(olderDeps(), tenantId, src.id, park!.id);
        expect(await waitsForLock(del, 3000, 1), "the older delete waits for the import").toBe(true);
      } finally {
        importing.release();
      }
      expect(await outcomes([importing.done, save, del])).toEqual(["ok", "ok", "ok"]);
      // The older save came last.
      expect(await answersOf(src.id)).toEqual([["Opening hours?", "From 8 to 13."], ["Tax?", "Pay online."]]);
      await expectAgree(src.id);
    });

    it("an older instance's save that writes the document between an import's read and its writes: one of the two fails, the answer never differs from its text", async () => {
      const { src, x } = await seeded("In mezzo");
      const gate = shutGate();
      await gate.ready;
      let save: Promise<unknown> | undefined;
      let imp: Promise<unknown> | undefined;
      try {
        // The import has read and locked the answers, and waits before its first document write.
        imp = importAnswers({ ...deps(), sql: importer }, src, rows([["Opening hours?", "From 9 to 12."]]), "import");
        await atGate();
        // The older save writes the answer's document, then waits for the answer the import holds.
        save = olderAnswers.saveAnswer(olderDeps(), src, { id: x.id, question: "Opening hours?", answer: "From 8 to 13." }, "older");
        expect(await waitsForLock(save, 3000, 1), "the older save waits for the import").toBe(true);
      } finally {
        gate.release();
      }
      const [, ...two] = await outcomes([gate.done, imp, save]);
      // Postgres stops one of the two (a deadlock); the other completes.
      expect(two.filter((o) => o === "ok")).toHaveLength(1);
      expect(two.find((o) => o !== "ok")).toMatch(/deadlock/);
      expect(await answersOf(src.id)).toHaveLength(1);
      await expectAgree(src.id);
    });

    it("this version's save that comes between an import's read and its writes waits for it, and both complete", async () => {
      const { src, x } = await seeded("Stessa versione");
      const gate = shutGate();
      await gate.ready;
      let save: Promise<unknown> | undefined;
      let imp: Promise<unknown> | undefined;
      try {
        imp = importAnswers({ ...deps(), sql: importer }, src, rows([["Opening hours?", "From 9 to 12."], ["Tax?", "Pay online."]]), "import");
        await atGate();
        save = saveAnswer(deps(), src, { id: x.id, question: "Opening hours?", answer: "From 8 to 13." }, "staff");
        expect(await waitsForLock(save, 3000, 1), "the save waits for the import").toBe(true);
      } finally {
        gate.release();
      }
      expect(await outcomes([gate.done, imp, save])).toEqual(["ok", "ok", "ok"]);
      expect(await answersOf(src.id)).toEqual([["Opening hours?", "From 8 to 13."], ["Tax?", "Pay online."]]);
      await expectAgree(src.id);
    });
    for (const by of ["id", "externalId"] as const) {
      it(`a delete from the documents list (by ${by}) that comes between an import's read and its writes waits for it, without a deadlock`, async () => {
        const { src, x } = await seeded(`Elenco per ${by}`);
        const gate = shutGate();
        await gate.ready;
        let imp: Promise<unknown> | undefined;
        let del: Promise<boolean> | undefined;
        try {
          // The import has read and locked the answers, and waits before its first document write.
          imp = importAnswers({ ...deps(), sql: importer }, src, rows([["Opening hours?", "From 10 to 11."]]), "import");
          await atGate();
          // The document of the answer the import holds: the delete waits for the import before it locks the document.
          del = deleteSourceDocument(deps(), src, by === "id" ? { id: x.document_id } : { externalId: `answer:${x.id}` });
          expect(await waitsForAnswersLock(del, 2), "the delete waits for the import").toBe(true);
        } finally {
          gate.release();
        }
        expect(await outcomes([gate.done, imp, del])).toEqual(["ok", "ok", "ok"]);
        expect(await del).toBe(true);
        // Changed by the import, then deleted with its document.
        expect(await answersOf(src.id)).toEqual([]);
        await expectAgree(src.id);
      });

      it(`two deletes of one answer at once, from the answers list and from the documents list (by ${by}), end without a deadlock`, async () => {
        const { src, x } = await seeded(`Due cancellazioni per ${by}`);
        const gate = shutGate();
        await gate.ready;
        let first: Promise<boolean> | undefined;
        let second: Promise<boolean> | undefined;
        try {
          // This version's delete from the answers list (on the connection the gate holds): the answer row is
          // deleted, its document not yet.
          first = deleteAnswer({ ...deps(), sql: older }, tenantId, src.id, x.id);
          await atGate();
          // The same answer deleted from the documents list meanwhile: it waits for the first before it deletes anything.
          second = deleteSourceDocument(deps(), src, by === "id" ? { id: x.document_id } : { externalId: `answer:${x.id}` });
          expect(await waitsForLock(second, 3000, 1), "the second delete waits for the first").toBe(true);
        } finally {
          gate.release();
        }
        expect(await outcomes([gate.done, first, second])).toEqual(["ok", "ok", "ok"]);
        expect([await first, await second]).toEqual([true, false]);
        expect(await answersOf(src.id)).toEqual([]);
        await expectAgree(src.id);
      });
    }

    it("this version's save that comes while an older instance's import holds the source waits for it before it takes its answer's lock", async () => {
      const { src, x } = await seeded("Import precedente");
      const gate = shutGate();
      await gate.ready;
      let imp: Promise<unknown> | undefined;
      let save: Promise<unknown> | undefined;
      try {
        // The older import holds the source's answers lock and waits after adding its first row; it takes the lock of
        // the existing answer next.
        imp = olderAnswers.importAnswers(olderDeps(), src, rows([["Tax?", "Pay online."], ["Opening hours?", "From 10 to 11."]]), "older");
        await atGate();
        save = saveAnswer(deps(), src, { id: x.id, question: "Opening hours?", answer: "From 8 to 13." }, "staff");
        expect(await waitsForAnswersLock(save, 2), "the save waits for the older import").toBe(true);
      } finally {
        gate.release();
      }
      expect(await outcomes([gate.done, imp, save])).toEqual(["ok", "ok", "ok"]);
      // The save came last.
      expect(await answersOf(src.id)).toEqual([["Opening hours?", "From 8 to 13."], ["Tax?", "Pay online."]]);
      await expectAgree(src.id);
    });

    it("an import that comes while this version's save is under way waits for it before it locks any answer, and both complete", async () => {
      const { src, x } = await seeded("Salvataggio in corso");
      const gate = shutGate();
      await gate.ready;
      let save: Promise<unknown> | undefined;
      let imp: Promise<unknown> | undefined;
      try {
        // The save holds the source's answers lock shared and its answer's lock, and waits before its document write.
        save = saveAnswer({ ...deps(), sql: importer }, src, { id: x.id, question: "Opening hours?", answer: "From 8 to 13." }, "staff");
        await atGate();
        imp = importAnswers(deps(), src, rows([["Opening hours?", "From 10 to 11."], ["Tax?", "Pay online."]]), "import");
        expect(await waitsForAnswersLock(imp, 2), "the import waits for the save").toBe(true);
      } finally {
        gate.release();
      }
      expect(await outcomes([gate.done, save, imp])).toEqual(["ok", "ok", "ok"]);
      // The import came last.
      expect(await answersOf(src.id)).toEqual([["Opening hours?", "From 10 to 11."], ["Tax?", "Pay online."]]);
      await expectAgree(src.id);
    });
  });

  describe("addCases", () => {
    const cases = (n: number, from = 0) => Array.from({ length: n }, (_, i) => EvalCaseInput.parse({ question: `Question ${from + i}?` }));

    it("adds in the caller's transaction, counting the cases it added there against the limit, and rolls back with it", async () => {
      const a = await createAssistant(sql, tenantId, AssistantInput.parse({ name: "Valutato" }));
      const suite = await createSuite(sql, tenantId, { name: "Domande", description: "", assistantId: a.id });
      await addCases(sql, suite, cases(250));
      const inside = await rolledBack(async (tx) => {
        const added = await addCases(tx, suite, cases(200, 250));
        // 450 in the suite now, 200 of them only in this transaction: 60 more are too many.
        const refused = await addCases(tx, suite, cases(60, 450)).catch((e: unknown) => e);
        const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM eval_cases WHERE suite_id = ${suite.id}`;
        return { added: added.length, refused, n: n!.n, top: await writtenByTop(tx, "eval_cases", added[0]!.id) };
      });
      expect(inside).toMatchObject({ added: 200, n: 450, top: true });
      expect(inside.refused).toMatchObject({ code: "bad_request", message: `a suite holds at most ${MAX_CASES_PER_SUITE} cases (it has 450)` });
      expect((await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM eval_cases WHERE suite_id = ${suite.id}`)[0]!.n).toBe(250);
    });
  });

  describe("reference checks", () => {
    /** One model alias, `standard`. */
    const models = { forTenant: () => ({ hasAlias: (a: string) => a === "standard", describe: () => [{ alias: "standard" }] }) } as unknown as ModelRegistry;
    const outcome = (p: Promise<void>) => p.then(() => "ok" as const, (err: unknown) => err);

    it("an assistant's: sees what the caller's transaction created, and still refuses what is wrong in it", async () => {
      const r = await rolledBack(async (tx) => {
        const src = await createSource(tx, tenantId, { name: "Nuova", type: "manual", url: null, access: ["public"], maxPages: 10 });
        const feed = await createSource(tx, tenantId, { name: "Novità", type: "suggestions", url: "https://www.example.org/feed", access: ["public"], maxPages: 10 });
        const pb = await createPlaybook(tx, tenantId, PlaybookInput.parse({ name: "cambio_residenza", title: "Cambio di residenza", description: "Chi cambia residenza.", instructions: "Chiedi il comune." }));
        const action = await createAction(tx, KEY, tenantId, ActionInput.parse({ name: "stato_pratica", title: "Stato pratica", description: "Lo stato di una pratica.", url: "https://api.example.com/stato" }));
        const mcp = await createMcpServer(tx, KEY, tenantId, McpServerInput.parse({ name: "documenti", title: "Documenti", url: "https://mcp.example.com/mcp" }));
        const all = { modelAlias: "standard", sourceIds: [src.id], playbookIds: [pb.id], actionIds: [action.id], mcpServerIds: [mcp.id], suggestionSources: { feedSourceId: feed.id } };
        return {
          inside: await outcome(validateAssistantRefs(tx, models, tenantId, all)),
          // Read outside the transaction, the same references do not exist yet.
          outside: await outcome(validateAssistantRefs(sql, models, tenantId, { sourceIds: [src.id] })),
          feedAsKnowledge: await outcome(validateAssistantRefs(tx, models, tenantId, { sourceIds: [src.id, feed.id] })),
          unknown: await outcome(validateAssistantRefs(tx, models, tenantId, { actionIds: [action.id, "act_missing"] })),
          alias: await outcome(validateAssistantRefs(tx, models, tenantId, { modelAlias: "private-only" })),
        };
      });
      expect(r.inside).toBe("ok");
      expect(r.outside).toMatchObject({ code: "bad_request", message: "unknown knowledge sources" });
      expect(r.feedAsKnowledge).toMatchObject({ code: "bad_request", details: { reason: "feed_as_knowledge" } });
      expect(r.unknown).toMatchObject({ code: "bad_request", details: { missing: ["act_missing"] } });
      expect(r.alias).toMatchObject({ code: "bad_request", message: 'unknown model alias "private-only"' });
    });

    it("a widget's: sees the assistant the caller's transaction created", async () => {
      const r = await rolledBack(async (tx) => {
        const a = await createAssistant(tx, tenantId, AssistantInput.parse({ name: "Nuovo" }));
        return { inside: await outcome(assertWidgetAssistant(tx, tenantId, a.id)), outside: await outcome(assertWidgetAssistant(sql, tenantId, a.id)) };
      });
      expect(r.inside).toBe("ok");
      expect(r.outside).toMatchObject({ code: "bad_request", message: "unknown assistantId" });
    });
  });

  describe("playbooks and jobs", () => {
    const playbook = (name: string) => PlaybookInput.parse({ name, title: "Passi", description: "Quando serve.", instructions: "Segui i passi." });

    it("createPlaybook, updatePlaybook and enqueueJob write with the caller's transaction, names stay unique, and all roll back with it", async () => {
      const kept = await createPlaybook(sql, tenantId, playbook("rimborso"));
      const r = await rolledBack(async (tx) => {
        const pb = await createPlaybook(tx, tenantId, playbook("nuova_carta"));
        const updated = await updatePlaybook(tx, tenantId, kept.id, { title: "Rimborso TARI" });
        const job = await enqueueJob(tx, tenantId, "ingest_source", { sourceId: "src_new" });
        const top = [await writtenByTop(tx, "playbooks", pb.id), await writtenByTop(tx, "playbooks", kept.id), await writtenByTop(tx, "jobs", job)];
        // A second one with that name is refused. In a savepoint, so the transaction goes on; last, as postgres.js
        // leaves the savepoint open after rolling back to it.
        const taken = await tx.savepoint((sp) => createPlaybook(sp, tenantId, playbook("nuova_carta"))).catch((e: unknown) => e);
        return { pb, updated, taken, job, top };
      });
      expect(r.updated?.title).toBe("Rimborso TARI");
      expect(r.taken).toMatchObject({ code: "23505" });
      expect(r.top).toEqual([true, true, true]);
      expect(await getPlaybook(sql, tenantId, r.pb.id)).toBeNull();
      expect((await getPlaybook(sql, tenantId, kept.id))?.title).toBe("Passi");
      expect(await sql`SELECT 1 FROM jobs WHERE id = ${r.job}`).toEqual([]);
    });
  });

  describe("saves of actions, MCP servers and playbooks at the same time", () => {
    /** Connections whose UPDATE of these tables waits at a gate (lock 5151) after its read: a save caught midway. */
    let midway: Sql;
    const GATE = 5151;
    type Row = { id: string; title: string; enabled: boolean };
    const kinds: Record<string, { create: (name: string) => Promise<Row>; update: (db: Sql | import("postgres").TransactionSql<{}>, id: string, p: { title?: string; enabled?: boolean }) => Promise<unknown>; table: string; column: string }> = {
      "an action": {
        create: (name) => createAction(sql, KEY, tenantId, ActionInput.parse({ name, title: "Stato", description: "Lo stato di una pratica.", url: "https://api.example.com/stato" })),
        update: (db, id, p) => updateAction(db, KEY, tenantId, id, p),
        table: "actions",
        column: "action_id",
      },
      "an MCP server": {
        create: (name) => createMcpServer(sql, KEY, tenantId, McpServerInput.parse({ name, title: "Documenti", url: "https://mcp.example.com/mcp" })),
        update: (db, id, p) => updateMcpServer(db, KEY, tenantId, id, p),
        table: "mcp_servers",
        column: "mcp_server_id",
      },
      "a playbook": {
        create: (name) => createPlaybook(sql, tenantId, PlaybookInput.parse({ name, title: "Passi", description: "Quando serve.", instructions: "Segui i passi." })),
        update: (db, id, p) => updatePlaybook(db, tenantId, id, p),
        table: "playbooks",
        column: "playbook_id",
      },
    };
    let n = 0;

    beforeAll(async () => {
      midway = postgres(DB!, { max: 2, onnotice: () => {}, transform: { undefined: null }, infer: true, connection: { application_name: "r51-midway" } }) as unknown as Sql;
      // Before the statement, so before it locks any row.
      await sql.unsafe(`CREATE FUNCTION r51_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF current_setting('application_name') = 'r51-midway' THEN PERFORM pg_advisory_xact_lock_shared(${GATE}); END IF; RETURN NULL; END $$`);
      for (const { table: t } of Object.values(kinds)) await sql.unsafe(`CREATE TRIGGER r51_gate BEFORE UPDATE ON ${t} FOR EACH STATEMENT EXECUTE FUNCTION r51_gate()`);
      // Nothing refers to these rows by a foreign key yet; the import's links may. A table that does, for the test.
      await sql.unsafe(`CREATE TABLE r51_refs (id serial PRIMARY KEY, action_id text REFERENCES actions(id), mcp_server_id text REFERENCES mcp_servers(id), playbook_id text REFERENCES playbooks(id))`);
    });

    afterAll(async () => {
      await midway?.end({ timeout: 5 });
    });

    for (const kind of Object.keys(kinds)) {
      it(`keeps both changes of two saves of ${kind} at once`, async () => {
        const k = kinds[kind]!;
        const row = await k.create(`two_saves_${n++}`);
        // The gate is shut; the first save reads, then waits at it before it writes.
        const gate = holding((tx) => tx`SELECT pg_advisory_xact_lock(${GATE})`);
        await gate.ready;
        let first: Promise<unknown> | undefined;
        let second: Promise<unknown> | undefined;
        try {
          first = k.update(midway, row.id, { title: "Changed by the first" });
          for (let i = 0; !(await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = ${GATE} AND NOT granted`).length; i++) {
            if (i > 300) throw new Error("the first save never reached the gate");
            await new Promise((ok) => setTimeout(ok, 10));
          }
          // The second, from another tab, switches it off meanwhile: it waits for the first (or, without the lock, ends first).
          second = k.update(sql, row.id, { enabled: false });
          await waitsForLock(second, 1500, 1);
        } finally {
          gate.release();
          await Promise.allSettled([gate.done, first, second]);
        }
        await first;
        await second;
        const [now] = await sql<Row[]>`SELECT * FROM ${sql(k.table)} WHERE id = ${row.id}`;
        expect(now).toMatchObject({ title: "Changed by the first", enabled: false });
      });

      it(`lets a row that refers to ${kind} be inserted while a save of it waits to end`, async () => {
        const k = kinds[kind]!;
        const row = await k.create(`referred_${n++}`);
        const save = holding((tx) => k.update(tx, row.id, { title: "Saving" }));
        let insert: Promise<unknown> | undefined;
        try {
          await save.ready;
          insert = sql`INSERT INTO r51_refs ${sql({ [k.column]: row.id })}`;
          expect(await waitsForLock(insert, 2000), "the insert waits for the save to end").toBe(false);
        } finally {
          save.release();
          await Promise.allSettled([save.done, insert]);
        }
        await save.done;
      });
    }
  });
});
