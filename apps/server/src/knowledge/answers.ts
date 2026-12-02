/**
 * Verified answers: questions with an answer the team checked. Each one is kept as a row (so it can
 * be edited and exported as written) and indexed as a document of its `answers` source, so the
 * normal hybrid search finds it; retrieval marks those passages as verified and the prompt tells
 * the model to follow them over other sources.
 */
import type { VerifiedAnswer, VerifiedAnswerImportResult } from "@embed-assistant/protocol";
import { deleteDocument, type SourceRow } from "../db/store.js";
import { badRequest } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { iso } from "../lib/time.js";
import { indexedText, questionLines } from "./answerText.js";
import { ensureVectorIndex, upsertDocument, type IngestDeps } from "./ingest.js";

type Tx = import("postgres").TransactionSql<{}>;

interface AnswerRow {
  id: string;
  source_id: string;
  document_id: string | null;
  question: string;
  answer: string;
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
  updatedBy: r.updated_by,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const key = (question: string) => (questionLines(question)[0] ?? "").toLowerCase().replace(/\s+/g, " ");

export async function listAnswers(deps: Pick<IngestDeps, "sql">, tenantId: string, sourceId: string): Promise<VerifiedAnswer[]> {
  const rows = await deps.sql<AnswerRow[]>`
    SELECT * FROM verified_answers WHERE tenant_id = ${tenantId} AND source_id = ${sourceId} ORDER BY updated_at DESC, id`;
  return rows.map(toAnswer);
}

/**
 * Add an answer, or replace the one with `id`. The row and its indexed document are written in one
 * transaction that holds a lock per answer (deleting takes it too), so concurrent saves and deletes
 * of one answer always leave the row and the indexed text in agreement. An unchanged answer is a
 * no-op that keeps its date. Returns null when `id` names no answer of this source.
 */
export async function saveAnswer(
  deps: IngestDeps,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  input: { id?: string | undefined; question: string; answer: string },
  actor: string | null,
): Promise<{ answer: VerifiedAnswer; changed: boolean } | null> {
  const lines = questionLines(input.question);
  if (!lines.length) throw badRequest("the question is empty");
  const question = lines.join("\n");
  const answer = input.answer.trim();
  const id = input.id ?? newId("ans");
  const externalId = `answer:${id}`;
  const saved = await deps.sql.begin(async (tx) => {
    await lockAnswer(tx, id);
    // Read the source's access in this transaction (FOR SHARE waits for a concurrent access change),
    // so the chunks get the groups that hold when they commit.
    const [current] = await tx<{ access: string[] }[]>`
      SELECT access FROM knowledge_sources WHERE tenant_id = ${source.tenant_id} AND id = ${source.id} FOR SHARE`;
    if (!current) return null;
    const [existing] = await tx<AnswerRow[]>`
      SELECT * FROM verified_answers WHERE tenant_id = ${source.tenant_id} AND source_id = ${source.id} AND id = ${id}`;
    if (input.id && !existing) return null;
    const changed = !existing || existing.question !== question || existing.answer !== answer;
    const updatedAt = changed ? new Date() : existing.updated_at;
    const doc = await upsertDocument(
      deps,
      { ...source, access: current.access },
      {
        externalId,
        title: lines[0]!,
        url: null,
        content: indexedText(lines, answer),
        // The date tells the model how current the answer is, like a page's last-updated date.
        modified: updatedAt.toISOString(),
      },
      undefined,
      tx,
    );
    const [row] = await tx<AnswerRow[]>`
      INSERT INTO verified_answers (id, tenant_id, source_id, document_id, question, answer, updated_by, updated_at)
      VALUES (${id}, ${source.tenant_id}, ${source.id}, ${doc.id}, ${question}, ${answer}, ${actor}, ${updatedAt})
      ON CONFLICT (id) DO UPDATE SET document_id = EXCLUDED.document_id, question = EXCLUDED.question, answer = EXCLUDED.answer,
        updated_by = CASE WHEN ${changed} THEN EXCLUDED.updated_by ELSE verified_answers.updated_by END,
        updated_at = EXCLUDED.updated_at
      RETURNING *`;
    return { answer: toAnswer(row!), changed, vectorDim: doc.vectorDim };
  });
  if (!saved) return null;
  // The answer is committed and searchable either way; without the index, vector search is only slower.
  await ensureVectorIndex(deps.sql, saved.vectorDim, { log: deps.log }).catch((err) => deps.log.warn({ err }, "creating the vector index failed"));
  return { answer: saved.answer, changed: saved.changed };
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

/** Add or replace many answers; a row whose first question line matches an existing answer replaces it. */
export async function importAnswers(
  deps: IngestDeps,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  items: { question: string; answer: string }[],
  actor: string | null,
): Promise<VerifiedAnswerImportResult> {
  const byKey = new Map((await listAnswers(deps, source.tenant_id, source.id)).map((a) => [key(a.question), a.id]));
  const out = { created: 0, updated: 0, unchanged: 0 };
  for (const item of items) {
    const id = byKey.get(key(item.question));
    const r = await saveAnswer(deps, source, { id, question: item.question, answer: item.answer }, actor);
    if (!r) continue;
    byKey.set(key(item.question), r.answer.id);
    if (!id) out.created++;
    else if (r.changed) out.updated++;
    else out.unchanged++;
  }
  return out;
}
