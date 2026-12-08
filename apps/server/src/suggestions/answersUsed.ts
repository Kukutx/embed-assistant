/**
 * The verified answers visitors use most, as suggested questions (1.0.43, opt-in per assistant): the answers cited
 * for the most visitors in the assistant's answers over the last 30 days, shown in the team's wording (the first
 * question line). Visitors, not messages: one person asking ten times counts once. An answer whose question is still
 * a visitor's words (copied from Insights, not rewritten) is left out until a person edits that line. Only answers
 * anyone may read (a `public` source) are suggested: a staff-only or signed-in answer's question never is.
 */
import { ACCESS_PUBLIC } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { mainLanguageOf, suggestionSourcesOf, type AssistantRow } from "../db/store.js";
import { defaultLanguage, textLanguage } from "../i18n/messages.js";
import { newId } from "../lib/ids.js";
import { redactPii } from "../lib/pii.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/** Days of answers counted. */
export const ANSWERS_DAYS = 30;
/** Visitors an answer must have been cited for. */
export const ANSWERS_MIN_VISITORS = 3;
/** Answers kept per assistant at most (more than any list shows, so hidden ones leave room). */
const ANSWERS_MAX = 30;

/** The suggestion a verified answer's question gives: its first line, as the team wrote it. */
export const questionLine = (question: string): string => (question.split("\n")[0] ?? "").trim();

export interface UsedAnswer {
  id: string;
  /** The first question line, in the team's words. */
  text: string;
  language: string;
  visitors: number;
}

/** The assistant's most used verified answers, most visitors first. */
export async function mostUsedAnswers(sql: Tx, a: Pick<AssistantRow, "id" | "tenant_id" | "source_ids" | "main_language">): Promise<UsedAnswer[]> {
  if (!a.source_ids.length) return [];
  const rows = await sql<{ id: string; question: string; visitors: number }[]>`
    SELECT va.id, va.question, count(DISTINCT c.subject_id)::int AS visitors
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.citations) = 'array' THEN m.citations ELSE '[]'::jsonb END) AS cited(x)
    JOIN verified_answers va ON va.tenant_id = m.tenant_id AND va.document_id = cited.x->>'documentId'
    JOIN knowledge_sources ks ON ks.id = va.source_id AND ks.tenant_id = va.tenant_id AND ${ACCESS_PUBLIC} = ANY(ks.access)
    WHERE m.tenant_id = ${a.tenant_id} AND c.assistant_id = ${a.id} AND m.role = 'assistant'
      AND m.created_at > now() - make_interval(days => ${ANSWERS_DAYS})
      AND va.source_id = ANY(${a.source_ids}) AND NOT va.question_from_visitor
    GROUP BY va.id, va.question
    HAVING count(DISTINCT c.subject_id) >= ${ANSWERS_MIN_VISITORS}
    ORDER BY visitors DESC, va.id
    LIMIT ${ANSWERS_MAX}`;
  // A question line the detector is unsure of belongs to the main language.
  const main = mainLanguageOf(a) ?? defaultLanguage();
  const out: UsedAnswer[] = [];
  for (const r of rows) {
    const text = questionLine(r.question);
    // As for a feed's items: a suggestion's length, and nothing that looks like personal data.
    if (text.length < 3 || text.length > 120 || redactPii(text) !== text) continue;
    out.push({ id: r.id, text, language: textLanguage(text, main) ?? main, visitors: r.visitors });
  }
  return out;
}

/** The verified answers a check of the assistant suggests: the most used ones, none with the option off. */
export async function usedAnswers(sql: Tx, a: AssistantRow): Promise<UsedAnswer[]> {
  return suggestionSourcesOf(a).verifiedAnswers ? mostUsedAnswers(sql, a) : [];
}

/**
 * The assistant's verified-answer items as `used` says, in the transaction that writes the check's results: each
 * written (or brought up to date), the others dropped unless a person hid them. With none, only hidden ones stay.
 */
export async function writeAnswerItems(tx: Tx, a: Pick<AssistantRow, "id" | "tenant_id">, used: readonly UsedAnswer[]): Promise<void> {
  for (const [i, u] of used.entries()) {
    await tx`
      INSERT INTO suggestion_items (id, tenant_id, origin, assistant_id, external_id, language, text, rank, seen_at)
      VALUES (${newId("sgi")}, ${a.tenant_id}, 'answers', ${a.id}, ${u.id}, ${u.language}, ${u.text}, ${i + 1}, now())
      ON CONFLICT (assistant_id, external_id) DO UPDATE SET language = EXCLUDED.language, text = EXCLUDED.text, rank = EXCLUDED.rank, seen_at = now()`;
  }
  await tx`
    DELETE FROM suggestion_items
    WHERE tenant_id = ${a.tenant_id} AND assistant_id = ${a.id} AND origin = 'answers' AND NOT hidden AND NOT (external_id = ANY(${used.map((u) => u.id)}))`;
}
