/**
 * Questions without an answer: one rule for every count (Overview, Insights, topics, the resolved rule and the usage
 * export). A run that completed from 1.0.46 on stores the decision taken when its answer was stored
 * (`runs.unanswered`, from unansweredAnswer); older runs, and runs that did not complete, count as before: the search
 * found nothing and no guardrail stopped the question.
 */
import type { Sql } from "../db/pool.js";

/**
 * SQL, true when the run aliased `r` counts as a question with its answer: not one whose answer only offered the
 * visitor a person (1.0.47, the card; `handoff_proposals.offer_only`), which is neither an answer nor a question without one.
 */
export const countedRun = (sql: Sql) =>
  sql`NOT EXISTS (SELECT 1 FROM handoff_proposals p WHERE p.message_id = r.assistant_message_id AND p.offer_only)`;

/** SQL, true when the run aliased `r` is a question without an answer (never null). */
export const unansweredRun = (sql: Sql) => sql`coalesce(r.unanswered, r.source_count = 0 AND r.guardrail IS NULL, false)`;

/** What an answer was written from and what it cites, as the run ends. */
export interface AnswerFacts {
  /** Passages the answer was given, extra searches included (none when a quotes-only answer found none that fits). */
  passages: number;
  /**
   * Of those, the passages a short follow-up got only from the topic before it: neither its own search found them nor do
   * they hold its words (runs/assist.ts, turnPassages). 0 when none.
   */
  earlier?: number;
  /** Of those, the ones the answer cites. */
  cited: number;
  /** A guardrail stopped the question or the answer. */
  guardrail: boolean;
  /** The model refused. */
  refused: boolean;
  /** The assistant answers only from its sources. */
  grounded: boolean;
  /** The model searched the knowledge again while answering. */
  searched: boolean;
  /** The answer had more than the numbered passages to draw on: a tool other than search and handoff, files, images or remembered facts. */
  otherMaterial: boolean;
}

/**
 * A question without an answer: the search found nothing (for a short follow-up, nothing but the earlier topic, which the
 * answer does not cite), or the model, answering only from the sources, searched
 * again and its answer still cites none of them (it says it does not know). Never only because nothing is cited: a
 * greeting or a thank-you cites nothing too, and neither does an answer from a tool, a file or a remembered fact.
 * A guardrail's refusal is counted as such, not as a question without an answer.
 */
export function unansweredAnswer(f: AnswerFacts): boolean {
  if (f.guardrail) return false;
  // Nothing found, or for a short follow-up only the earlier topic's passages, none of them cited.
  if (f.passages - (f.earlier ?? 0) <= 0 && f.cited === 0) return true;
  if (f.refused || f.cited > 0) return false;
  return f.grounded && f.searched && !f.otherMaterial;
}
