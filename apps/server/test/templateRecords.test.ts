/**
 * Records made from one template: ten offices of a council with the same address, phone and booking
 * sentence, each with its own name and e-mail, read from an `api` source and crawled as pages. Search
 * keeps each office's passage instead of taking them for copies of one another, follow-up searches
 * too, and still keeps one of true copies (an item listed twice, a page under two addresses, a page
 * and its print version). A same-named section repeated on many pages keeps its bound.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiSourceConfig } from "@m-ai-a/protocol";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { storedSettings } from "../src/knowledge/connectors/jsonApi.js";
import { ingestSource, upsertDocument } from "../src/knowledge/ingest.js";
import { retrieve, SECTION_COPIES, type SearchModels } from "../src/knowledge/retrieve.js";
import { createLogger } from "../src/lib/log.js";
import type { EmbeddingModel, SourcePassage } from "../src/models/types.js";
import { knowledgeSearch } from "../src/runs/answer.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger("silent");

const ADDRESS = "Piazza del Municipio 1, 24065 Lovere";
const PHONE = "035 983 6200";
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

/** The library's first section says a little more, so it is the fullest of them (it was the one kept on the demo). */
const extra = (title: string) => (title === "Biblioteca" ? " La sala studio al primo piano resta aperta anche il sabato mattina." : "");
const slug = (title: string) => title.toLowerCase().replace(/[^a-z]+/g, "-");
/** An office page as a site's template makes it: the first section holds the shared details. */
const officePage = (o: (typeof OFFICES)[number], title = `Ufficio ${o.title}`) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>` +
  `<p>Ufficio del Comune. Indirizzo: ${ADDRESS}. Telefono: ${PHONE}. Email: ${o.email}. ${BOOKING}${extra(o.title)}</p>` +
  `<h2>Cosa fa</h2><p>${o.about}</p></main></body></html>`;

/** A sync of a dozen local pages, on a busy machine. */
const SYNC_TIMEOUT = 180_000;

/** The chunks a search found that hold an office's own e-mail, by office. */
const offices = (found: SourcePassage[]) => OFFICES.filter((o) => found.some((p) => p.content.includes(o.email))).map((o) => o.title);

describe.skipIf(!DB)("records made from one template", () => {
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

  /** A tenant with one source of the given kind, read once. */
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

  /** The same vector for every text: the search by meaning finds every passage, at the same distance. */
  const flat: EmbeddingModel = { id: "flat", model: "flat-4", embed: async (texts) => texts.map(() => [0.5, 0.5, 0.5, 0.5]) };

  for (const kind of ["api", "pages"] as const) {
    describe(kind === "api" ? "as items of an api source" : "as crawled pages", () => {
      let s: Awaited<ReturnType<typeof source>>;
      beforeAll(async () => {
        s = await source(kind);
        // Every office was read (the copies of two of them too, as pages).
        expect(s.documents).toBe(OFFICES.length + (kind === "pages" ? 2 : 0));
      }, SYNC_TIMEOUT);

      it("finds the office whose e-mail the question names", async () => {
        for (const o of OFFICES) {
          const found = await s.ask(`A chi scrivo all'indirizzo ${o.email}?`);
          expect(offices(found)).toContain(o.title);
          // Its passage comes first: the only one with the e-mail.
          expect(found[0]!.content).toContain(o.email);
        }
      });

      it("gives both offices a question names, though only they match it well", async () => {
        // The other offices match one word of three ("email"): weak matches, left out, that still show the template.
        const found = await s.ask("Anagrafe e Tributi: email");
        expect(offices(found)).toEqual(expect.arrayContaining(["Anagrafe", "Tributi"]));
      });

      it("gives more than one office for a question about booking an appointment", async () => {
        const found = await s.ask("Come prenoto un appuntamento con l'ufficio?");
        expect(offices(found).length).toBeGreaterThan(1);
        // Every passage of an office holds that office's own details.
        expect(found.filter((p) => p.content.includes(BOOKING)).every((p) => OFFICES.some((o) => p.content.includes(o.email) && p.heading?.includes(o.title)))).toBe(true);
      });

      it("finds the office by its e-mail when every office is among the vector results", async () => {
        await sql`UPDATE chunks SET embedding = '[0.5,0.5,0.5,0.5]'::vector, embedding_model = 'flat-4', embedding_dim = 4 WHERE source_id = ${s.sourceId}`;
        try {
          const o = OFFICES[7]!;
          const found = await s.ask(`Qual è l'email dell'ufficio ${o.title}? ${o.email}`, { models: { embeddings: flat } });
          expect(offices(found)).toContain(o.title);
        } finally {
          await sql`UPDATE chunks SET embedding = NULL, embedding_model = NULL, embedding_dim = NULL WHERE source_id = ${s.sourceId}`;
        }
      });

      it("lets a follow-up search find another office the first search left out", async () => {
        const first = await s.ask("Come prenoto un appuntamento con l'ufficio?", { limit: 2 });
        const given = new Set(offices(first));
        const other = OFFICES.find((o) => !given.has(o.title))!;
        const sources = [...first];
        const search = knowledgeSearch(sources, (q, exclude) => s.ask(q, { exclude }));
        const { fresh } = await search(`Qual è l'email dell'ufficio ${other.title}? ${other.email}`);
        expect(offices(fresh)).toContain(other.title);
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
    const tenantId = await createTenant(sql, "Comune (sezioni)");
    const src = await createSource(sql, tenantId, { name: "Servizi", type: "manual", url: null, access: ["public"], maxPages: 100 });
    const put = (title: string, content: string) => upsertDocument(deps(), { id: src.id, tenant_id: tenantId, access: ["public"] }, { externalId: title, title, url: null, content });
    for (const service of ["Tassa sui rifiuti", "Imposta municipale", "Canone unico", "Lampade votive", "Passi carrabili", "Diritti di affissione"]) {
      await put(service, `# ${service}\n\nCome pagare online.\n\n## Contatti\n\nPer ${service.toLowerCase()} rivolgersi all'ufficio tributi del Comune: telefono 035 983 6211 dal lunedì al venerdì, email tributi@comune.example.it, sportello al piano terra del municipio in piazza.`);
    }
    await put("Ufficio tributi", "# Ufficio tributi\n\nL'ufficio tributi gestisce le imposte locali di cittadini e imprese. Telefono 035 983 6211 la mattina.");
    const found = await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds: [src.id], access: ["public"], query: "telefono dell'ufficio tributi", limit: 4 });
    expect(found.filter((p) => p.heading?.endsWith("Contatti"))).toHaveLength(1 + SECTION_COPIES);
    expect(found.map((p) => p.title)).toContain("Ufficio tributi");
  });
});
