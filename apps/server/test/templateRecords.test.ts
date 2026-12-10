/**
 * Near copies of one source, told apart by the question's words: ten offices of a council made from
 * one template (the same address, phone and booking sentence, each with its own name and e-mail),
 * read from an `api` source and crawled as pages. A question naming an office's e-mail or name gets
 * that office, a fuller office page does not replace it, and a follow-up search can still reach an
 * office set aside. Otherwise one passage is kept as before: for a booking question, for true copies
 * (an item listed twice, a page under two or three addresses, a print version, the same summary on
 * a home page and a listing), for verified answers that share their answer, and same-named sections
 * keep their bound.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiSourceConfig } from "@m-ai-a/protocol";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { saveAnswer } from "../src/knowledge/answers.js";
import { storedSettings } from "../src/knowledge/connectors/jsonApi.js";
import { ingestSource, upsertDocument } from "../src/knowledge/ingest.js";
import { retrieve, SECTION_COPIES, type SearchModels } from "../src/knowledge/retrieve.js";
import { createLogger } from "../src/lib/log.js";
import type { EmbeddingModel, SourcePassage } from "../src/models/types.js";
import { knowledgeSearch } from "../src/runs/answer.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger("silent");

const ADDRESS = "Piazza della Torre 1, 98765 Valdoro";
const PHONE = "0999 111 2233";
const BOOKING = "Per prenotare un appuntamento con l'ufficio usa il servizio online del portale oppure chiama il centralino dal lunedì al venerdì dalle 9 alle 12.";
/** Ten offices: the same template, each with its own name and e-mail (and its own description further down). */
const OFFICES = [
  ["Anagrafe", "anagrafe", "Carte d'identità, residenze, certificati anagrafici e cambi di indirizzo."],
  ["Biblioteca", "biblioteca", "Prestito di libri, sala studio, laboratori per ragazzi e prestito interbibliotecario."],
  ["Tributi", "tributi", "Tassa sui rifiuti, IMU, canone unico e rimborsi delle imposte locali."],
  ["Servizi sociali", "servizisociali", "Contributi alle famiglie, assistenza domiciliare e sostegno agli anziani."],
  ["Lavori pubblici", "lavoripubblici", "Manutenzione di strade, scuole, illuminazione pubblica e cantieri."],
  ["Polizia locale", "polizialocale", "Permessi di sosta, verbali, incidenti stradali e oggetti smarriti."],
  ["Protocollo", "protocollo", "Ricezione della posta, istanze in carta e accesso agli atti."],
  ["Sviluppo economico", "sviluppo", "Commercio, mercati, attività produttive e sportello unico per le imprese."],
  ["Istruzione", "istruzione", "Iscrizioni alla mensa, trasporto scolastico e asili nido."],
  ["Cultura e turismo", "cultura", "Eventi, manifestazioni, patrocini e informazioni turistiche."],
].map(([name, user, about], i) => ({ nid: i + 1, title: name!, email: `${user}@comune.example.it`, about: about! }));

/** The library's first section says a little more, so it is the fullest of them. */
const extra = (title: string) => (title === "Biblioteca" ? " La sala studio al primo piano resta aperta anche il sabato mattina." : "");
const slug = (title: string) => title.toLowerCase().replace(/[^a-z]+/g, "-");
/** An office page as a site's template makes it: the first section holds the shared details. */
const officePage = (o: (typeof OFFICES)[number], title = `Ufficio ${o.title}`) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>` +
  `<p>Ufficio del Comune. Indirizzo: ${ADDRESS}. Telefono: ${PHONE}. Email: ${o.email}. ${BOOKING}${extra(o.title)}</p>` +
  `<h2>Cosa fa</h2><p>${o.about}</p></main></body></html>`;

/** A sync of a dozen local pages, on a busy machine. */
const SYNC_TIMEOUT = 180_000;

/** The offices whose own e-mail is in the passages a search found. */
const offices = (found: SourcePassage[]) => OFFICES.filter((o) => found.some((p) => p.content.includes(o.email))).map((o) => o.title);

/** The same vector for every text: the search by meaning finds every passage, at the same distance. */
const flat: EmbeddingModel = { id: "flat", model: "flat-4", embed: async (texts) => texts.map(() => [0.5, 0.5, 0.5, 0.5]) };

describe.skipIf(!DB)("near copies of one source", () => {
  let sql: Sql;
  let site: Server;
  let base: string;
  /** Items the API lists; one test adds an office listed twice. */
  let items: Record<string, unknown>[] = OFFICES.map((o) => ({ ...o, address: ADDRESS, phone: PHONE, extra: extra(o.title) }));
  const deps = () => ({ sql, log, embeddings: null, allowPrivate: true });

  beforeAll(async () => {
    site = createServer((rq, rs) => {
      const url = rq.url ?? "/";
      const html = (body: string) => rs.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
      if (url === "/api/uffici") return void rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(items));
      if (url === "/sitemap.xml") {
        const pages = [...OFFICES.map((o) => `/uffici/${slug(o.title)}`), "/node/3", "/uffici/servizi-sociali/stampa"];
        return void rs.writeHead(200, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${pages.map((p) => `<url><loc>${base}${p}</loc></url>`).join("")}</urlset>`);
      }
      // True copies: the Tributi page under a second address, and the print version of Servizi sociali.
      if (url === "/node/3") return html(officePage(OFFICES[2]!));
      if (url === "/uffici/servizi-sociali/stampa") return html(officePage(OFFICES[3]!, "Ufficio Servizi sociali (versione stampabile)"));
      const office = OFFICES.find((o) => url === `/uffici/${slug(o.title)}`);
      if (office) return html(officePage(office));
      rs.writeHead(404).end();
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
  });

  afterAll(async () => {
    site?.close();
    await sql?.end({ timeout: 5 });
  });

  /** A tenant with the offices as an `api` source or as crawled pages, read once. */
  async function source(kind: "api" | "pages") {
    const tenantId = await createTenant(sql, `Comune (${kind})`);
    const config =
      kind === "api"
        ? storedSettings(
            ApiSourceConfig.parse({
              itemsPath: "",
              bodyFormat: "html",
              fields: { id: "nid", title: "title", body: ["about"] },
              // Like an admin's template for offices: the shared details in the first section.
              template: `<h1>Ufficio {{title}}</h1><p>Ufficio del Comune. Indirizzo: {{address}}. Telefono: {{phone}}. Email: {{email}}. ${BOOKING}{{extra}}</p><h2>Cosa fa</h2><p>{{about}}</p>`,
            }),
            [],
          )
        : null;
    const src = await createSource(sql, tenantId, {
      name: kind === "api" ? "Uffici (API)" : "Uffici (sito)",
      type: kind === "api" ? "api" : "sitemap",
      url: kind === "api" ? `${base}/api/uffici` : `${base}/sitemap.xml`,
      access: ["public"],
      maxPages: 100,
      config,
    });
    await ingestSource(deps(), tenantId, src.id);
    const [state] = await sql<{ status: string; n: number }[]>`
      SELECT s.status, (SELECT count(*)::int FROM documents d WHERE d.source_id = s.id) AS n FROM knowledge_sources s WHERE s.id = ${src.id}`;
    expect(state).toMatchObject({ status: "succeeded" });
    const ask = (query: string, o: { models?: SearchModels; exclude?: string[]; limit?: number } = {}) =>
      retrieve(sql, o.models ?? { embeddings: null }, log, { tenantId, sourceIds: [src.id], access: ["public"], query, ...(o.exclude ? { exclude: o.exclude } : {}), ...(o.limit ? { limit: o.limit } : {}) });
    return { tenantId, sourceId: src.id, documents: state!.n, ask };
  }

  /** A tenant with one manual source holding these documents ([title, markdown, external id?]). */
  async function manual(name: string, docs: [string, string, string?][]) {
    const tenantId = await createTenant(sql, name);
    const src = await createSource(sql, tenantId, { name, type: "manual", url: null, access: ["public"], maxPages: 100 });
    for (const [title, content, ext] of docs) await upsertDocument(deps(), { id: src.id, tenant_id: tenantId, access: ["public"] }, { externalId: ext ?? title, title, url: null, content });
    const ask = (query: string, o: { models?: SearchModels; limit?: number } = {}) =>
      retrieve(sql, o.models ?? { embeddings: null }, log, { tenantId, sourceIds: [src.id], access: ["public"], query, ...(o.limit ? { limit: o.limit } : {}) });
    return { tenantId, sourceId: src.id, ask };
  }

  for (const kind of ["api", "pages"] as const) {
    describe(kind === "api" ? "ten offices as items of an api source" : "ten offices as crawled pages", () => {
      let s: Awaited<ReturnType<typeof source>>;
      beforeAll(async () => {
        s = await source(kind);
        // Every office was read (the copies of two of them too, as pages).
        expect(s.documents).toBe(OFFICES.length + (kind === "pages" ? 2 : 0));
      }, SYNC_TIMEOUT);

      it("finds the office whose e-mail the question names, first and alone among the offices", async () => {
        for (const o of OFFICES) {
          const found = await s.ask(`A chi scrivo all'indirizzo ${o.email}?`);
          expect(offices(found)).toEqual([o.title]);
          expect(found[0]!.content).toContain(o.email);
        }
      });

      it("gives both offices a question names", async () => {
        expect(offices(await s.ask("Anagrafe e Tributi: email"))).toEqual(["Anagrafe", "Tributi"]);
      });

      it("gives one office for a question about booking an appointment", async () => {
        const found = await s.ask("Come prenoto un appuntamento con l'ufficio?");
        expect(found.filter((p) => p.content.includes(BOOKING))).toHaveLength(1);
        expect(offices(found)).toHaveLength(1);
      });

      it("finds the office by its e-mail when every office is among the vector results", async () => {
        await sql`UPDATE chunks SET embedding = '[0.5,0.5,0.5,0.5]'::vector, embedding_model = 'flat-4', embedding_dim = 4 WHERE source_id = ${s.sourceId}`;
        try {
          const o = OFFICES[7]!;
          const found = await s.ask(`Qual è l'email dell'ufficio ${o.title}? ${o.email}`, { models: { embeddings: flat } });
          // Next to the office the search by meaning ranks first (all are as near), not instead of it.
          expect(offices(found)).toContain(o.title);
          expect(offices(found).length).toBeLessThanOrEqual(2);
        } finally {
          await sql`UPDATE chunks SET embedding = NULL, embedding_model = NULL, embedding_dim = NULL WHERE source_id = ${s.sourceId}`;
        }
      });

      it("lets a follow-up search find an office the first search set aside", async () => {
        const first = await s.ask("Come prenoto un appuntamento con l'ufficio?", { limit: 2 });
        // An office set aside as a copy of the one given.
        const aside = OFFICES.find((o) => first.some((p) => (p.copies ?? []).some((c) => c.content.includes(o.email))))!;
        expect(aside).toBeDefined();
        const sources = [...first];
        const search = knowledgeSearch(sources, (q, exclude) => s.ask(q, { exclude }));
        const { fresh } = await search(`Qual è l'email dell'ufficio ${aside.title}? ${aside.email}`);
        expect(offices(fresh)).toEqual([aside.title]);
      });
    });
  }

  it("keeps one passage of an office the API lists twice", async () => {
    const twice = OFFICES[0]!;
    items = [...items, { ...items[0], nid: 101 }];
    try {
      const s = await source("api");
      expect(s.documents).toBe(OFFICES.length + 1);
      const found = await s.ask(`A chi scrivo all'indirizzo ${twice.email}?`);
      expect(found.filter((p) => p.content.includes(twice.email))).toHaveLength(1);
    } finally {
      items = items.slice(0, OFFICES.length);
    }
  }, SYNC_TIMEOUT);

  it("keeps one passage of a page under two addresses, and of a page and its print version", async () => {
    const s = await source("pages");
    expect(s.documents).toBe(OFFICES.length + 2);
    for (const o of [OFFICES[2]!, OFFICES[3]!]) {
      const found = await s.ask(`A chi scrivo all'indirizzo ${o.email}?`);
      expect(found.filter((p) => p.content.includes(o.email))).toHaveLength(1);
    }
  }, SYNC_TIMEOUT);

  it("keeps the bound on a same-named section repeated on many pages, also when each names its page", async () => {
    const s = await manual("Comune (sezioni)", [
      ...["Tassa sui rifiuti", "Imposta municipale", "Canone unico", "Lampade votive", "Passi carrabili", "Diritti di affissione"].map((service): [string, string] => [
        service,
        `# ${service}\n\nCome pagare online.\n\n## Contatti\n\nPer ${service.toLowerCase()} rivolgersi all'ufficio tributi del Comune: telefono 0999 111 2234 dal lunedì al venerdì, email tributi@comune.example.it, sportello al piano terra del municipio in piazza.`,
      ]),
      ["Ufficio tributi", "# Ufficio tributi\n\nL'ufficio tributi gestisce le imposte locali di cittadini e imprese. Telefono 0999 111 2234 la mattina."],
    ]);
    const found = await s.ask("telefono dell'ufficio tributi", { limit: 4 });
    expect(found.filter((p) => p.heading?.endsWith("Contatti"))).toHaveLength(1 + SECTION_COPIES);
    expect(found.map((p) => p.title)).toContain("Ufficio tributi");
  });

  describe("cases of the review of 1.0.46", () => {
    const NAMES = OFFICES.map((o) => o.title);
    const mail = (o: string) => `${o.toLowerCase().replace(/[^a-z]+/g, "")}@comune.example.it`;
    const officeText = (o: string, tail = "") =>
      `# Ufficio ${o}\n\nUfficio del Comune. Indirizzo: ${ADDRESS}. Telefono: ${PHONE}. Email: ${mail(o)}. ${BOOKING}${tail}\n\n## Responsabile\n\nIl responsabile dell'ufficio ${o.toLowerCase()} riceve su appuntamento.`;
    const named = (found: SourcePassage[]) => NAMES.filter((o) => found.some((p) => p.content.includes(mail(o))));
    const officeDocs = (extraDocs: [string, string, string?][] = [], text = officeText) => [...NAMES.map((o): [string, string] => [`Ufficio ${o}`, text(o)]), ...extraDocs];

    it("A: keeps one passage of a summary on the article, the home page and the listing", async () => {
      const S =
        "Da lunedì 15 dicembre via Roma resterà chiusa al traffico tra piazza Garibaldi e via Manzoni per la sostituzione delle tubature dell'acquedotto. I residenti potranno raggiungere i garage dalle 18 alle 7 del mattino.";
      const T = "Chiusura di via Roma per i lavori alla rete idrica";
      const article = `# ${T}\n\nPubblicato il 05/12/2026\n\n${S}\n\nLe linee di autobus 3 e 5 seguiranno un percorso alternativo lungo viale Europa. Per informazioni sui lavori scrivere all'ufficio tecnico.`;
      const pages = (card: string): [string, string][] => [
        [T, article],
        ["Home", `# Home\n\n## In evidenza\n\n### ${card}\n\n05/12/2026 · ${S} Leggi di più\n\n## Eventi\n\n### Mercatino di Natale\n\nIn piazza Garibaldi ogni domenica di dicembre, dalle 9 alle 19, con le bancarelle degli artigiani.`],
        ["Notizie", `# Notizie\n\n### ${card}\n\n05/12/2026 · ${S} Leggi di più\n\n### Nuovi orari della biblioteca\n\nDal 1 gennaio la biblioteca civica apre anche il sabato pomeriggio dalle 14 alle 18.`],
      ];
      const summary = (found: SourcePassage[]) => found.filter((p) => p.content.includes("piazza Garibaldi e via Manzoni")).length;
      // Card titles cut short (no heading names the article), then whole.
      const cut = await manual("A", pages("Chiusura di via Roma per i lavori…"));
      expect(summary(await cut.ask("Quando chiude via Roma per i lavori?"))).toBe(1);
      const whole = await manual("A2", pages(T));
      expect(summary(await whole.ask("Quando chiude via Roma per i lavori?"))).toBe(1);
      // A listing's entry for the article stays a copy, even when the question names the listing.
      expect(summary(await whole.ask("Notizie e avvisi su via Roma e i lavori"))).toBe(1);
    });

    it("B: keeps one passage of an office under two addresses, also when only the update date differs", async () => {
      const q = `A chi scrivo all'indirizzo ${mail("Anagrafe")}?`;
      const same = await manual("B1", officeDocs([["Ufficio Anagrafe", officeText("Anagrafe"), "old-anagrafe"]]));
      expect((await same.ask(q)).filter((p) => p.content.includes(mail("Anagrafe")))).toHaveLength(1);
      const dated = await manual("B2", [
        ...NAMES.map((o): [string, string] => [`Ufficio ${o}`, officeText(o, o === "Anagrafe" ? " Pagina aggiornata il 03/12/2026." : "")]),
        ["Ufficio Anagrafe", officeText("Anagrafe", " Pagina aggiornata il 28/11/2026."), "old-anagrafe"],
      ]);
      expect((await dated.ask(q)).filter((p) => p.content.includes(mail("Anagrafe")))).toHaveLength(1);
    });

    it("C: gives both offices a question names and nothing else", async () => {
      const s = await manual("C", officeDocs());
      expect(named(await s.ask("Anagrafe e Tributi"))).toEqual(["Anagrafe", "Tributi"]);
      expect(named(await s.ask("Anagrafe e Tributi: email"))).toEqual(["Anagrafe", "Tributi"]);
      await sql`UPDATE chunks SET embedding = '[0.5,0.5,0.5,0.5]'::vector, embedding_model = 'flat-4', embedding_dim = 4 WHERE source_id = ${s.sourceId}`;
      expect(named(await s.ask("Anagrafe e Tributi", { models: { embeddings: flat } }))).toEqual(["Anagrafe", "Tributi"]);
    });

    it("D4: keeps the passage a question in two parts needs, when the offices are nearer to it", async () => {
      const payments = "# Pagamenti allo sportello\n\nAllo sportello si paga solo con PagoPA: porta la ricevuta del pagamento stampata o sul telefono, i contanti non sono accettati.";
      const s = await manual("D4", officeDocs([["Pagamenti allo sportello", payments], ["Notizie", "# Notizie\n\nIl mercato settimanale si sposta in piazza Garibaldi da gennaio."]], (o) => officeText(o).split("\n\n## ")[0]!));
      // By meaning the offices come first, then the payments, then the rest.
      await sql`UPDATE chunks SET embedding = '[1,0.3,0,0]'::vector, embedding_model = 'kw-4', embedding_dim = 4 WHERE source_id = ${s.sourceId}`;
      await sql`UPDATE chunks c SET embedding = '[0.6,0.6,0,0]'::vector FROM documents d WHERE d.id = c.document_id AND c.source_id = ${s.sourceId} AND d.title = 'Pagamenti allo sportello'`;
      const near: EmbeddingModel = { id: "kw", model: "kw-4", embed: async (texts) => texts.map(() => [1, 0.5, 0, 0]) };
      const found = await s.ask("Come prenoto un appuntamento con l'ufficio? Devo portare la ricevuta del pagamento?", { models: { embeddings: near } });
      expect(found.map((p) => p.title)).toContain("Pagamenti allo sportello");
      expect(named(found)).toHaveLength(1);
    });

    it("E: keeps one of three verified answers with the same answer", async () => {
      const tenantId = await createTenant(sql, "E");
      const src = await createSource(sql, tenantId, { name: "Risposte", type: "answers", url: null, access: ["public"], maxPages: 100 });
      const answer = "La carta d'identità elettronica si rinnova all'Anagrafe su appuntamento, prenotabile sul portale del Comune; servono una fototessera recente, la vecchia carta e il pagamento di 22,21 euro.";
      for (const question of ["Come rinnovo la carta d'identità?", "La mia carta d'identità è scaduta: cosa devo fare?", "Quanto costa rinnovare la carta d'identità elettronica?"]) {
        await saveAnswer(deps(), { id: src.id, tenant_id: tenantId, access: ["public"] }, { question, answer }, "staff");
      }
      for (const query of ["rinnovo carta d'identità", "carta d'identità scaduta, quanto costa rinnovare?", "Quanto costa rinnovare la carta d'identità?"]) {
        const found = await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds: [src.id], access: ["public"], query });
        expect(found.filter((p) => p.content.includes("22,21 euro"))).toHaveLength(1);
      }
    });

    it("G: gives the office the question names when the offices' text is the same and only their name differs", async () => {
      const shared = (o: string) => `# Ufficio ${o}\n\nUfficio del Comune. Indirizzo: ${ADDRESS}. Telefono: ${PHONE}. ${BOOKING}`;
      const s = await manual("G", officeDocs([], shared));
      const heads = (found: SourcePassage[]) => found.filter((p) => p.content.includes(BOOKING)).map((p) => p.heading);
      // One passage, the named office's, whichever office the search ranks first.
      expect(heads(await s.ask("Come prenoto un appuntamento con l'ufficio tributi?"))).toEqual(["Ufficio Tributi"]);
      expect(heads(await s.ask("Come prenoto un appuntamento con l'ufficio?"))).toHaveLength(1);
      expect((heads(await s.ask("Appuntamento con Anagrafe e Tributi")) as string[]).sort()).toEqual(["Ufficio Anagrafe", "Ufficio Tributi"]);
    });

    it("keeps the copy rule across sources: two offices' pages in two sources stay one passage", async () => {
      const tenantId = await createTenant(sql, "Due fonti");
      const ids: string[] = [];
      for (const o of ["Anagrafe", "Tributi"]) {
        const src = await createSource(sql, tenantId, { name: o, type: "manual", url: null, access: ["public"], maxPages: 100 });
        await upsertDocument(deps(), { id: src.id, tenant_id: tenantId, access: ["public"] }, { externalId: o, title: `Ufficio ${o}`, url: null, content: officeText(o).split("\n\n## ")[0]! });
        ids.push(src.id);
      }
      const found = await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds: ids, access: ["public"], query: "Anagrafe e Tributi" });
      expect(named(found)).toHaveLength(1);
    });

    it("F: keeps one passage of an office stored under three addresses", async () => {
      const s = await manual("F", officeDocs([["Ufficio Anagrafe", officeText("Anagrafe"), "node-1"], ["Ufficio Anagrafe", officeText("Anagrafe"), "amministrazione"]]));
      const first = (found: SourcePassage[], o: string) => found.filter((p) => p.content.includes(mail(o))).length;
      const booking = await s.ask("Come prenotare un appuntamento con l'ufficio anagrafe?");
      expect(first(booking, "Anagrafe")).toBe(1);
      expect(named(booking)).toEqual(["Anagrafe"]);
      const tributi = await s.ask(`A chi scrivo all'indirizzo ${mail("Tributi")}?`);
      expect(named(tributi)).toEqual(["Tributi"]);
    });
  });
});
