/**
 * A single save and delete of a verified answer as 1.0.43 wrote them (apps/server/src/knowledge/answers.ts at 1.0.43),
 * for tests of an older instance next to this one during a rolling update. They take only the answer's own lock,
 * not the source's answers lock that this version's single saves and deletes share. Their locks and writes are
 * kept as they were; only what the tests do not use (the answer returned, the vector index) is left out.
 */
import { deleteDocument, type SourceRow } from "../../src/db/store.js";
import { visitorWords, type VisitorMark } from "../../src/knowledge/answers.js";
import { indexedText, questionLines } from "../../src/knowledge/answerText.js";
import { currentDocumentHashes, documentHash, prepareDocument, upsertDocument, type IngestDeps, type PreparedDocument } from "../../src/knowledge/ingest.js";
import { badRequest } from "../../src/lib/errors.js";
import { newId } from "../../src/lib/ids.js";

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

export async function saveAnswer(
  deps: IngestDeps,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  input: { id?: string | undefined; question: string; answer: string } & VisitorMark,
  actor: string | null,
): Promise<boolean> {
  const lines = questionLines(input.question);
  if (!lines.length) throw badRequest("the question is empty");
  const id = input.id ?? newId("ans");
  const answer = input.answer.trim();
  const [prepared] = await prepareAnswers(deps, source, [{ lines, answer }]);
  const saved = await deps.sql.begin(async (tx) => {
    await lockAnswer(tx, id);
    const access = await sourceAccess(tx, source);
    if (!access) return null;
    const [existing] = await tx<AnswerRow[]>`
      SELECT * FROM verified_answers WHERE tenant_id = ${source.tenant_id} AND source_id = ${source.id} AND id = ${id}`;
    if (input.id && !existing) return null;
    return writeAnswer(deps, tx, { ...source, access }, id, existing, lines, answer, actor, prepared, input);
  });
  return !!saved;
}

async function sourceAccess(tx: Tx, source: Pick<SourceRow, "id" | "tenant_id">): Promise<string[] | null> {
  const [current] = await tx<{ access: string[] }[]>`
    SELECT access FROM knowledge_sources WHERE tenant_id = ${source.tenant_id} AND id = ${source.id} FOR SHARE`;
  return current?.access ?? null;
}

const answerDocument = (lines: string[], answer: string) => ({ title: lines[0]!, url: null, content: indexedText(lines, answer) });

async function prepareAnswers(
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
  const doc = await upsertDocument(deps, source, { externalId: `answer:${id}`, ...answerDocument(lines, answer), modified: updatedAt.toISOString() }, undefined, tx, prepared);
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

export async function deleteAnswer(deps: Pick<IngestDeps, "sql">, tenantId: string, sourceId: string, id: string): Promise<boolean> {
  return deps.sql.begin(async (tx) => {
    await lockAnswer(tx, id);
    const [row] = await tx<{ document_id: string | null }[]>`
      DELETE FROM verified_answers WHERE tenant_id = ${tenantId} AND source_id = ${sourceId} AND id = ${id} RETURNING document_id`;
    if (!row) return false;
    if (row.document_id) await deleteDocument(tx, tenantId, sourceId, row.document_id);
    return true;
  });
}
