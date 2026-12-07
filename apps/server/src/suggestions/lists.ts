/**
 * An assistant's suggested questions by language (1.0.43): the lists to check, what the last check found, the lists
 * the public config sends in the mode answers are given now, and what the console shows of them.
 */
import type { AssistantSuggestions, PublicTextVersion } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { assistantTextsOf, mainLanguageOf, type AssistantRow } from "../db/store.js";
import { iso } from "../lib/time.js";
import { chooseSuggestions, textHash, type AnswerMode, type Candidate, type Checked, type SuggestionOrigin } from "./choose.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/** A list of typed questions: the main texts' (under the main language, `""` when none is named) or a version's. */
export interface TypedList {
  language: string;
  main: boolean;
  texts: string[];
}

/** The main list, then each version's list that has questions. */
export function typedLists(a: Pick<AssistantRow, "id" | "suggestions" | "texts" | "main_language">): TypedList[] {
  const main = mainLanguageOf(a) ?? "";
  const out: TypedList[] = [{ language: main, main: true, texts: a.suggestions }];
  for (const [code, v] of Object.entries(assistantTextsOf(a))) {
    if (code !== main && v.suggestions?.length) out.push({ language: code, main: false, texts: v.suggestions });
  }
  return out;
}

/** A text to check, in the list of one language. */
export interface CheckCandidate {
  language: string;
  text: string;
  origin: SuggestionOrigin;
  /** The page named for it. */
  targetUrl?: string | null;
}

/** Everything the assistant may suggest, to check. */
export async function candidatesOf(_sql: Tx, a: AssistantRow): Promise<CheckCandidate[]> {
  return typedLists(a).flatMap((l) => l.texts.map((text): CheckCandidate => ({ language: l.language, text, origin: "typed" })));
}

/** What the last check found, by text (a search does not depend on the list's language), and when it ran. */
export interface Checks {
  get(text: string): Checked | undefined;
  checkedAt: Date | null;
}

export async function loadChecks(sql: Tx, tenantId: string, assistantId: string): Promise<Checks> {
  const rows = await sql<{ text_hash: string; answered: boolean; quotes_ready: boolean; checked_at: Date }[]>`
    SELECT text_hash, answered, quotes_ready, checked_at FROM suggestion_checks WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId}`;
  const byHash = new Map(rows.map((r) => [r.text_hash, { answered: r.answered, quotesReady: r.quotes_ready }]));
  const checkedAt = rows.reduce<Date | null>((max, r) => (!max || r.checked_at > max ? r.checked_at : max), null);
  return { get: (text) => byHash.get(textHash(text)), checkedAt };
}

/** The lists of a public config, in the mode answers are given now, each with its flags. */
export interface ChosenLists {
  main: { suggestions: string[]; suggestionsQuotesReady: boolean[] };
  texts: Record<string, PublicTextVersion>;
}

/**
 * The public config's lists chosen from the typed ones it would send (`main`: the widget's main language; `texts`:
 * the versions): each language from its own list only, never another's.
 */
export function chosenLists(main: string[], texts: Record<string, PublicTextVersion>, checks: Pick<Checks, "get">, mode: AnswerMode): ChosenLists {
  const choose = (list: readonly string[]) => {
    const chosen = chooseSuggestions({ typed: list.map((text): Candidate => ({ text, origin: "typed" })) }, (t) => checks.get(t), mode);
    return { suggestions: chosen.map((c) => c.item.text), suggestionsQuotesReady: chosen.map((c) => c.quotesReady) };
  };
  const out: Record<string, PublicTextVersion> = {};
  for (const [code, v] of Object.entries(texts)) out[code] = v.suggestions ? { ...v, ...choose(v.suggestions) } : v;
  return { main: choose(main), texts: out };
}

/** Whether a check of the assistant is waiting or running. */
async function checking(sql: Tx, tenantId: string, assistantId: string): Promise<boolean> {
  const [row] = await sql`
    SELECT 1 FROM jobs WHERE tenant_id = ${tenantId} AND type = 'check_suggestions' AND status IN ('queued', 'running') AND payload->>'assistantId' = ${assistantId} LIMIT 1`;
  return !!row;
}

/** What visitors see now, by list: each question, where it came from, what the check found and when it shows. */
export async function suggestionsView(sql: Tx, a: AssistantRow): Promise<AssistantSuggestions> {
  const [checks, origins, busy] = await Promise.all([
    loadChecks(sql, a.tenant_id, a.id),
    sql<{ language: string; text_hash: string }[]>`
      SELECT language, text_hash FROM suggestion_origins WHERE tenant_id = ${a.tenant_id} AND assistant_id = ${a.id}`,
    checking(sql, a.tenant_id, a.id),
  ]);
  const copied = new Set(origins.map((o) => `${o.language}\n${o.text_hash}`));
  const lists = typedLists(a).map((l) => {
    const items = l.texts.map((text) => ({ text, origin: (copied.has(`${l.language}\n${textHash(text)}`) ? "top-question" : "typed") as "typed" | "top-question" }));
    const shownWith = (mode: AnswerMode) => new Set(chooseSuggestions({ typed: items }, (t) => checks.get(t), mode).map((c) => c.item));
    const [model, quotes] = [shownWith("model"), shownWith("quotes")];
    return {
      language: l.language || null,
      main: l.main,
      items: items.map((c) => {
        const r = checks.get(c.text);
        return { text: c.text, origin: c.origin, answered: r?.answered ?? null, quotesReady: r?.quotesReady ?? null, shown: { model: model.has(c), quotes: quotes.has(c) } };
      }),
    };
  });
  return { lists, checkedAt: checks.checkedAt ? iso(checks.checkedAt) : null, checking: busy };
}
