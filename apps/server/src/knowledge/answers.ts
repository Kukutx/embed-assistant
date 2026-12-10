/**
 * Verified answers: questions with an answer the team checked. Each one is kept as a row (so it can
 * be edited and exported as written) and indexed as a document of its `answers` source, so the
 * normal hybrid search finds it; retrieval marks those passages as verified and the prompt tells
 * the model to follow them over other sources.
 */
import { VERIFIED_ANSWER_MAX, VERIFIED_QUESTION_MAX, type VerifiedAnswer, type VerifiedAnswerImportError } from "@m-ai-a/protocol";
import { deleteDocument, deleteDocumentByExternalId, type SourceRow } from "../db/store.js";
import { badRequest, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { iso } from "../lib/time.js";
import { indexedText, questionLines } from "./answerText.js";
import { currentDocumentHashes, documentHash, ensureVectorIndex, prepareDocument, upsertDocument, type IngestDeps, type PreparedDocument } from "./ingest.js";

type Tx = import("postgres").TransactionSql<{}>;

interface AnswerRow {
  id: string;
  source_id: string;
  document_id: string | null;
  question: string;
  answer: string;
  question_from_visitor: boolean;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const toAnswer = (r: AnswerRow): VerifiedAnswer => ({
  id: r.id,
  sourceId: r.source_id,
  question: r.question,
  answer: r.answer,
  documentId: r.document_id,
  questionFromVisitor: r.question_from_visitor,
  updatedBy: r.updated_by,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const key = (question: string) => (questionLines(question)[0] ?? "").toLowerCase().replace(/\s+/g, " ");

/** How a save marks the first question line as a visitor's words (1.0.43). */
export interface VisitorMark {
  /** Said by the caller. */
  questionFromVisitor?: boolean | undefined;
  /** The question was copied from what a visitor wrote. */
  fromVisitor?: boolean | undefined;
}

/**
 * Whether the first question line is still a visitor's words: as said, else kept while the first line is unchanged,
 * else whether this question was copied from a visitor.
 */
export function visitorWords(existing: Pick<AnswerRow, "question" | "question_from_visitor"> | undefined, firstLine: string, mark: VisitorMark): boolean {
  if (mark.questionFromVisitor !== undefined) return mark.questionFromVisitor;
  if (existing && questionLines(existing.question)[0] === firstLine) return existing.question_from_visitor;
  return mark.fromVisitor === true;
}

export async function listAnswers(deps: Pick<IngestDeps, "sql">, tenantId: string, sourceId: string): Promise<VerifiedAnswer[]> {
  const rows = await deps.sql<AnswerRow[]>`
    SELECT * FROM verified_answers WHERE tenant_id = ${tenantId} AND source_id = ${sourceId} ORDER BY updated_at DESC, id`;
  return rows.map(toAnswer);
}

/**
 * Add an answer, or replace the one with `id`. The row and its indexed document are written in one
 * transaction that holds the answer's lock (deleting takes it too), so concurrent saves and deletes
 * of one answer always leave the row and the indexed text in agreement, and its source's answers lock
 * shared, so it waits for a write of many (writeAnswers). An unchanged answer is a no-op that keeps
 * its date. Returns null when `id` names no answer of this source.
 */
export async function saveAnswer(
  deps: IngestDeps,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  input: { id?: string | undefined; question: string; answer: string } & VisitorMark,
  actor: string | null,
): Promise<{ answer: VerifiedAnswer; changed: boolean } | null> {
  const lines = questionLines(input.question);
  if (!lines.length) throw badRequest("the question is empty");
  const id = input.id ?? newId("ans");
  const answer = input.answer.trim();
  const [prepared] = await prepareAnswers(deps, source, [{ lines, answer }]);
  const saved = await deps.sql.begin(async (tx) => {
    await lockSourceAnswers(tx, source.id, "shared");
    await lockAnswer(tx, id);
    const access = await sourceAccess(tx, source);
    if (!access) return null;
    const [existing] = await tx<AnswerRow[]>`
      SELECT * FROM verified_answers WHERE tenant_id = ${source.tenant_id} AND source_id = ${source.id} AND id = ${id}`;
    if (input.id && !existing) return null;
    return writeAnswer(deps, tx, { ...source, access }, id, existing, lines, answer, actor, prepared, input);
  });
  if (!saved) return null;
  // The answer is committed and searchable either way; without the index, vector search is only slower.
  await ensureVectorIndex(deps.sql, saved.vectorDim, { log: deps.log }).catch((err) => deps.log.warn({ err }, "creating the vector index failed"));
  return { answer: toAnswer(saved.row), changed: saved.changed };
}

/**
 * The source's access groups, read in the transaction (FOR SHARE waits for a concurrent access
 * change), so the chunks get the groups that hold when they commit. Null when the source is gone.
 */
async function sourceAccess(tx: Tx, source: Pick<SourceRow, "id" | "tenant_id">): Promise<string[] | null> {
  const [current] = await tx<{ access: string[] }[]>`
    SELECT access FROM knowledge_sources WHERE tenant_id = ${source.tenant_id} AND id = ${source.id} FOR SHARE`;
  return current?.access ?? null;
}

/** The document an answer is indexed as. */
const answerDocument = (lines: string[], answer: string) => ({ title: lines[0]!, url: null, content: indexedText(lines, answer) });

/**
 * Chunks and vectors of answers whose indexed text is new, computed before the write transaction:
 * embedding calls take time, and the transaction holds locks. Undefined for text already indexed.
 */
export async function prepareAnswers(
  deps: IngestDeps,
  source: Pick<SourceRow, "id" | "tenant_id">,
  rows: { lines: string[]; answer: string }[],
): Promise<(PreparedDocument | undefined)[]> {
  const docs = rows.map((r) => ({ externalId: "answer", ...answerDocument(r.lines, r.answer) }));
  const indexed = await currentDocumentHashes(deps, source, docs.map(documentHash));
  const out: (PreparedDocument | undefined)[] = [];
  for (const d of docs) out.push(indexed.has(documentHash(d)) ? undefined : await prepareDocument(deps, d));
  return out;
}

/** Write one answer and its indexed document (the caller holds the answer's lock, or its source's answers lock alone). */
async function writeAnswer(
  deps: IngestDeps,
  tx: Tx,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  id: string,
  existing: AnswerRow | undefined,
  lines: string[],
  answer: string,
  actor: string | null,
  prepared?: PreparedDocument,
  mark: VisitorMark = {},
): Promise<{ row: AnswerRow; changed: boolean; vectorDim: number | null }> {
  const question = lines.join("\n");
  const fromVisitor = visitorWords(existing, lines[0]!, mark);
  const changed = !existing || existing.question !== question || existing.answer !== answer;
  const updatedAt = changed ? new Date() : existing.updated_at;
  const doc = await upsertDocument(
    deps,
    source,
    {
      externalId: `answer:${id}`,
      ...answerDocument(lines, answer),
      // The date tells the model how current the answer is, like a page's last-updated date.
      modified: updatedAt.toISOString(),
    },
    undefined,
    tx,
    prepared,
  );
  const [row] = await tx<AnswerRow[]>`
    INSERT INTO verified_answers (id, tenant_id, source_id, document_id, question, answer, question_from_visitor, updated_by, updated_at)
    VALUES (${id}, ${source.tenant_id}, ${source.id}, ${doc.id}, ${question}, ${answer}, ${fromVisitor}, ${actor}, ${updatedAt})
    ON CONFLICT (id) DO UPDATE SET document_id = EXCLUDED.document_id, question = EXCLUDED.question, answer = EXCLUDED.answer,
      question_from_visitor = EXCLUDED.question_from_visitor,
      updated_by = CASE WHEN ${changed} THEN EXCLUDED.updated_by ELSE verified_answers.updated_by END,
      updated_at = EXCLUDED.updated_at
    RETURNING *`;
  return { row: row!, changed, vectorDim: doc.vectorDim ?? null };
}

const lockAnswer = (tx: Tx, id: string) => tx`SELECT pg_advisory_xact_lock(hashtext(${`answer:${id}`}))`;

/**
 * The lock on all of a source's answers. A write of many (writeAnswers) holds it alone and takes no
 * lock per answer: Postgres has room for a few thousand locks across all sessions (64 per connection
 * by default), and an import may write thousands of answers. Single saves and deletes hold it shared,
 * next to their answer's own lock, and so do deletes from the documents list (deleteSourceDocument),
 * so they run side by side and wait for a write of many, which waits for them. Taken before the
 * source's row is locked: a transaction that locks the source row first and this lock second can
 * deadlock with a single save.
 */
export const lockSourceAnswers = (tx: Tx, sourceId: string, mode: "alone" | "shared" = "alone") =>
  mode === "alone"
    ? tx`SELECT pg_advisory_xact_lock(hashtext(${`answers-import:${sourceId}`}))`
    : tx`SELECT pg_advisory_xact_lock_shared(hashtext(${`answers-import:${sourceId}`}))`;

export async function deleteAnswer(deps: Pick<IngestDeps, "sql">, tenantId: string, sourceId: string, id: string): Promise<boolean> {
  return deps.sql.begin(async (tx) => {
    await lockSourceAnswers(tx, sourceId, "shared");
    await lockAnswer(tx, id);
    const [row] = await tx<{ document_id: string | null }[]>`
      DELETE FROM verified_answers WHERE tenant_id = ${tenantId} AND source_id = ${sourceId} AND id = ${id} RETURNING document_id`;
    if (!row) return false;
    if (row.document_id) await deleteDocument(tx, tenantId, sourceId, row.document_id);
    return true;
  });
}

/**
 * Delete a document of a source by its id or external id (the documents list, or the system that
 * pushed it). In an `answers` source each document is an answer's, and deleting it deletes the answer:
 * the delete holds the source's answers lock shared, as deleteAnswer does, so it waits for a write of
 * many (writeAnswers). That write locks the answers it reads, then writes their documents: a delete
 * that locked a document first and then waited for its answer would deadlock with it. It also takes
 * the answer's own lock, as deleteAnswer does, before it deletes anything: deleteAnswer deletes the
 * answer row and then its document, this the document and then (by cascade) the answer row, so two
 * deletes of one answer at once would otherwise each hold the row the other needs.
 */
export async function deleteSourceDocument(
  deps: Pick<IngestDeps, "sql">,
  source: Pick<SourceRow, "id" | "tenant_id" | "type">,
  doc: { id: string } | { externalId: string },
): Promise<boolean> {
  const del = (sql: Tx | IngestDeps["sql"]) =>
    "id" in doc
      ? deleteDocument(sql, source.tenant_id, source.id, doc.id)
      : deleteDocumentByExternalId(sql, source.tenant_id, source.id, doc.externalId);
  if (source.type !== "answers") return del(deps.sql);
  return deps.sql.begin(async (tx) => {
    await lockSourceAnswers(tx, source.id, "shared");
    const [answer] = await tx<{ id: string }[]>`
      SELECT a.id FROM verified_answers a JOIN documents d ON d.id = a.document_id
      WHERE d.tenant_id = ${source.tenant_id} AND d.source_id = ${source.id}
        AND ${"id" in doc ? tx`d.id = ${doc.id}` : tx`d.external_id = ${doc.externalId}`}`;
    if (answer) await lockAnswer(tx, answer.id);
    return del(tx);
  });
}

/** An imported row left out, and why. */
export type ImportError = VerifiedAnswerImportError;

/**
 * The rows that can be saved, and the errors of the others (with their place: the index in the
 * batch, and the line in the file when the client gave it).
 */
export function checkImportRows(
  items: { question: string; answer: string; line?: number | undefined }[],
  firstLine?: number,
): { rows: { index: number; lines: string[]; answer: string }[]; errors: ImportError[] } {
  const rows: { index: number; lines: string[]; answer: string }[] = [];
  const errors: ImportError[] = [];
  items.forEach((item, index) => {
    const line = item.line ?? (firstLine !== undefined ? firstLine + index : null);
    const problem = (code: ImportError["code"], message: string) => errors.push({ index, line, code, message });
    const question = item.question.trim();
    const answer = item.answer.trim();
    const lines = questionLines(question);
    if (!lines.length) return problem("question_missing", "no question");
    if (!answer) return problem("answer_missing", "no answer");
    if (question.length > VERIFIED_QUESTION_MAX) return problem("question_too_long", `the question is longer than ${VERIFIED_QUESTION_MAX} characters`);
    if (answer.length > VERIFIED_ANSWER_MAX) return problem("answer_too_long", `the answer is longer than ${VERIFIED_ANSWER_MAX} characters`);
    rows.push({ index, lines, answer });
  });
  return { rows, errors };
}

/**
 * Add or replace many answers in one transaction: all are saved, or none. A row whose first
 * question line matches an existing answer (or an earlier row) replaces it. Vectors are computed
 * before it, so the transaction stays short.
 */
export async function importAnswers(
  deps: IngestDeps,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  rows: { lines: string[]; answer: string }[],
  actor: string | null,
): Promise<{ created: number; updated: number; unchanged: number }> {
  const prepared = await prepareAnswers(deps, source, rows);
  const { vectorDim, ...counts } = await deps.sql.begin((tx) => writeAnswers(deps, tx, source, rows, prepared, actor));
  await ensureVectorIndex(deps.sql, vectorDim, { log: deps.log }).catch((err) => deps.log.warn({ err }, "creating the vector index failed"));
  return counts;
}

/**
 * Add or replace many answers of a source in the caller's transaction (an import): a row whose first
 * question line matches an existing answer (or an earlier row) replaces it, the others are added.
 * `prepared` holds their chunks and vectors (prepareAnswers, before the transaction), row by row.
 * Holds the source's answers lock alone (lockSourceAnswers): one write of many at a time per source,
 * so two never add the same question twice, and no single save or delete changes an answer between
 * the read here and the write. A caller that also locks the source's row takes lockSourceAnswers
 * first. The caller builds the vector index after commit (`vectorDim`, ensureVectorIndex).
 */
export async function writeAnswers(
  deps: IngestDeps,
  tx: Tx,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  rows: { lines: string[]; answer: string }[],
  prepared: (PreparedDocument | undefined)[],
  actor: string | null,
): Promise<{ created: number; updated: number; unchanged: number; vectorDim: number | null }> {
  await lockSourceAnswers(tx, source.id);
  const access = await sourceAccess(tx, source);
  if (!access) throw notFound("source");
  // Also locked as read, row by row, for writes that do not wait for the lock above: during a rolling
  // update, an older instance's single saves and deletes (they take only their answer's lock) and the
  // deletes of its documents list (no lock). Such a write that has already written the answer's row is
  // waited for here. One that comes later waits for this transaction, unless it has already locked the
  // answer's document, which this one then writes: the two deadlock, Postgres stops one and the other
  // completes. Either way no answer changes between this read and the write, so none is left apart
  // from its indexed text. This version's saves and deletes, also from the documents list, wait for
  // the lock above before they write. Row locks are kept in the rows, not in the lock table.
  const known = await tx<AnswerRow[]>`
    SELECT * FROM verified_answers WHERE tenant_id = ${source.tenant_id} AND source_id = ${source.id} FOR NO KEY UPDATE`;
  const byKey = new Map(known.map((a) => [key(a.question), a]));
  const out = { created: 0, updated: 0, unchanged: 0, vectorDim: null as number | null };
  for (const [i, r] of rows.entries()) {
    const k = key(r.lines.join("\n"));
    const existing = byKey.get(k);
    const w = await writeAnswer(deps, tx, { ...source, access }, existing?.id ?? newId("ans"), existing, r.lines, r.answer, actor, prepared[i]);
    out.vectorDim ??= w.vectorDim;
    byKey.set(k, w.row);
    if (!existing) out.created++;
    else if (w.changed) out.updated++;
    else out.unchanged++;
  }
  return out;
}
