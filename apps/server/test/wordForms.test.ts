/**
 * Keyword search and word forms: a question clearly written in Italian, Spanish, Portuguese, French or
 * German also has its words without their ending of number and gender ("documenti" as "document…" finds
 * "documentazione"). A search without vector hits keeps what the words as written find, in their order, and
 * adds after them what only these forms find; a search with vector hits is unchanged. English, unclear and
 * short questions, and short roots, never fold. Answers that only quote passages count a root in a title
 * only as a form of the same word. Pure checks, then the search in Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { passageMatch } from "../src/knowledge/relevance.js";
import { coversQuestion, retrieve, withWordForms } from "../src/knowledge/retrieve.js";
import { foldLanguage, queryParts, queryTokens, searchTokens, stem, termMatches, toTsQuery } from "../src/knowledge/tokenize.js";
import { createLogger } from "../src/lib/log.js";
import type { EmbeddingModel } from "../src/models/types.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");

/** The two questions of the online server (2026-12-10): only the second got the «Cosa serve» section. */
const SAD_QUESTIONS = ["Che documenti mi servono per la sad?", "Che documentazione serve per la sad?"];
const SAD = {
  title: "Richiesta Servizio Assistenza Domiciliare (SAD)",
  heading: "Cosa serve",
  content: "Domanda firmata dal richiedente con allegata la documentazione: verbale di invalidità, copia della carta d'identità, attestazione ISEE.",
};

/** A question's word forms, as the search makes them. */
const forms = (q: string) => queryTokens(q, foldLanguage(q));

/** Whether a passage holds more than a third of the terms (the keyword search's filter without vectors). */
function covers(terms: string[], p: { title: string; heading: string; content: string }): boolean {
  const words = new Set(searchTokens(`${p.title} ${p.heading} ${p.content}`));
  return coversQuestion(terms.filter((t) => termMatches(t, words)).length, terms.length);
}

describe("word forms in the keyword search", () => {
  it("finds the «Cosa serve» section for both SAD questions by their forms", () => {
    expect(SAD_QUESTIONS.map(foldLanguage)).toEqual(["it", "it"]);
    // The words as written, as before: "documenti" does not find "documentazione", one word of three is too few.
    expect(queryTokens(SAD_QUESTIONS[0]!)).toEqual(["documenti", "servono", "sad"]);
    expect(covers(queryTokens(SAD_QUESTIONS[0]!), SAD)).toBe(false);
    expect(forms(SAD_QUESTIONS[0]!)).toEqual(["document", "servon", "sad"]);
    expect(toTsQuery(forms(SAD_QUESTIONS[0]!))).toBe("document:* | servon:* | sad:*");
    for (const q of SAD_QUESTIONS) expect(covers(forms(q), SAD), q).toBe(true);
  });

  it("keeps the passages the words find, in their order, and adds after them those only the forms find", () => {
    const p = (id: string, content: string) => ({ id, title: "Pagina", heading: "Sezione", content });
    const terms = ["documenti", "sconto", "tari"];
    const formTerms = ["document", "sconto", "tari"];
    const exact = p("a", "documenti per lo sconto tari");
    const weak = p("b", "tari");
    const derived = p("c", "documentazione tari");
    const derived2 = p("d", "documentazione e sconto");
    // The forms' own order puts "c" first; the words' passage stays first, a passage the words drop stays out.
    expect(withWordForms([exact, weak], terms, [derived, exact, derived2, weak], formTerms).map((x) => x.id)).toEqual(["a", "c", "d"]);
    // Without a match of the words, the forms' order.
    expect(withWordForms([], terms, [derived2, derived], formTerms).map((x) => x.id)).toEqual(["d", "c"]);
    // The words' passages are judged by the words: "certificazione" matches the end of "autocertificazione" (2 of 4
    // words), its form "certificazion" does not (1 of 4), and the passage stays.
    const q = "Dove trovo il modulo di certificazione anagrafica?";
    const form = { id: "m", title: "Moduli", heading: null, content: "Scarica il modulo di autocertificazione e consegnalo allo sportello." };
    expect(withWordForms([form], queryTokens(q), [], forms(q)).map((x) => x.id)).toEqual(["m"]);
  });

  it("folds the endings of the question's own language, only when the question clearly shows it", () => {
    expect(forms("Quali sono i requisiti per le case popolari?")).toEqual(["requisit", "case", "popolar"]);
    expect(forms("¿Dónde puedo pagar las facturas?")).toEqual(["pagar", "factur"]);
    expect(forms("Onde posso renovar os documentos?")).toEqual(["renovar", "document"]);
    expect(forms("Quelle est la démarche pour une carte grise ?")).toEqual(["démarch", "carte", "grise"]);
    expect(forms("Wie kann ich die Zahlungen ansehen?")).toEqual(["zahlung", "ansehen"]);
    expect(stem("pratiche", "it")).toBe("pratic");
    expect(termMatches(stem("pratiche", "it"), new Set(["pratica"]))).toBe(true);
    // English keeps its own suffixes; other languages' endings would cut it: "police" would find "policy".
    expect(foldLanguage("Where is the police office?")).toBeNull();
    expect(forms("Where is the police office?")).toEqual(["police", "office"]);
    expect(termMatches(stem("police", foldLanguage("Where is the police office?")), new Set(["policy"]))).toBe(false);
    // Short or unclear questions, and other scripts, search as before.
    for (const q of ["casa popolare", "documenti sad", "orari biblioteca", "住民票はどこで取れますか"]) {
      expect(foldLanguage(q), q).toBeNull();
      expect(forms(q), q).toEqual(queryTokens(q));
    }
  });

  it("never folds to a root shorter than the language's minimum (6 letters, 7 in French and German), nor words with digits", () => {
    // Short roots start unrelated words: "domani" as "doman" would find "domanda", "eventi" as "event" "eventuali",
    // "comune" as "comun" "comunicazione"; French "commune" as "commun" "communication", German "Personen" as "person"
    // "Personalausweis".
    const words = [
      ["domani", "it"], ["eventi", "it"], ["comune", "it"], ["parchi", "it"], ["orario", "it"], ["commune", "fr"], ["mairie", "fr"],
      ["personen", "de"], ["gebühren", "de"], ["meses", "es"], ["casa", "it"], ["tari2024", "it"],
    ] as const;
    for (const [w, lang] of words) expect(stem(w, lang), w).toBe(stem(w));
    expect(termMatches(stem("domani", "it"), new Set(["domanda"]))).toBe(false);
    expect(termMatches(stem("eventi", "it"), new Set(["eventuali"]))).toBe(false);
    expect(termMatches(stem("comune", "it"), new Set(["comunicazione"]))).toBe(false);
    expect(termMatches(stem("commune", "fr"), new Set(["communication"]))).toBe(false);
    expect(termMatches(stem("personen", "de"), new Set(["personalausweis"]))).toBe(false);
  });

  it("finds every word the question's words found before: a folded term starts the term of before", () => {
    const words: Record<string, string[]> = {
      it: ["documenti", "documentazione", "pratiche", "biblioteche", "certificati", "servizio", "residenza", "giudici", "cookies", "online", "scuola", "parchi"],
      es: ["documentos", "facturas", "ciudades", "luces", "veces", "meses", "basura", "impuestos"],
      pt: ["documentos", "mulheres", "cidades", "informações", "jornais", "taxas"],
      fr: ["horaires", "mairie", "déchets", "travaux", "inscriptions", "demandes", "démarche"],
      de: ["gebühren", "zahlungen", "schulen", "kindern", "anmeldungen", "rathaus", "größten"],
    };
    const least: Record<string, number> = { it: 6, es: 6, pt: 6, fr: 7, de: 7 };
    for (const [lang, list] of Object.entries(words)) {
      for (const w of list) {
        const before = stem(w);
        const now = stem(w, lang);
        expect(before.startsWith(now), `${lang} ${w}: ${now} / ${before}`).toBe(true);
        expect(now.length, `${lang} ${w}`).toBeGreaterThanOrEqual(Math.min(least[lang]!, before.length));
      }
    }
  });

  it("is opt-in: without a language every text folds as before (evaluations, question groups, follow-ups)", () => {
    expect(queryTokens(SAD_QUESTIONS[0]!)).toEqual(queryTokens(SAD_QUESTIONS[0]!, null));
    expect(queryParts(SAD_QUESTIONS[0]!).words).toEqual(["documenti", "sad"]);
    expect(queryParts(SAD_QUESTIONS[0]!, "it").words).toEqual(["document", "sad"]);
  });

  it("judges quoted passages by the forms too, but a title only counts a form of the same word", () => {
    const at = (q: string, title: string, heading: string | null, content: string) => passageMatch(q, { title, heading, content, verified: false }, null).topic;
    // The forms of the question's words in the title count fully, as the words themselves.
    expect(at("che documenti servono per la sad?", "Documento unico per la SAD", null, "")).toBe(1);
    // "Zahlung" is a form of "Zahlungen" (no final vowel to drop, so only the root finds it); "ansehen" is nowhere.
    expect(at("Wie kann ich die Zahlungen ansehen?", "Zahlung und Mahnung", null, "")).toBe(0.5);
    // A title word that only starts with the root counts as text (half), never as the title: a page with none of the
    // question's words in its title is not about it.
    expect(at("quanto si paga per occupare il suolo pubblico?", "Richiedere una pubblicazione di matrimonio", "Costi", "Si paga una marca da bollo.")).toBe(0);
    expect(at("quanto si paga per occupare il suolo pubblico?", "Installazione di impianti pubblicitari", "Costi", "Si paga il canone unico.")).toBe(0);
    expect(at("come ottengo l'assegno di maternità?", "Richiedere assegnazione alloggio", "Come fare", "La domanda si presenta online.")).toBe(0);
    expect(at("quali servizi ci sono per i cittadini stranieri?", "Richiesta di cittadinanza italiana", "Descrizione", "Gli stranieri residenti possono chiedere la cittadinanza.")).toBe(0);
    expect(at("come iscrivo mio figlio alla scuola materna?", "Assegno di maternità", "A chi è rivolto", "Alle madri residenti, anche per figli adottati.")).toBe(0);
    // "servizi" is in the heading; "personale" only starts with "person…" and counts as text: (1 + 0.5) / 3.
    expect(at("ci sono servizi per le persone con disabilità?", "Ufficio Personale", "Servizi", "Gestione del personale dipendente.")).toBe(0.5);
    // "tari" in the title; "importanti" counts as text for "importo", "famiglie" is in the text: (1 + 0.5 + 0.5) / 3.
    expect(at("qual è l'importo della tari per una famiglia?", "Informazioni importanti sulla TARI", null, "Le famiglie numerose hanno una riduzione.")).toBe(0.6667);
  });
});

describe.skipIf(!DB)("word forms in the keyword search (postgres)", () => {
  let sql: Sql;
  let tenantId: string;
  let plain: string;
  let embedded: string;
  const PAGES = [
    { title: SAD.title, content: `## Cosa si ottiene\n\nAiuto a casa nella cura della persona.\n\n## ${SAD.heading}\n\n${SAD.content}` },
    { title: "Richiesta di cambio residenza", content: "## Come fare\n\nCompila la dichiarazione entro 20 giorni dal trasloco." },
    { title: "Iscrizione alla mensa scolastica", content: "## A chi è rivolto\n\nAlle famiglie degli alunni che vogliono iscrivere i figli al servizio di mensa." },
    { title: "Documenti per la SAD in sintesi", content: "## Documenti\n\nI documenti per il servizio SAD sono elencati nella pagina del servizio." },
  ];
  /** Vectors: a passage with "documentazione" points elsewhere than everything else, questions included. */
  const vectors: EmbeddingModel = { id: "forms", model: "forms-3", embed: async (texts) => texts.map((t) => (t.includes("documentazione") ? [0, 1, 0] : [1, 0, 0])) };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Comune");
    const source = async (name: string) => (await createSource(sql, tenantId, { name, type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
    [plain, embedded] = [await source("Portale"), await source("Portale con vettori")];
    for (const [i, p] of PAGES.entries()) {
      await upsertDocument({ sql, log, embeddings: null, allowPrivate: true }, { id: plain, tenant_id: tenantId, access: ["public"] }, { externalId: `p${i}`, title: p.title, url: null, content: p.content });
      await upsertDocument({ sql, log, embeddings: vectors, allowPrivate: true }, { id: embedded, tenant_id: tenantId, access: ["public"] }, { externalId: `v${i}`, title: p.title, url: null, content: p.content });
    }
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  const titles = (found: { title: string; heading: string | null }[]) => found.map((x) => `${x.title} › ${x.heading ?? ""}`);

  it("without vectors, the passages the words find stay first and the «Cosa serve» section comes after them", async () => {
    // "documenti" as written finds the summary page; its forms add the section that says "documentazione".
    const first = await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds: [plain], access: ["public"], query: SAD_QUESTIONS[0]! });
    expect(titles(first).slice(0, 2)).toEqual(["Documenti per la SAD in sintesi › Documenti", `${SAD.title} › Cosa serve`]);
    // The other question finds the section by its own words, first.
    const second = await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds: [plain], access: ["public"], query: SAD_QUESTIONS[1]! });
    expect(second[0]?.content).toContain("documentazione");
  });

  it("with an embeddings model that fails, the search is without vectors and uses the forms", async () => {
    const down: EmbeddingModel = { id: "down", model: "forms-3", embed: async () => Promise.reject(new Error("provider down")) };
    for (const minSimilarity of [0, 0.5]) {
      const found = await retrieve(sql, { embeddings: down, minSimilarity }, log, { tenantId, sourceIds: [embedded], access: ["public"], query: SAD_QUESTIONS[0]! });
      expect(titles(found), String(minSimilarity)).toContain(`${SAD.title} › Cosa serve`);
    }
  });

  it("when the similarity threshold leaves no passage, the question is off-topic: no word forms", async () => {
    const at = (embeddings: EmbeddingModel | null, minSimilarity: number) =>
      retrieve(sql, { embeddings, minSimilarity }, log, { tenantId, sourceIds: [embedded], access: ["public"], query: SAD_QUESTIONS[0]! });
    // The question's vector is far from every passage (cosine 0): below 0.5, the vector search keeps none.
    const far: EmbeddingModel = { id: "far", model: "forms-3", embed: async (texts) => texts.map(() => [0, 0, 1]) };
    const offTopic = await at(far, 0.5);
    expect(titles(offTopic)).toContain("Documenti per la SAD in sintesi › Documenti");
    expect(titles(offTopic)).not.toContain(`${SAD.title} › Cosa serve`);
    // The same question without a model, or with a model no passage has vectors of, compared nothing: forms.
    const other: EmbeddingModel = { id: "other", model: "other-3", embed: async (texts) => texts.map(() => [0, 0, 1]) };
    for (const [name, model] of [["no model", null], ["no vectors of the model", other]] as const) {
      expect(titles(await at(model, 0.5)), name).toContain(`${SAD.title} › Cosa serve`);
    }
  });

  it("with vector hits, the keyword search is as before: no word forms", async () => {
    // Vectors at 0.5 leave out the section; as written, the question's words do not cover it either.
    const found = await retrieve(sql, { embeddings: vectors, minSimilarity: 0.5 }, log, { tenantId, sourceIds: [embedded], access: ["public"], query: SAD_QUESTIONS[0]! });
    expect(found.length).toBeGreaterThan(0);
    expect(found.some((x) => x.content.includes("documentazione"))).toBe(false);
  });
});
