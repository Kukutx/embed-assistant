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
  });

  it("keeps a component's headings inside the section they belong to (inverted levels)", () => {
    const page = extractPage(servicePage, "https://comune.example.it/servizi/contributo-affitto");
    const paths = chunkText(page.text, page.title).map((c) => c.heading);
    expect(paths).toEqual([
      "Contributo affitto",
      "Contributo affitto › A chi è rivolto",
      "Contributo affitto › Come fare",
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
