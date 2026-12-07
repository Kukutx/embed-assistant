/**
 * An assistant's suggested questions by language (1.0.43): the lists to check, what the last check found, the lists
 * the public config sends in the mode answers are given now, and what the console shows of them.
 */
import type { AssistantSuggestions, PublicTextVersion } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { assistantTextsOf, mainLanguageOf, suggestionSourcesOf, type AssistantRow } from "../db/store.js";
import { defaultLanguage } from "../i18n/messages.js";
import { iso } from "../lib/time.js";
import { chooseSuggestions, textHash, type AnswerMode, type Candidate, type Checked, type SuggestionOrigin } from "./choose.js";
import { FEED_KEEP_DAYS } from "./feed.js";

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

/** A feed or verified-answer item that may be suggested. */
export interface ItemCandidate extends Candidate {
  origin: "feed" | "answers";
  itemId: string;
  language: string;
  targetUrl: string | null;
  hidden: boolean;
}

/**
 * The items of the assistant's feed and, when on, of its most used verified answers, by rank: those read within
 * FEED_KEEP_DAYS, hidden ones included (flagged).
 */
export async function loadItems(sql: Tx, a: Pick<AssistantRow, "id" | "tenant_id" | "suggestion_sources">): Promise<ItemCandidate[]> {
  const from = suggestionSourcesOf(a);
  if (!from.feedSourceId && !from.verifiedAnswers) return [];
  const rows = await sql<{ id: string; origin: "feed" | "answers"; language: string; text: string; target_url: string | null; hidden: boolean }[]>`
    SELECT i.id, i.origin, i.language, i.text, i.target_url, i.hidden FROM suggestion_items i
    WHERE i.tenant_id = ${a.tenant_id} AND i.seen_at > now() - make_interval(days => ${FEED_KEEP_DAYS})
      AND ((i.origin = 'feed' AND i.source_id = ${from.feedSourceId ?? ""}) OR (i.origin = 'answers' AND i.assistant_id = ${from.verifiedAnswers ? a.id : ""}))
    ORDER BY i.rank, i.id`;
  return rows.map((r) => ({ text: r.text, origin: r.origin, itemId: r.id, language: r.language, targetUrl: r.target_url, hidden: r.hidden }));
}

/**
 * Items of one origin and language looked at, at most: far more than a list of six needs when some are not
 * answered. The ones after them are neither checked nor shown.
 */
const ITEMS_PER_LIST = 20;

/** One language's feed and verified-answer items, in the order chooseSuggestions takes them (hidden ones not counted). */
const itemsIn = (items: readonly ItemCandidate[], language: string) => {
  const take = (origin: ItemCandidate["origin"]) => {
    const own = items.filter((i) => i.origin === origin && i.language === language);
    const cut = own.filter((i) => !i.hidden)[ITEMS_PER_LIST - 1];
    return cut ? own.slice(0, own.indexOf(cut) + 1) : own;
  };
  return { feed: take("feed"), answers: take("answers") };
};

/** A text to check, in the list of one language. */
export interface CheckCandidate {
  language: string;
  text: string;
  origin: SuggestionOrigin;
  /** The page named for it. */
  targetUrl?: string | null;
}

/** Everything the assistant may suggest, to check: typed questions, then the items not hidden. */
export async function candidatesOf(sql: Tx, a: AssistantRow): Promise<CheckCandidate[]> {
  const typed = typedLists(a).flatMap((l) => l.texts.map((text): CheckCandidate => ({ language: l.language, text, origin: "typed" })));
  const all = await loadItems(sql, a);
  const languages = [...new Set(all.map((i) => i.language))];
  const items = languages
    .flatMap((l) => Object.values(itemsIn(all, l)).flat())
    .filter((i) => !i.hidden)
    .map((i): CheckCandidate => ({ language: i.language, text: i.text, origin: i.origin, targetUrl: i.targetUrl }));
  return [...typed, ...items];
}

/** What the last check found, by text (a search does not depend on the list's language), and when it ran. */
export interface Checks {
  get(text: string): Checked | undefined;
  checkedAt: Date | null;
}

export async function loadChecks(sql: Tx, tenantId: string, assistantId: string): Promise<Checks> {
  const [rows, [run]] = await Promise.all([
    sql<{ text_hash: string; answered: boolean; quotes_ready: boolean }[]>`
      SELECT text_hash, answered, quotes_ready FROM suggestion_checks WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId}`,
    sql<{ checked_at: Date }[]>`SELECT checked_at FROM suggestion_runs WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId}`,
  ]);
  const byHash = new Map(rows.map((r) => [r.text_hash, { answered: r.answered, quotesReady: r.quotes_ready }]));
  return { get: (text) => byHash.get(textHash(text)), checkedAt: run?.checked_at ?? null };
}

/** The lists of a public config, in the mode answers are given now, each with its flags. */
export interface ChosenLists {
  main: { suggestions: string[]; suggestionsQuotesReady: boolean[] };
  texts: Record<string, PublicTextVersion>;
}

/**
 * The public config's lists: in each language (`mainLocale` for the main texts, each version's own), its typed
 * questions, then its feed items, then its verified answers, chosen by what the sources answer. A language never
 * takes another's list or items.
 */
export function chosenLists(
  mainLocale: string,
  main: string[],
  texts: Record<string, PublicTextVersion>,
  checks: Pick<Checks, "get">,
  mode: AnswerMode,
  items: readonly ItemCandidate[] = [],
): ChosenLists {
  const choose = (list: readonly string[], language: string) => {
    const typed = list.map((text): Candidate => ({ text, origin: "typed" }));
    const chosen = chooseSuggestions<Candidate>({ typed, ...itemsIn(items, language) }, (t) => checks.get(t), mode);
    return { suggestions: chosen.map((c) => c.item.text), suggestionsQuotesReady: chosen.map((c) => c.quotesReady) };
  };
  const out: Record<string, PublicTextVersion> = {};
  for (const [code, v] of Object.entries(texts)) {
    const own = items.some((i) => i.language === code);
    out[code] = v.suggestions || own ? { ...v, ...choose(v.suggestions ?? [], code) } : v;
  }
  return { main: choose(main, mainLocale), texts: out };
}

/** Whether a check of the assistant is waiting or running. */
async function checking(sql: Tx, tenantId: string, assistantId: string): Promise<boolean> {
  const [row] = await sql`
    SELECT 1 FROM jobs WHERE tenant_id = ${tenantId} AND type = 'check_suggestions' AND status IN ('queued', 'running') AND payload->>'assistantId' = ${assistantId} LIMIT 1`;
  return !!row;
}

type ViewItem = (Candidate & { origin: "typed" | "top-question" }) | ItemCandidate;

/**
 * What visitors see now, by list (the main texts', then each version's with something to suggest): each question,
 * where it came from, what the check found and when it shows. Feed and verified-answer items carry their id and
 * whether a person hid them. The main texts' items are those of the main language (else DEFAULT_LANGUAGE).
 */
export async function suggestionsView(sql: Tx, a: AssistantRow): Promise<AssistantSuggestions> {
  const [checks, origins, busy, items] = await Promise.all([
    loadChecks(sql, a.tenant_id, a.id),
    sql<{ language: string; text_hash: string }[]>`
      SELECT language, text_hash FROM suggestion_origins WHERE tenant_id = ${a.tenant_id} AND assistant_id = ${a.id}`,
    checking(sql, a.tenant_id, a.id),
    loadItems(sql, a),
  ]);
  const copied = new Set(origins.map((o) => `${o.language}\n${o.text_hash}`));
  const typed = typedLists(a);
  const mainItems = mainLanguageOf(a) ?? defaultLanguage();
  // Versions without typed questions but with items of their language list them too.
  for (const code of Object.keys(assistantTextsOf(a))) {
    if (code !== typed[0]!.language && !typed.some((l) => l.language === code) && items.some((i) => i.language === code)) typed.push({ language: code, main: false, texts: [] });
  }
  const lists = typed.map((l) => {
    const own: ViewItem[] = l.texts.map((text) => ({ text, origin: copied.has(`${l.language}\n${textHash(text)}`) ? "top-question" : "typed" }));
    const extra = itemsIn(items, l.main ? mainItems : l.language);
    const shownWith = (mode: AnswerMode) => new Set(chooseSuggestions<ViewItem>({ typed: own, ...extra }, (t) => checks.get(t), mode).map((c) => c.item));
    const [model, quotes] = [shownWith("model"), shownWith("quotes")];
    return {
      language: l.language || null,
      main: l.main,
      items: [...own, ...extra.feed, ...extra.answers].map((c) => {
        const r = checks.get(c.text);
        return {
          text: c.text,
          origin: c.origin,
          answered: r?.answered ?? null,
          quotesReady: r?.quotesReady ?? null,
          shown: { model: model.has(c), quotes: quotes.has(c) },
          ...("itemId" in c ? { itemId: c.itemId, hidden: c.hidden } : {}),
        };
      }),
    };
  });
  return { lists, checkedAt: checks.checkedAt ? iso(checks.checkedAt) : null, checking: busy };
}
