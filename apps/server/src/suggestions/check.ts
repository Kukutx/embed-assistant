/**
 * Checks of the suggested questions against the sources (1.0.43), ahead of time and never while a visitor waits:
 * would answers that only quote the sources quote something for each one, with the search a run gets now and with
 * the keyword search alone (what a run gets while the embeddings provider is down)? A job per assistant stores the
 * results; the public config and the console read them.
 */
import { ACCESS_PUBLIC } from "@embed-assistant/protocol";
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { getAssistant, guardrailsOf, styleOf, type AssistantRow } from "../db/store.js";
import type { JobRow } from "../knowledge/jobs.js";
import { retrieve, type SearchModels } from "../knowledge/retrieve.js";
import { quotedPassages, quoteSettingsOf } from "../models/extractive.js";
import type { ModelRegistry } from "../models/registry.js";
import type { SourcePassage } from "../models/types.js";
import { TermMatcher } from "../runs/guardrails.js";
import { forModel } from "../runs/visitorText.js";
import { textHash } from "./choose.js";
import { usedAnswers, writeAnswerItems } from "./answersUsed.js";
import { candidatesOf, typedLists } from "./lists.js";
import { checkedFields } from "./queue.js";

export interface CheckDeps {
  sql: Sql;
  models: ModelRegistry;
  log: Logger;
}

/** What the check found for one text. */
export interface TextCheck {
  /** Answers that only quote would quote something, with the search a run gets now. */
  answered: boolean;
  /** ...and also with the keyword search alone. */
  quotesReady: boolean;
  /** The verified answer quoted alone (the first passage quoted). */
  verifiedAnswerId: string | null;
  /** The page named for the text is among the passages quoted; null without one. */
  targetFound: boolean | null;
}

/** The search a run gets when its vector search fails: keyword only (the reranker as configured). */
const keywordOnly = (m: SearchModels): SearchModels => ({ embeddings: null, reranker: m.reranker ?? null, minSimilarity: m.minSimilarity ?? 0, vectorSearch: m.vectorSearch });

const sameUrl = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * One text, as the assistant's first answer to it in quotes for an anonymous visitor (`public` access, the least
 * any visitor has): the run's own search, then the passages the quoting mode would quote, by the same call and at
 * the same floor (quotedPassages, quoteSettingsOf). A blocked term gets no search, as in a run.
 */
export async function checkText(deps: CheckDeps, a: AssistantRow, text: string, targetUrl?: string | null): Promise<TextCheck> {
  const none: TextCheck = { answered: false, quotesReady: false, verifiedAnswerId: null, targetFound: targetUrl ? false : null };
  if (!a.source_ids.length || new TermMatcher(guardrailsOf(a).blockedTerms).find(text) !== null) return none;
  const models = deps.models.forTenant(a.tenant_id);
  const search = models.searchFor(a.model_alias);
  // Searched and quoted as a visitor's question: masked when the assistant masks personal data (blocked terms are
  // matched on the text as typed, as in a run).
  const q = forModel(a, text);
  const params = { tenantId: a.tenant_id, sourceIds: a.source_ids, access: [ACCESS_PUBLIC], query: q };
  const settings = quoteSettingsOf(styleOf(a), models);
  const quoted = async (m: SearchModels) => quotedPassages({ sources: await retrieve(deps.sql, m, deps.log, params), question: q, quotesQuery: q, ...settings });
  const now = await quoted(search);
  if (!now.length) return none;
  const words = search.embeddings ? await quoted(keywordOnly(search)) : now;
  const first = now[0]!;
  return {
    answered: true,
    quotesReady: words.length > 0,
    verifiedAnswerId: first.verified ? await verifiedAnswerOf(deps.sql, a.tenant_id, first) : null,
    targetFound: targetUrl ? now.some((p) => sameUrl(p.url, targetUrl)) : null,
  };
}

async function verifiedAnswerOf(sql: Sql, tenantId: string, p: SourcePassage): Promise<string | null> {
  const [row] = await sql<{ id: string }[]>`SELECT id FROM verified_answers WHERE tenant_id = ${tenantId} AND document_id = ${p.documentId}`;
  return row?.id ?? null;
}

/**
 * Checks every suggestion of the assistant and stores the results in place of the earlier ones, with its verified-
 * answer items. A text no longer suggested loses its row, and its origin once it is no longer in a typed list.
 * Returns the texts checked; 0 when it writes nothing: a check that started later has written already (with several
 * workers), or what the check depends on changed while it ran (the change asked for a check of its own).
 */
export async function checkSuggestions(deps: CheckDeps, tenantId: string, assistantId: string): Promise<number> {
  // When this check started, on the database's clock (as text, to keep its microseconds).
  const [clock] = await deps.sql<{ started: string }[]>`SELECT clock_timestamp()::text AS started`;
  const started = clock!.started;
  const a = await getAssistant(deps.sql, tenantId, assistantId);
  if (!a) return 0;
  // The verified answers visitors use most, counted again (none when the option is off): written with the results.
  const answers = await usedAnswers(deps.sql, a);
  const results = new Map<string, TextCheck>();
  const rows: { language: string; hash: string; r: TextCheck }[] = [];
  const done = new Set<string>();
  for (const c of await candidatesOf(deps.sql, a, answers)) {
    const hash = textHash(c.text);
    if (done.has(`${c.language}\n${hash}`)) continue;
    done.add(`${c.language}\n${hash}`);
    // The same text in two lists is searched once: the search does not depend on the list's language.
    const own = `${hash}\n${c.targetUrl ?? ""}`;
    let r = results.get(own);
    if (!r) results.set(own, (r = await checkText(deps, a, c.text, c.targetUrl)));
    rows.push({ language: c.language, hash, r });
  }
  let written = true;
  await deps.sql.begin(async (tx) => {
    // The assistant's row lock: two checks of one assistant, or a check and a change of it, write one after the other;
    // a new conversation, which only needs the row to stay, does not wait.
    const [still] = await tx`SELECT 1 FROM assistants WHERE tenant_id = ${tenantId} AND id = ${assistantId} FOR NO KEY UPDATE`;
    if (!still) return;
    // A check that started after this one has written: its results are the newer ones.
    const [newer] = await tx`SELECT 1 FROM suggestion_runs WHERE assistant_id = ${assistantId} AND checked_at > ${started}::timestamptz`;
    if (newer) {
      written = false;
      return;
    }
    // Changed since this check read it: these results are of the earlier settings.
    const now = await getAssistant(tx, tenantId, assistantId);
    if (!now || checkedFields(now) !== checkedFields(a)) {
      written = false;
      return;
    }
    await writeAnswerItems(tx, a, answers);
    const typed = new Set(typedLists(now).flatMap((l) => l.texts.map((t) => `${l.language}\n${textHash(t)}`)));
    await tx`DELETE FROM suggestion_checks WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId}`;
    await tx`
      INSERT INTO suggestion_runs (assistant_id, tenant_id, checked_at) VALUES (${assistantId}, ${tenantId}, ${started}::timestamptz)
      ON CONFLICT (assistant_id) DO UPDATE SET checked_at = EXCLUDED.checked_at`;
    for (const { language, hash, r } of rows) {
      await tx`
        INSERT INTO suggestion_checks (assistant_id, tenant_id, language, text_hash, answered, quotes_ready, verified_answer_id, target_found)
        VALUES (${assistantId}, ${tenantId}, ${language}, ${hash}, ${r.answered}, ${r.quotesReady}, ${r.verifiedAnswerId}, ${r.targetFound})`;
    }
    const origins = await tx<{ language: string; text_hash: string }[]>`
      SELECT language, text_hash FROM suggestion_origins WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId}`;
    for (const o of origins) {
      if (!typed.has(`${o.language}\n${o.text_hash}`)) {
        await tx`DELETE FROM suggestion_origins WHERE assistant_id = ${assistantId} AND language = ${o.language} AND text_hash = ${o.text_hash}`;
      }
    }
  });
  return written ? rows.length : 0;
}

/** The job: one assistant's suggestions checked. */
export async function checkSuggestionsJob(deps: CheckDeps, job: JobRow): Promise<void> {
  await checkSuggestions(deps, job.tenant_id, String(job.payload.assistantId));
}
