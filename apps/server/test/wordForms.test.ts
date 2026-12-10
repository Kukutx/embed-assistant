/**
 * Keyword search and word forms: a question clearly written in Italian, Spanish, Portuguese, French or
 * German searches its words without their ending of number and gender ("documenti" finds
 * "documentazione"); English, unclear and short questions search as before, and short roots never fold.
 * Pure checks, then the keyword search in Postgres (no vectors), where a question must cover more than a
 * third of its words.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { lexicalRecall } from "../src/evals/evals.js";
import { groupByKeywords, type QuestionStat } from "../src/insights/topics.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { coversQuestion, retrieve } from "../src/knowledge/retrieve.js";
import { foldLanguage, queryParts, queryTokens, searchTokens, stem, termMatches, toTsQuery } from "../src/knowledge/tokenize.js";
import { createLogger } from "../src/lib/log.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");

/** The two questions of the online server (2026-12-10): the first found nothing, the second the right section. */
const SAD_QUESTIONS = ["Che documenti mi servono per la sad?", "Che documentazione serve per la sad?"];
const SAD = {
  title: "Richiesta Servizio Assistenza Domiciliare (SAD)",
  heading: "Cosa serve",
  content: "Domanda firmata dal richiedente con allegata la documentazione: verbale di invalidità, copia della carta d'identità, attestazione ISEE.",
};

/** Whether the keyword search keeps a passage for the question without vectors (as retrieve() does). */
function kept(question: string, p: { title: string; heading: string; content: string }): boolean {
  const terms = queryTokens(question);
  const words = new Set(searchTokens(`${p.title} ${p.heading} ${p.content}`));
  return coversQuestion(terms.filter((t) => termMatches(t, words)).length, terms.length);
}

describe("word forms in the keyword search", () => {
  it("finds the «Cosa serve» section for both SAD questions", () => {
    expect(SAD_QUESTIONS.map(foldLanguage)).toEqual(["it", "it"]);
    expect(queryTokens(SAD_QUESTIONS[0]!)).toEqual(["document", "servon", "sad"]);
    expect(toTsQuery(queryTokens(SAD_QUESTIONS[0]!))).toBe("document:* | servon:* | sad:*");
    for (const q of SAD_QUESTIONS) expect(kept(q, SAD), q).toBe(true);
    // Before, "documenti" did not find "documentazione": one word of three was too few.
    expect(kept(SAD_QUESTIONS[0]!, { ...SAD, content: SAD.content.replace("documentazione", "modulistica") })).toBe(false);
  });

  it("folds the endings of the question's own language, only when the question clearly shows it", () => {
    expect(queryTokens("Quali sono i requisiti per le case popolari?")).toEqual(["requisit", "case", "popolar"]);
    expect(queryTokens("¿Dónde puedo pagar las facturas?")).toEqual(["pagar", "factur"]);
    expect(queryTokens("Onde posso renovar os documentos?")).toEqual(["renovar", "document"]);
    expect(queryTokens("Où trouver les horaires de la mairie ?")).toEqual(["trouver", "horair", "mairie"]);
    expect(queryTokens("Quelle est la démarche pour une carte grise ?")).toEqual(["démarch", "carte", "grise"]);
    expect(queryTokens("Wie kann ich die Gebühren bezahlen?")).toEqual(["gebühr", "bezahl"]);
    // English keeps its own suffixes; other languages' endings would cut it: "police" would find "policy".
    expect(foldLanguage("Where is the police office?")).toBeNull();
    expect(queryTokens("Where is the police office?")).toEqual(["police", "office"]);
    expect(termMatches(stem("police", foldLanguage("Where is the police office?")), new Set(["policy"]))).toBe(false);
    // Short or unclear questions, and other scripts, search as before.
    for (const q of ["casa popolare", "documenti sad", "orari biblioteca", "住民票はどこで取れますか"]) {
      expect(foldLanguage(q), q).toBeNull();
      expect(queryTokens(q), q).toEqual(queryTokens(q, null));
    }
  });

  it("never folds to a root of fewer than 6 letters, nor words with digits", () => {
    // Short roots start unrelated words: "domani" as "doman" would find "domanda", "eventi" as "event" "eventuali",
    // "comune" as "comun" "comunicazione", "parchi" as "parc" "parcheggio".
    const words = [["domani", "it"], ["eventi", "it"], ["comune", "it"], ["parchi", "it"], ["orario", "it"], ["kinder", "de"], ["mairie", "fr"], ["meses", "es"], ["casa", "it"], ["tari2024", "it"]] as const;
    for (const [w, lang] of words) expect(stem(w, lang), w).toBe(stem(w));
    expect(termMatches(stem("domani", "it"), new Set(["domanda"]))).toBe(false);
    expect(termMatches(stem("eventi", "it"), new Set(["eventuali"]))).toBe(false);
    expect(termMatches(stem("comune", "it"), new Set(["comunicazione"]))).toBe(false);
  });

  it("finds every word the question's words found before: a folded term starts the term of before", () => {
    const words: Record<string, string[]> = {
      it: ["documenti", "documentazione", "pratiche", "biblioteche", "certificati", "servizio", "residenza", "giudici", "cookies", "online", "scuola", "parchi"],
      es: ["documentos", "facturas", "ciudades", "luces", "veces", "meses", "basura", "impuestos"],
      pt: ["documentos", "mulheres", "cidades", "informações", "jornais", "taxas"],
      fr: ["horaires", "mairie", "déchets", "travaux", "inscriptions", "demandes"],
      de: ["gebühren", "zahlungen", "schulen", "kindern", "anmeldung", "rathaus", "größten"],
    };
    for (const [lang, list] of Object.entries(words)) {
      for (const w of list) {
        const before = stem(w);
        const now = stem(w, lang);
        expect(before.startsWith(now), `${lang} ${w}: ${now} / ${before}`).toBe(true);
        expect(now.length, `${lang} ${w}`).toBeGreaterThanOrEqual(Math.min(6, before.length));
      }
    }
  });

  it("judges quoted passages with the same words as the search", () => {
    expect(queryParts(SAD_QUESTIONS[0]!).words).toEqual(["document", "sad"]);
    expect(queryParts("documenti sad").words).toEqual(["documenti", "sad"]);
  });

  it("compares two texts alike when asked to (no language's endings): evaluations and question groups as before", () => {
    expect(queryTokens(SAD_QUESTIONS[0]!, null)).toEqual(["documenti", "servono", "sad"]);
    // A short text shows no language and a sentence does: each folded by its own, "biblioteca" would not meet "bibliotec".
    expect(lexicalRecall("La biblioteca comunale apre alle nove.", "biblioteca")).toBe(1);
    const stat = (text: string): QuestionStat => ({ text, count: 1, conversations: new Set([text]), unanswered: 0, downvoted: 0, handoffs: 0, privacy: "external" });
    expect(groupByKeywords([stat("biblioteca"), stat("Quando apre la biblioteca comunale?")])).toHaveLength(1);
  });
});

describe.skipIf(!DB)("word forms in the keyword search (postgres)", () => {
  let sql: Sql;
  let tenantId: string;
  let source: string;
  const PAGES = [
    { title: SAD.title, content: `## Cosa si ottiene\n\nAiuto a casa nella cura della persona.\n\n## ${SAD.heading}\n\n${SAD.content}` },
    { title: "Richiesta di cambio residenza", content: "## Come fare\n\nCompila la dichiarazione entro 20 giorni dal trasloco." },
    { title: "Iscrizione alla mensa scolastica", content: "## A chi è rivolto\n\nAlle famiglie degli alunni che vogliono iscrivere i figli al servizio di mensa." },
  ];

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Comune");
    source = (await createSource(sql, tenantId, { name: "Portale", type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
    for (const [i, p] of PAGES.entries()) {
      await upsertDocument({ sql, log, embeddings: null, allowPrivate: true }, { id: source, tenant_id: tenantId, access: ["public"] }, { externalId: `p${i}`, title: p.title, url: null, content: p.content });
    }
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("both SAD questions get the «Cosa serve» passage first, without vectors", async () => {
    for (const q of SAD_QUESTIONS) {
      const found = await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds: [source], access: ["public"], query: q });
      expect(found[0]?.title, q).toBe(SAD.title);
      expect(found[0]?.content, q).toContain("documentazione");
    }
  });
});
