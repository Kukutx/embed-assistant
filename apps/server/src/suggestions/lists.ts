/**
 * An assistant's suggested questions by language (1.0.43): the lists to check, what the last check found, the lists
 * the public config sends in the mode answers are given now, and what the console shows of them.
 */
import { ACCESS_PUBLIC, type AssistantSuggestions, type PublicTextVersion } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { assistantTextsOf, mainLanguageOf, suggestionSourcesOf, type AssistantRow } from "../db/store.js";
import { mainTextsLanguage, widgetLanguage } from "../i18n/versions.js";
import { iso } from "../lib/time.js";
import { chooseSuggestions, textHash, type AnswerMode, type Candidate, type Checked, type SuggestionOrigin } from "./choose.js";
import { questionLine, type UsedAnswer } from "./answersUsed.js";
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

type ItemsOf = Pick<AssistantRow, "id" | "tenant_id" | "suggestion_sources">;

/**
 * The items of the assistant's feed and, when on, of its most used verified answers, by rank: those read within
 * FEED_KEEP_DAYS, hidden ones included (flagged). Every suggested question shows to anyone who opens the widget, so
 * both come only from sources that anyone may read: a feed's items while its access includes `public` (1.0.44), a
 * verified answer's item while the answer is there, in the team's words, in one of the assistant's sources that
 * anyone may read, and its text is still the answer's first question line. A change to those takes it off at once,
 * before the check it asks for runs (also the earlier line a check that read it writes meanwhile).
 */
export async function loadItems(sql: Tx, a: ItemsOf): Promise<ItemCandidate[]> {
  return (await loadItemsOf(sql, [a])).get(a.id)!;
}

/** loadItems of several assistants of one tenant, in one query. */
export async function loadItemsOf(sql: Tx, assistants: readonly ItemsOf[]): Promise<Map<string, ItemCandidate[]>> {
  const out = new Map(assistants.map((a) => [a.id, [] as ItemCandidate[]]));
  // The assistants showing each feed, and those showing their own verified answers.
  const byFeed = new Map<string, string[]>();
  const byAnswers = new Set<string>();
  for (const a of assistants) {
    const from = suggestionSourcesOf(a);
    if (from.feedSourceId) byFeed.set(from.feedSourceId, [...(byFeed.get(from.feedSourceId) ?? []), a.id]);
    if (from.verifiedAnswers) byAnswers.add(a.id);
  }
  if (!byFeed.size && !byAnswers.size) return out;
  const rows = await sql<{ id: string; origin: "feed" | "answers"; source_id: string | null; assistant_id: string | null; language: string; text: string; target_url: string | null; hidden: boolean; question: string | null }[]>`
    SELECT i.id, i.origin, i.source_id, i.assistant_id, i.language, i.text, i.target_url, i.hidden,
      (SELECT va.question FROM verified_answers va WHERE i.origin = 'answers' AND va.tenant_id = i.tenant_id AND va.id = i.external_id) AS question
    FROM suggestion_items i
    WHERE i.tenant_id = ${assistants[0]!.tenant_id} AND i.seen_at > now() - make_interval(days => ${FEED_KEEP_DAYS})
      AND ((i.origin = 'feed' AND i.source_id = ANY(${[...byFeed.keys()]}) AND EXISTS (
          SELECT 1 FROM knowledge_sources fs WHERE fs.id = i.source_id AND fs.tenant_id = i.tenant_id AND ${ACCESS_PUBLIC} = ANY(fs.access)))
        OR (i.origin = 'answers' AND i.assistant_id = ANY(${[...byAnswers]}) AND EXISTS (
          SELECT 1 FROM verified_answers va
          JOIN knowledge_sources ks ON ks.id = va.source_id AND ks.tenant_id = va.tenant_id AND ${ACCESS_PUBLIC} = ANY(ks.access)
          JOIN assistants a ON a.id = i.assistant_id AND a.tenant_id = va.tenant_id AND va.source_id = ANY(a.source_ids)
          WHERE va.tenant_id = i.tenant_id AND va.id = i.external_id AND NOT va.question_from_visitor)))
    ORDER BY i.rank, i.id`;
  for (const r of rows) {
    // Its first question line rewritten: the earlier wording waits for the check, which writes the new one.
    if (r.origin === "answers" && questionLine(r.question ?? "") !== r.text) continue;
    const item: ItemCandidate = { text: r.text, origin: r.origin, itemId: r.id, language: r.language, targetUrl: r.target_url, hidden: r.hidden };
    const to = r.origin === "feed" ? (byFeed.get(r.source_id ?? "") ?? []) : [r.assistant_id ?? ""];
    for (const id of to) out.get(id)?.push(item);
  }
  return out;
}

/**
 * Items of one origin and language looked at, at most: far more than a list of six needs when some are not
 * answered. The ones after them are neither checked nor shown.
 */
const ITEMS_PER_LIST = 20;

/** One language's feed and verified-answer items, in the order chooseSuggestions takes them (hidden ones not counted). */
export const itemsIn = (items: readonly ItemCandidate[], language: string) => {
  const take = (origin: ItemCandidate["origin"]) => {
    const own = items.filter((i) => i.origin === origin && i.language === language);
    const cut = own.filter((i) => !i.hidden)[ITEMS_PER_LIST - 1];
    return cut ? own.slice(0, own.indexOf(cut) + 1) : own;
  };
  return { feed: take("feed"), answers: take("answers") };
};

/** The assistant has feed or verified-answer items in the language: a version there gets a list of suggestions. */
export const hasItemsIn = (items: readonly ItemCandidate[], language: string): boolean => items.some((i) => i.language === language);

/** A text to check, in the list of one language. */
export interface CheckCandidate {
  language: string;
  text: string;
  origin: SuggestionOrigin;
  /** The page named for it. */
  targetUrl?: string | null;
}

/**
 * Everything the assistant may suggest, to check: typed questions, then the items not hidden. With `answers`, the
 * verified answers the check is about to write stand for the stored ones (hidden as a person left them).
 */
export async function candidatesOf(sql: Tx, a: AssistantRow, answers?: readonly UsedAnswer[]): Promise<CheckCandidate[]> {
  const typed = typedLists(a).flatMap((l) => l.texts.map((text): CheckCandidate => ({ language: l.language, text, origin: "typed" })));
  let all = await loadItems(sql, a);
  if (answers) {
    const hidden = new Set(
      (await sql<{ external_id: string }[]>`
        SELECT external_id FROM suggestion_items WHERE tenant_id = ${a.tenant_id} AND assistant_id = ${a.id} AND origin = 'answers' AND hidden`).map((r) => r.external_id),
    );
    const own = answers.map((u): ItemCandidate => ({ text: u.text, origin: "answers", itemId: u.id, language: u.language, targetUrl: null, hidden: hidden.has(u.id) }));
    all = [...all.filter((i) => i.origin !== "answers"), ...own];
  }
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
  return (await loadChecksOf(sql, tenantId, [assistantId])).get(assistantId)!;
}

/** loadChecks of several assistants of one tenant, in two queries. */
export async function loadChecksOf(sql: Tx, tenantId: string, assistantIds: readonly string[]): Promise<Map<string, Checks>> {
  const ids = [...assistantIds];
  if (!ids.length) return new Map();
  const [rows, runs] = await Promise.all([
    sql<{ assistant_id: string; text_hash: string; answered: boolean; quotes_ready: boolean }[]>`
      SELECT assistant_id, text_hash, answered, quotes_ready FROM suggestion_checks WHERE tenant_id = ${tenantId} AND assistant_id = ANY(${ids})`,
    sql<{ assistant_id: string; checked_at: Date }[]>`SELECT assistant_id, checked_at FROM suggestion_runs WHERE tenant_id = ${tenantId} AND assistant_id = ANY(${ids})`,
  ]);
  const byHash = new Map(ids.map((id) => [id, new Map<string, Checked>()]));
  for (const r of rows) byHash.get(r.assistant_id)?.set(r.text_hash, { answered: r.answered, quotesReady: r.quotes_ready });
  const at = new Map(runs.map((r) => [r.assistant_id, r.checked_at]));
  return new Map(ids.map((id) => [id, { get: (text: string) => byHash.get(id)!.get(textHash(text)), checkedAt: at.get(id) ?? null }]));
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
    out[code] = v.suggestions || hasItemsIn(items, code) ? { ...v, ...choose(v.suggestions ?? [], code) } : v;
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
 * whether a person hid them. The main texts take the items of their language as the public config does: the main
 * language, else each widget's (one list per language of its widgets, named when they differ); a widget in a
 * language with neither shows that language's items under its main texts, listed as that language.
 */
export async function suggestionsView(sql: Tx, a: AssistantRow): Promise<AssistantSuggestions> {
  const [checks, origins, busy, items, widgets] = await Promise.all([
    loadChecks(sql, a.tenant_id, a.id),
    sql<{ language: string; text_hash: string }[]>`
      SELECT language, text_hash FROM suggestion_origins WHERE tenant_id = ${a.tenant_id} AND assistant_id = ${a.id}`,
    checking(sql, a.tenant_id, a.id),
    loadItems(sql, a),
    sql<{ default_locale: string | null }[]>`SELECT DISTINCT default_locale FROM widgets WHERE tenant_id = ${a.tenant_id} AND assistant_id = ${a.id}`,
  ]);
  const copied = new Set(origins.map((o) => `${o.language}\n${o.text_hash}`));
  const main = mainLanguageOf(a);
  const mainIn = [...new Set((widgets.length ? widgets : [{ default_locale: null }]).map((w) => mainTextsLanguage(main, w.default_locale)))].sort();
  const typed = typedLists(a).flatMap((l) => (l.main ? mainIn.map((shown) => ({ ...l, shown })) : [{ ...l, shown: l.language }]));
  // Versions without typed questions but with items of their language list them too, and so do the languages of
  // widgets with neither the main texts nor a version in theirs (their main list takes the items of their language).
  for (const code of [...Object.keys(assistantTextsOf(a)), ...widgets.map((w) => widgetLanguage(w.default_locale))]) {
    if (!mainIn.includes(code) && !typed.some((l) => l.language === code) && hasItemsIn(items, code)) typed.push({ language: code, main: false, texts: [], shown: code });
  }
  const lists = typed.map((l) => {
    const own: ViewItem[] = l.texts.map((text) => ({ text, origin: copied.has(`${l.language}\n${textHash(text)}`) ? "top-question" : "typed" }));
    const extra = itemsIn(items, l.shown);
    const shownWith = (mode: AnswerMode) => new Set(chooseSuggestions<ViewItem>({ typed: own, ...extra }, (t) => checks.get(t), mode).map((c) => c.item));
    const [model, quotes] = [shownWith("model"), shownWith("quotes")];
    return {
      language: l.main && !main ? (mainIn.length > 1 ? l.shown : null) : l.language || null,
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
