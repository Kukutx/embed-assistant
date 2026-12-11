import { describe, expect, it } from "vitest";
import { chunkText } from "../src/knowledge/chunk.js";
import { extractPage } from "../src/knowledge/html.js";

/** Markdown from heading lines: `["## A", "text", ...]`, one paragraph each. */
const md = (lines: string[]) => lines.join("\n\n");
const headings = (text: string, title = "Doc") => chunkText(text, title).map((c) => c.heading);

// The layout of a municipal service page (Designers Italia model): sections under h5 headings, and a timeline
// component inside «Tempi e scadenze» that writes its dates as h3 and its steps as h4.
const servicePage = `<html><head><title>Contributo affitto</title></head><body><main>
  <h1>Contributo affitto</h1>
  <p>Un contributo per pagare l'affitto della casa in cui vivi.</p>
  <div><h5>A chi è rivolto</h5><p>Famiglie residenti che vivono in affitto.</p></div>
  <div><h5>Come fare</h5><p>Compila la domanda online con SPID.</p></div>
  <div class="timeline_box"><h5>Tempi e scadenze</h5>
    <div class="calendar-date"><h3>Entro 10 giorni</h3><div><h4>Presa in carico</h4></div></div>
    <div class="calendar-date"><h3>Entro 30 giorni</h3><div><h4>Esito della domanda</h4><p>Ricevi l'esito via e-mail.</p></div></div>
  </div>
  <div><h5>Costi</h5><p>Nessun costo.</p></div>
  <div><h5>Contatti</h5><div class="card"><h5>Ufficio Servizi Sociali</h5><p>Via Roma 1, Bergamo. Tel 035 000 000.</p></div></div>
</main></body></html>`;

describe("chunkText heading paths", () => {
  it("nests headings by level in an ordinary document", () => {
    const text = md(["# Guide", "Intro.", "## Install", "Steps.", "### Linux", "apt.", "#### Debian", "deb.", "### Windows", "exe.", "## Use", "Run it.", "### CLI", "flags."]);
    expect(headings(text, "Guide")).toEqual([
      "Guide",
      "Guide › Install",
      "Guide › Install › Linux",
      "Guide › Install › Linux › Debian",
      "Guide › Install › Windows",
      "Guide › Use",
      "Guide › Use › CLI",
    ]);
  });

  it("follows documents that skip levels", () => {
    // Sections two levels down, subsections two more: the usual outline.
    expect(headings(md(["# T", "a.", "### A", "b.", "##### A1", "c.", "### B", "d."]), "T")).toEqual(["T", "T › A", "T › A › A1", "T › B"]);
    // A box before the first section, then sections one level under the title: an ordinary new section.
    expect(headings(md(["# T", "a.", "### In breve", "b.", "## Section", "c.", "### Sub", "d.", "## Other", "e.", "### Sub 2", "f."]), "T")).toEqual([
      "T",
      "T › In breve",
      "T › Section",
      "T › Section › Sub",
      "T › Other",
      "T › Other › Sub 2",
    ]);
    // The same without a page title (an h1 outside the main content): the shallowest level is the top.
    expect(headings(md(["### In breve", "b.", "## Section", "c.", "### Sub", "d."]))).toEqual(["In breve", "Section", "Section › Sub"]);
    // Shallower headings after a deep one, with no heading of that depth again: a new section, as before.
    expect(headings(md(["# T", "a.", "##### Note", "b.", "### Later", "c.", "#### Part", "d."]), "T")).toEqual(["T", "T › Note", "T › Later", "T › Later › Part"]);
    // The same after a deep heading without text, and after one that a shallower heading than the title's sections ends.
    expect(headings(md(["# T", "a.", "##### Note", "### Later", "c."]), "T")).toEqual(["T", "T › Later"]);
    expect(headings(md(["## S", "a.", "###### Note", "#### Later", "c.", "# Z", "d."]))).toEqual(["S", "S › Later", "Z"]);
    // The same where the deep level is already the level of the parent's sections (an earlier sibling has it).
    expect(headings(md(["# T", "a.", "### Avviso", "x.", "### In breve", "b.", "## Section", "c.", "### Sub", "d."]), "T")).toEqual([
      "T",
      "T › Avviso",
      "T › In breve",
      "T › Section",
      "T › Section › Sub",
    ]);
    expect(headings(md(["### Avviso", "x.", "### In breve", "b.", "## Section", "c.", "### Sub", "d."]))).toEqual(["Avviso", "In breve", "Section", "Section › Sub"]);
    expect(headings(md(["# T", "a.", "##### Box", "x.", "##### Note", "### Later", "c."]), "T")).toEqual(["T", "T › Box", "T › Later"]);
    expect(headings(md(["## S", "a.", "###### Box", "y.", "###### Note", "#### Later", "c.", "# Z", "d."]))).toEqual(["S", "S › Box", "S › Later", "Z"]);
  });

  it("keeps the usual outline when the deeper heading is the first of its level there (a box, a subtitle)", () => {
    // A category page: a box (h4) before the list, whose service cards (h4) sit under «Elenco Servizi» (h3).
    const category = md(["# Salute", "#### Salute", "intro.", "##### Tutti i servizi", "list.", "### Elenco Servizi", "#### Servizio A", "a.", "#### Servizio B", "b.", "### Non hai trovato le risposte?", "#### Richiedi assistenza", "Compila il modulo."]);
    expect(chunkText(category, "Salute").map((c) => [c.heading, c.content])).toEqual([
      ["Salute › Salute", "intro."],
      ["Salute › Salute › Tutti i servizi", "list."],
      ["Salute › Elenco Servizi › Servizio A", "a."],
      ["Salute › Elenco Servizi › Servizio B", "b."],
      ["Salute › Non hai trovato le risposte? › Richiedi assistenza", "Compila il modulo."],
    ]);
    // A box before h3 sections, with text and without.
    expect(headings(md(["# T", "a.", "##### Note", "b.", "### Later", "c.", "#### Part", "d.", "##### Detail", "e."]), "T")).toEqual(["T", "T › Note", "T › Later", "T › Later › Part", "T › Later › Part › Detail"]);
    expect(headings(md(["# T", "##### Note", "### Later", "c.", "#### Part", "d.", "##### Detail", "e."]), "T")).toEqual(["T", "T › Later", "T › Later › Part", "T › Later › Part › Detail"]);
    // A Markdown guide with an empty h4 subtitle, then h3 chapters with h4 parts.
    expect(headings(md(["# Guide", "#### Version 2.0", "### Installation", "text.", "#### Windows", "win.", "#### Linux", "lin.", "### Usage", "use."]), "Guide")).toEqual([
      "Guide",
      "Guide › Installation",
      "Guide › Installation › Windows",
      "Guide › Installation › Linux",
      "Guide › Usage",
    ]);
    // Word chapters that skip to h3, with an h4 note first.
    expect(headings(md(["# Cap 1", "uno.", "#### Nota", "n.", "### 1.1", "x.", "#### 1.1.1", "y.", "# Cap 2", "due."]), "Cap 1")).toEqual(["Cap 1", "Cap 1 › Nota", "Cap 1 › 1.1", "Cap 1 › 1.1 › 1.1.1", "Cap 2"]);
    // A box deeper than the sections, and a section one level under the title later.
    expect(headings(md(["# T", "#### Box", "b.", "### Sez", "#### Sub", "s.", "## Capitolo", "c."]), "T")).toEqual(["T › Box", "T › Sez › Sub", "T › Capitolo"]);
    // The level counts under the same parent only: a box of that level in another part does not make it a section level.
    expect(headings(md(["# T", "## Parte A", "##### Box A", "a.", "## Parte B", "##### Box B", "b.", "#### Sez", "s.", "##### Sub", "u."]), "T")).toEqual([
      "T › Parte A › Box A",
      "T › Parte B › Box B",
      "T › Parte B › Sez",
      "T › Parte B › Sez › Sub",
    ]);
  });

  it("keeps a component's headings inside the section they belong to (inverted levels)", () => {
    const page = extractPage(servicePage, "https://comune.example.it/servizi/contributo-affitto");
    const paths = chunkText(page.text, page.title).map((c) => c.heading);
    expect(paths).toEqual([
      "Contributo affitto",
      "Contributo affitto › A chi è rivolto",
      "Contributo affitto › Come fare",
      "Contributo affitto › Tempi e scadenze › Entro 10 giorni",
      "Contributo affitto › Tempi e scadenze › Entro 30 giorni › Esito della domanda",
      "Contributo affitto › Costi",
      "Contributo affitto › Ufficio Servizi Sociali",
    ]);
    // Every later section: before, «Entro 30 giorni › Esito della domanda» was the parent of all of them.
    expect(paths.filter((p) => p?.includes("Esito della domanda"))).toHaveLength(1);
  });

  it("closes a run of out-of-place headings when a section of the same level comes back", () => {
    // The section has text of its own before the timeline: the timeline keeps its usual path, the next section goes back.
    // Each timeline follows another section of its level, as on real service pages.
    const withIntro = md(["# S", "a.", "##### A chi è rivolto", "Tutti.", "##### Tempi", "Le fasi:", "### Entro 10 giorni", "#### Esito", "Ricevi l'esito.", "##### Costi", "Gratis."]);
    expect(headings(withIntro, "S")).toEqual(["S", "S › A chi è rivolto", "S › Tempi", "S › Entro 10 giorni › Esito", "S › Costi"]);
    // A run that goes deeper than the section and back up within itself.
    const deep = md(["# S", "a.", "##### A chi", "x.", "##### Tempi", "### Fase 1", "#### Passo", "one.", "###### Nota", "n.", "### Fase 2", "two.", "##### Costi", "Gratis.", "##### Contatti", "Tel."]);
    expect(headings(deep, "S")).toEqual(["S", "S › A chi", "S › Tempi › Fase 1 › Passo", "S › Tempi › Fase 1 › Passo › Nota", "S › Tempi › Fase 2", "S › Costi", "S › Contatti"]);
    // A section one level under the title in between: an ordinary section, nothing goes back.
    expect(headings(md(["# S", "a.", "#### A0", "z.", "#### A", "b.", "### B", "c.", "## C", "d.", "#### D", "e."]), "S")).toEqual(["S", "S › A0", "S › A", "S › B", "S › C", "S › C › D"]);
    // Two timelines in two sections.
    const two = md(["# S", "##### A chi", "x.", "##### Tempi", "### Entro 5 giorni", "#### Passo", "uno.", "##### Scadenze", "### 31 marzo", "#### Domande", "due.", "##### Costi", "Gratis."]);
    expect(headings(two, "S")).toEqual(["S › A chi", "S › Tempi › Entro 5 giorni › Passo", "S › Scadenze › 31 marzo › Domande", "S › Costi"]);
    // A section with a heading of its own before the run: the run keeps its usual places.
    const sub = md(["# S", "##### A chi", "a.", "##### Tempi", "###### Nota", "n.", "### Entro", "#### Passo", "p.", "##### Costi", "c."]);
    expect(headings(sub, "S")).toEqual(["S › A chi", "S › Tempi › Nota", "S › Entro › Passo", "S › Costi"]);
    // Inside a run, no other run is looked for: a run whose headings go deeper than its section keeps their outline.
    const inner = md(["# S", "#### A", "a.", "#### X", "x.", "### Y", "###### D0", "d0.", "###### D", "d.", "##### E", "e.", "###### F", "f.", "#### Z", "z."]);
    expect(headings(inner, "S")).toEqual(["S › A", "S › X", "S › Y › D0", "S › Y › D", "S › Y › E", "S › Y › E › F", "S › Z"]);
  });
});

describe("chunkText on large documents", () => {
  it("reads the outline of many headings in linear time", () => {
    // Under each of many parents, a first deeper heading and then a shallower one: the shape that asks whether a
    // level is already the parent's section level. 180,000 such headings take about 0.35 s in linear time and about
    // 9 s when each question searches all earlier headings: 5 s leaves room for a slower machine.
    const doc = (n: number) => "# T\n\n" + Array.from({ length: n }, (_, i) => `## P${i}\n\np\n\n#### a${i}\n\na\n\n### b${i}\n\nb`).join("\n\n");
    const large = doc(60000);
    const t = performance.now();
    chunkText(large, "T");
    expect(performance.now() - t).toBeLessThan(5000);
    expect(chunkText(doc(2), "T").map((c) => c.heading)).toEqual(["T › P0", "T › P0 › a0", "T › P0 › b0", "T › P1", "T › P1 › a1", "T › P1 › b1"]);
  });
});

describe("chunkText on long paragraphs of many links and icon characters", () => {
  it("cuts them in time proportional to their length, by words and by sentences", () => {
    // Each piece is a stretch of the paragraph, measured as it grows. Measuring the whole piece again at each word or
    // sentence added took about 30-60 times longer, the most on characters that are a word each (U+E000, an icon
    // font's): 0.4 MB by words about 9 s against 0.15 s, 2 MB by sentences about 11 s against 0.4 s. 2 s leaves room
    // for a slower machine, and the slower way is more than 4 times over it.
    for (const [unit, length] of [["\uE000 ", 400_000], ["\uE000. ", 2_000_000]] as const) {
      const text = unit.repeat(length / unit.length);
      let fastest = Infinity;
      let passages: string[] = [];
      // The fastest of two runs: a pause of a busy machine hits one run, not both.
      for (let i = 0; i < 2 && fastest >= 2000; i++) {
        const t = performance.now();
        passages = chunkText(text, "T").map((c) => c.content);
        fastest = Math.min(fastest, performance.now() - t);
      }
      expect(fastest, unit).toBeLessThan(2000);
      // Cut at spaces only, each passage one piece of the paragraph, filled up to the length of a passage but the last.
      expect(passages.join(" ")).toBe(text.trim());
      for (const p of passages) expect(p.length).toBeLessThanOrEqual(1100);
      for (const p of passages.slice(0, -1)) expect(p.length).toBeGreaterThan(1090);
    }
  }, 120_000);
});

describe("chunkText on a paragraph of millions of characters", () => {
  it("cuts any paragraph up to 20 MB, whatever its shape", () => {
    // A pattern that repeats a group ran out of stack on a sentence or a link's address of about 9 million characters,
    // and a list of every piece filled the memory on millions of tiny ones: the file or page then failed to be read.
    const N = 20_000_000;
    const fill = (unit: string) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
    const lines: string[] = [];
    for (let i = 0, length = 0; length < N; i++) {
      lines.push(`${i};Comune di Esempio;via Roma ${i};12.3`);
      length += lines.at(-1)!.length + 1;
    }
    for (const [shape, text] of [
      ["lines of a table, no blank line", lines.join("\n")],
      ["words, no sentence end", fill("parola ")],
      ["numbers, no space", fill("1.5,")],
      ["CJK text, no mark", fill("服务时间直接办理")],
      ["a link to an address of 20 MB", `Vedi [il file](https://comune.example.it/${"a".repeat(N)}) e altro.`],
      ["short links", fill("[](b) ")],
      ["icon characters", fill("\uE000")],
      ["icon characters and spaces", fill("\uE001 ")],
    ] as const) {
      const passages = chunkText(text, "T").map((c) => c.content);
      // The text in order, with only spaces between passages; each of a passage's length, but a link, kept whole.
      let at = 0;
      let inOrder = true;
      for (const p of passages) {
        const i = text.indexOf(p, at);
        inOrder &&= i >= at && !text.slice(at, i).trim();
        at = i + p.length;
      }
      expect(inOrder && !text.slice(at).trim(), shape).toBe(true);
      expect(passages.filter((p) => p.length > 1600 && !p.startsWith("[il file](")), shape).toEqual([]);
    }
  }, 120_000);
});

describe("chunkText headings without text", () => {
  const passages = (text: string, title = "Doc") => chunkText(text, title).map((c) => [c.heading, c.content]);
  /** No passage is its own heading alone. */
  const noLoneHeading = (text: string, title = "Doc") => {
    for (const c of chunkText(text, title)) expect(c.content.trim().toLowerCase()).not.toBe((c.heading ?? title).split(" › ").at(-1)!.toLowerCase());
  };

  it("reads a heading with nothing under it as a line of text of the section it sits in", () => {
    // Costs and a terms file written as headings below their section's heading.
    const service = md(["# Bonus energia", "Un aiuto per le bollette.", "## Costi", "### GRATUITO", "## Condizioni di servizio", "##### Condizioni di servizio (File pdf 28 kB)", "## Contatti", "Tel. 050 000 000."]);
    expect(passages(service, "Bonus energia")).toEqual([
      ["Bonus energia", "Un aiuto per le bollette."],
      ["Bonus energia › Costi", "GRATUITO"],
      ["Bonus energia › Condizioni di servizio", "Condizioni di servizio (File pdf 28 kB)"],
      ["Bonus energia › Contatti", "Tel. 050 000 000."],
    ]);
    // An event's place and cost as card titles at the level of the page's sections: lines of the page's own text.
    const event = md(["# Concerto di Natale", "Musiche della tradizione.", "##### Quando", "19 dicembre, ore 21.", "##### Luogo", "##### Piazza Vecchia – Bergamo", "##### Costi", "##### Ingresso gratuito", "##### Contatti", "eventi@comune.example.it"]);
    expect(passages(event, "Concerto di Natale")).toEqual([
      ["Concerto di Natale", "Musiche della tradizione.\n\nLuogo\n\nPiazza Vecchia – Bergamo\n\nCosti\n\nIngresso gratuito"],
      ["Concerto di Natale › Quando", "19 dicembre, ore 21."],
      ["Concerto di Natale › Contatti", "eventi@comune.example.it"],
    ]);
    // A section with text of its own and an address card below it: the address follows its text.
    expect(passages(md(["# Ufficio", "## Sede", "Aperta al pubblico.", "##### Via Roma 1, Bergamo", "## Orari", "Lun-Ven 9-12."]), "Ufficio")).toEqual([
      ["Ufficio › Sede", "Aperta al pubblico.\n\nVia Roma 1, Bergamo"],
      ["Ufficio › Orari", "Lun-Ven 9-12."],
    ]);
    // An office card whose page title has no text of its own.
    const office = md(["# Ufficio Anagrafe", "##### Indirizzo", "##### Via Roma 1, Bergamo", "##### Orari", "Lun-Ven 9-12.", "##### Responsabile", "##### Mario Rossi"]);
    expect(passages(office, "Ufficio Anagrafe")).toEqual([
      ["Ufficio Anagrafe", "Indirizzo\n\nVia Roma 1, Bergamo\n\nResponsabile\n\nMario Rossi"],
      ["Ufficio Anagrafe › Orari", "Lun-Ven 9-12."],
    ]);
    for (const [text, title] of [[service, "Bonus energia"], [event, "Concerto di Natale"], [office, "Ufficio Anagrafe"]] as const) noLoneHeading(text, title);
  });

  it("keeps a timeline's steps under their dates, and a card heading of the section's own level in the page's text", () => {
    const page = extractPage(servicePage, "https://comune.example.it/servizi/contributo-affitto");
    const chunks = chunkText(page.text, page.title);
    expect(chunks.find((c) => c.heading === "Contributo affitto › Tempi e scadenze › Entro 10 giorni")?.content).toBe("Presa in carico");
    expect(chunks.find((c) => c.heading?.endsWith("Esito della domanda"))?.content).toBe("Ricevi l'esito via e-mail.");
    // «Contatti» heads a card with a heading of its own level: it is a line of the page's own text.
    expect(chunks[0]).toEqual({ heading: "Contributo affitto", content: "Un contributo per pagare l'affitto della casa in cui vivi.\n\nContatti" });
    expect(chunks.find((c) => c.content.includes("Via Roma 1"))?.heading).toBe("Contributo affitto › Ufficio Servizi Sociali");
  });

  it("keeps the words of a document of headings only, without a passage of its title alone", () => {
    expect(passages(md(["# Ufficio Tributi", "## Via Roma 1, Bergamo"]), "Ufficio Tributi")).toEqual([["Ufficio Tributi", "Via Roma 1, Bergamo"]]);
    expect(chunkText("# Ufficio Tributi", "Ufficio Tributi")).toEqual([]);
    // Nor of a line that repeats its section's heading, or the title with other spacing or case.
    expect(chunkText(md(["# T", "## Costi", "### Costi"]), "T")).toEqual([]);
    expect(passages(md(["# T", "## Costi", "### costi", "### GRATUITO"]), "T")).toEqual([["T › Costi", "GRATUITO"]]);
    expect(chunkText("# Ufficio Tributi", "Ufficio  Tributi")).toEqual([]);
    expect(chunkText("#  UFFICIO   tributi ", "Ufficio Tributi")).toEqual([]);
    // A line equal to the title elsewhere is the text of its own section.
    expect(passages(md(["# Comune", "Testo.", "## Contatti", "### Comune"]), "Comune")).toEqual([
      ["Comune", "Testo."],
      ["Comune › Contatti", "Comune"],
    ]);
    // A heading at the top other than the title is a line of the text before the first heading.
    expect(passages(md(["Premessa.", "### Nota a margine", "# Allegati", "## Modulo A"]))).toEqual([
      ["Doc", "Premessa.\n\nNota a margine"],
      ["Allegati", "Modulo A"],
    ]);
  });

  it("keeps a later level-1 heading as a new top section (chapters of a Word document)", () => {
    // Word and Markdown files take their title from their first level-1 heading, and each chapter is one: a later h1
    // cannot be told from a box title inside a section by its level, so it stays a section of its own.
    const doc = md(["# Capitolo 1", "Testo uno.", "## 1.1 Requisiti", "Testo.", "# Capitolo 2", "Testo due.", "## 2.1 Domanda", "Testo."]);
    expect(chunkText(doc, "Capitolo 1").map((c) => c.heading)).toEqual(["Capitolo 1", "Capitolo 1 › 1.1 Requisiti", "Capitolo 2", "Capitolo 2 › 2.1 Domanda"]);
  });
});

describe("chunkText long paragraphs", () => {
  const link = "[Prenota un appuntamento](https://comune.example.it/prenotazione-appuntamento?id_office=41&service=1093)";
  /** Every link of the text comes out whole in one passage, and no passage holds a part of one. */
  const linksWhole = (text: string, chunks: { content: string }[]) => {
    const all = chunks.map((c) => c.content).join("\n");
    expect(all.split(link).length).toBe(text.split(link).length);
    for (const c of chunks) expect(c.content.replaceAll(link, "")).not.toMatch(/\]\(|https?:|prenotazione-appuntamento|Prenota un/);
  };

  it("cuts a long paragraph at spaces and never inside a link", () => {
    // One sentence without punctuation, with a link where a cut by length would fall.
    const words = (n: number) => Array.from({ length: n }, (_, i) => `parola${i % 10}`).join(" ");
    const text = `${words(140)} ${link} ${words(160)}`;
    const chunks = chunkText(text, "T");
    expect(chunks.length).toBeGreaterThan(1);
    linksWhole(text, chunks);
    for (const c of chunks) {
      expect(c.content.length).toBeLessThanOrEqual(1600);
      // Whole words only: each piece starts and ends at a word's edge.
      expect(c.content.replaceAll(link, "").split(/\s+/).filter(Boolean).every((w) => /^parola\d$/.test(w))).toBe(true);
    }
    // Sentences split at the dots inside an address do not cut it either.
    const sentences = Array.from({ length: 40 }, (_, i) => `Frase numero ${i} con un testo abbastanza lungo, poi ${link}. `).join("");
    const many = chunkText(sentences, "T");
    expect(many.length).toBeGreaterThan(1);
    linksWhole(sentences, many);
  });

  it("never cuts a word with dots, a bare address, or the address of any link", () => {
    // Wherever the length would cut, at 300 offsets: amounts, law references, e-mail and web addresses stay whole.
    for (const w of ["1.250,00", "D.Lgs.", "ufficio.tributi@comune.example.it", "www.comune.example.it/servizi", "art.5"]) {
      for (let n = 0; n < 300; n++) {
        const text = `${"x".repeat(n)} ${"Frase con testo. ".repeat(60)}Il valore è ${w} come indicato ${"Altra frase. ".repeat(60)}`;
        expect(chunkText(text, "T").some((c) => c.content.includes(w))).toBe(true);
      }
    }
    // An address, bare or in a link whose text has brackets or a line break, at 200 offsets.
    const url = "https://x.it/a.b.c/d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.u.v.w.x.y.z/index.html";
    for (const shape of [`[doc](${url})`, `[a [b] c](${url})`, `[riga\nriga](${url})`, `vedi ${url}`]) {
      for (let n = 0; n < 200; n++) {
        const text = `${"x".repeat(n)} ${"Frase con testo. ".repeat(60)}${shape} ${"Altra frase. ".repeat(60)}`;
        expect(chunkText(text, "T").some((c) => c.content.includes(url))).toBe(true);
      }
    }
    // Marks with nothing before them are kept: no text is lost.
    const words = (k: number) => Array.from({ length: k }, (_, i) => `parola${i % 10}`).join(" ");
    for (const text of [`... ${words(300)}`, `Testo. !!! ${words(300)}`, `${"Frase. ".repeat(150)}？${words(100)}`]) {
      expect(chunkText(text, "T").map((c) => c.content).join(" ").replace(/\s+/g, "")).toBe(text.replace(/\s+/g, ""));
    }
  });

  it("keeps a link longer than a passage whole, and still cuts a run without spaces", () => {
    const long = `[Modulo](https://comune.example.it/${"a".repeat(1300)}.pdf)`;
    const text = `${"testo ".repeat(200)}${long} ${"altro ".repeat(200)}`;
    const chunks = chunkText(text, "T");
    expect(chunks.filter((c) => c.content === long)).toHaveLength(1);
    for (const c of chunks) expect(c.content.replace(long, "")).not.toMatch(/Modulo|https/);
    // Text that holds the characters U+E000 and U+E001 (an icon font's) comes back as it was, beside a link too.
    const words = (n: number) => Array.from({ length: n }, (_, i) => `parola${i % 10}`).join(" ");
    const short = "[Prenota](https://comune.example.it/prenota?ufficio=12)";
    for (const odd of [`\uE0007\uE001 ${"parola ".repeat(300)}`, `\uE0000\uE001 ${words(150)} ${short} ${words(150)}`, `${words(150)} pre\uE000post ${words(150)}`, `${words(150)} pre\uE001post \uE000 ${words(150)}`]) {
      const out = chunkText(odd, "T").map((c) => c.content);
      expect(out.join(" ").replace(/\s+/g, "")).toBe(odd.replace(/\s+/g, ""));
    }
    // A code of 3,000 characters without spaces: cut by length, as before.
    for (const c of chunkText("x".repeat(3000), "T")) expect(c.content.length).toBeLessThanOrEqual(1100);
  });

  it("reads where a sentence ends and what is a link as before", () => {
    // Sentences of 100 characters: cut after a sentence when its mark is followed by a space (as `\s` reads it), else
    // at a space between words.
    const cut = (after: string) => chunkText(`${"a ".repeat(48)}a.${after}`.repeat(30), "T")[0]!.content;
    for (const space of [" ", "\t", "\u00a0", "\u200a", "\u3000", "\u2028", "\ufeff"]) expect(cut(space), JSON.stringify(space)).toMatch(/\.$/);
    for (const other of ["\u200b", "\u180e", "\u0085", "x", ","]) expect(cut(other), JSON.stringify(other)).toMatch(/ a$/);
    // The spaces after a sentence stay with it, however many.
    expect(chunkText(`${"a".repeat(97)}.  `.repeat(10) + `${"a".repeat(97)}.     `.repeat(20), "T").map((c) => c.content.length)).toEqual([998, 1025, 1025]);
    // CJK marks end a sentence, together however many there are; marks with nothing before them are a sentence too.
    expect(chunkText(`${"字".repeat(97)}。！？`.repeat(30), "T")[0]!.content).toBe(`${"字".repeat(97)}。！？`.repeat(11));
    // Two characters more in front: the first sentence after them no longer fits, and is not cut after its first mark.
    expect(chunkText(`字。${`${"字".repeat(97)}。！？`.repeat(30)}`, "T")[0]!.content).toBe(`字。${`${"字".repeat(97)}。！？`.repeat(10)}`);
    expect(chunkText(`${"字".repeat(98)}。. ？`.repeat(30), "T")[0]!.content).toBe(`${"字".repeat(98)}。. ？`.repeat(10));
    // Marks with nothing before them stay together, CJK and Latin alike.
    expect(chunkText(`${"a".repeat(97)}. 。.`.repeat(30), "T").map((c) => c.content.length)).toEqual([1010, 1010, 1010]);
    // A long link text is kept whole only in a link: an address without spaces, with one level of parentheses.
    const words = "parola ".repeat(300).trim();
    const whole = (link: string) => chunkText(`Vedi ${link} e altro testo.`, "T").some((c) => c.content === link);
    for (const address of ["b", "b(c)d", "(b)", "b()"]) expect(whole(`[${words}](${address})`), address).toBe(true);
    for (const address of ["", "b c", "b(c d)e", "b(c(d)e)", "b(c(d)e", "b(c", "b\nc"]) expect(whole(`[${words}](${address})`), address).toBe(false);
    expect(whole(`[${words}\n](b)`)).toBe(false);
    // A sentence mark inside a link ends no sentence.
    const marked = `Si legge [qui. Altro](https://comune.example.it/a) e poi ${"a ".repeat(30)}fine. `.repeat(30);
    expect(chunkText(marked, "T").map((c) => c.content.length)).toEqual([983, 983, 983, 737]);
    // A link's text holds no «[»: in «[x[text](b)» the link starts at the second.
    expect(chunkText(`Vedi [x[${words}](b) e altro testo.`, "T").map((c) => c.content)).toEqual(["Vedi [x", `[${words}](b)`, "e altro testo."]);
    // The characters U+E000 and U+E001 (an icon font's) are a word each.
    for (const icon of ["\uE000", "\uE001"]) expect(chunkText(`${"a".repeat(1000)}${icon}${"a".repeat(1000)} fine`, "T").map((c) => c.content.length)).toEqual([1001, 1005]);
  });

  it("measures a sentence with its links put back, and fills each passage up to its length exactly", () => {
    // Three links of 716 characters in one sentence: longer than a passage once put back, so cut at the spaces.
    const links = Array.from({ length: 3 }, (_, i) => `[link ${i}](https://comune.example.it/${"p".repeat(680)})`);
    expect(chunkText(links.join(" "), "T").map((c) => c.content)).toEqual(links);
    // A piece is cut when the next word or sentence would make it longer than 1,100 characters, not when it would
    // reach 1,100.
    expect(chunkText("ab ".repeat(1000), "T").map((c) => c.content.length)).toEqual([1100, 1100, 797]);
    expect(chunkText(`${"a".repeat(98)}. `.repeat(30), "T").map((c) => c.content.length)).toEqual([1099, 1099, 799]);
    // A sentence of up to 1,600 characters is kept whole.
    expect(chunkText(`${"a ".repeat(798)}aa. Fine.`, "T").map((c) => c.content.length)).toEqual([1599, 5]);
    // After a run without spaces, cut by length, the next piece starts at the next word.
    expect(chunkText(`${"x".repeat(2500)} ${"ab ".repeat(1000)}`, "T").map((c) => c.content.length)).toEqual([1100, 1100, 300, 1100, 1100, 797]);
  });

  // Rows of a table exported as text: one sentence longer than 1,600 characters, cut word by word.
  const rows = Array.from({ length: 80 }, (_, i) => `${i + 1};Voce ${i};via Roma ${i};12.3`).join("\n");

  it("does not leave a short piece as a passage of its own before a sentence cut word by word", () => {
    // A short sentence before it goes with its first words.
    const first = chunkText(`N. ${rows}`, "T").map((c) => c.content);
    expect(first[0]).toMatch(/^N\. 1;Voce 0;/);
    expect(first.map((c) => c.length)).toEqual([1093, 1099, 19]);
    // A piece of 200 characters or more still ends at its sentence.
    expect(chunkText(`${"a ".repeat(150)}fine. ${rows}`, "T").map((c) => c.content.length)).toEqual([305, 1098, 1098, 12]);
  });

  it("does not leave a short piece as a passage of its own before a sentence of 1,100 to 1,600 characters", () => {
    // With it when both fit within 1,600 characters, else alone.
    const after = "Altra frase breve. ".repeat(40);
    expect(chunkText(`Campi da mostrare. ${"parola ".repeat(185)}fine. ${after}`, "T").map((c) => c.content.length)).toEqual([1319, 759]);
    expect(chunkText(`Campi da mostrare. ${"parola ".repeat(225)}fine. ${after}`, "T").map((c) => c.content.length)).toEqual([1599, 759]);
    expect(chunkText(`Campi da mostrare. ${"parola ".repeat(225)}fines. ${after}`, "T").map((c) => c.content.length)).toEqual([18, 1581, 759]);
    expect(chunkText(`Campi da mostrare. ${"parola ".repeat(227)}fine12345. ${after}`, "T").map((c) => c.content.length)).toEqual([18, 1599, 759]);
    // A piece of 200 characters or more still ends at its sentence.
    expect(chunkText(`${"a ".repeat(150)}fine. ${"parola ".repeat(185)}fine. ${after}`, "T").map((c) => c.content.length)).toEqual([305, 1300, 759]);
    // The bound is 200 characters, the space after the piece included: 199 go with the sentence, 200 do not.
    expect(chunkText(`${"a".repeat(197)}. ${"parola ".repeat(142)}fine. ${after}`, "T").map((c) => c.content.length)).toEqual([1198, 759]);
    expect(chunkText(`${"a".repeat(198)}. ${"parola ".repeat(142)}fine. ${after}`, "T").map((c) => c.content.length)).toEqual([199, 1094, 664]);
  });
});
