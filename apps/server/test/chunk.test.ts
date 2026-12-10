import { describe, expect, it } from "vitest";
import { chunkSearchText, chunkText } from "../src/knowledge/chunk.js";
import { extractPage } from "../src/knowledge/html.js";
import { toSearchText } from "../src/knowledge/tokenize.js";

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
    const withIntro = md(["# S", "a.", "##### Tempi", "Le fasi:", "### Entro 10 giorni", "#### Esito", "Ricevi l'esito.", "##### Costi", "Gratis."]);
    expect(headings(withIntro, "S")).toEqual(["S", "S › Tempi", "S › Entro 10 giorni › Esito", "S › Costi"]);
    // A run that goes deeper than the section and back up within itself.
    const deep = md(["# S", "a.", "##### Tempi", "### Fase 1", "#### Passo", "one.", "###### Nota", "n.", "### Fase 2", "two.", "##### Costi", "Gratis.", "##### Contatti", "Tel."]);
    expect(headings(deep, "S")).toEqual(["S", "S › Tempi › Fase 1 › Passo", "S › Tempi › Fase 1 › Passo › Nota", "S › Tempi › Fase 2", "S › Costi", "S › Contatti"]);
    // A section one level under the title in between: an ordinary section, nothing goes back.
    expect(headings(md(["# S", "a.", "#### A", "b.", "### B", "c.", "## C", "d.", "#### D", "e."]), "S")).toEqual(["S", "S › A", "S › B", "S › C", "S › C › D"]);
    // Two timelines in two sections.
    const two = md(["# S", "##### Tempi", "### Entro 5 giorni", "#### Passo", "uno.", "##### Scadenze", "### 31 marzo", "#### Domande", "due.", "##### Costi", "Gratis."]);
    expect(headings(two, "S")).toEqual(["S › Tempi › Entro 5 giorni › Passo", "S › Scadenze › 31 marzo › Domande", "S › Costi"]);
  });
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

describe("chunkSearchText", () => {
  const count = (text: string, word: string) => text.split(" ").filter((w) => w === word).length;

  it("indexes each word of the title once, also when the heading path starts with it", () => {
    const title = "Richiesta Servizio Assistenza Domiciliare (SAD)";
    const text = chunkSearchText(title, `${title} › Costi`, "Il servizio è gratuito.");
    expect(text).toBe("richiesta servizio assistenza domiciliare sad costi il servizio è gratuito");
    // A chunk without a heading of its own has the title as its heading.
    expect(count(chunkSearchText("Orari dell'ufficio", "Orari dell'ufficio", "Lunedì 9-12."), "orari")).toBe(1);
    // A heading that shares only some words with the title: the others are kept.
    expect(chunkSearchText("Ufficio Tributi", "Ufficio Anagrafe › Orari", "Lun-Ven.")).toBe("tributi ufficio anagrafe orari lun ven");
    // The text keeps every word it has, the title's too.
    expect(count(chunkSearchText("Assegno di maternità", "Assegno di maternità › Come fare", "Chiedi l'assegno all'INPS."), "assegno")).toBe(2);
    // No heading: the title and the text.
    expect(chunkSearchText("Guida", null, "Testo.")).toBe("guida testo");
    // Chinese and Japanese count by character pairs, as everywhere in search.
    expect(chunkSearchText("密码设置", "密码设置 › 步骤", "重置")).toBe("密码 码设 设置 步骤 重置");
  });

  it("indexes the text as all search text is indexed", () => {
    const text = "Prenota su [Prenotazioni](https://comune.example.it/prenota?ufficio=12) o chiama.";
    expect(chunkSearchText("Ufficio", "Contatti", text)).toBe(toSearchText(`Ufficio Contatti ${text}`));
  });
});
