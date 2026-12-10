/**
 * The page reader (HTML to text) on made-up pages shaped like real templates: the page's content when its markup
 * leaves elements open, the address of its links, no empty headings, no ARIA chrome, every named character reference.
 */
import { describe, expect, it } from "vitest";
import { chunkText } from "../src/knowledge/chunk.js";
import { extractPage } from "../src/knowledge/html.js";

const site = "https://comune.example.it";

/**
 * An office page as some municipal templates build it: one `<div>` inside the details is never closed, the
 * share and actions buttons open menus without an ARIA role, the booking link sits in a sidebar, one heading is empty.
 */
const officePage = `<!doctype html><html lang="it"><head><title>Ufficio Anagrafe | Comune di Esempio</title></head><body>
<header><a href="/">Comune di Esempio</a></header>
<main><div role="main">
  <div class="container"><nav aria-label="breadcrumb"><ol><li><a href="/">Home</a></li><li>Uffici</li></ol></nav><h1>Ufficio Anagrafe</h1></div>
  <div class="content">
    <article class="summary">
      <p>L'ufficio rilascia certificati e carte d'identità.</p>
      <div class="dropdown"><button type="button" id="share" aria-haspopup="true" aria-expanded="false">Condividi</button>
        <div class="dropdown-menu" aria-labelledby="share"><a class="share-facebook">Facebook</a><a class="share-email">Email</a></div></div>
      <div class="dropdown"><button type="button" id="actions" aria-haspopup="true" aria-expanded="false">Vedi azioni</button>
        <div class="dropdown-menu" aria-labelledby="actions"><ul><li><a href="" onclick="window.print()">Stampa</a></li><li><a href="#">Scarica</a></li></ul></div></div>
    </article>
    <article class="details"><div class="row">
      <div class="sidebar"><p><a href="/prenotazione-appuntamento?id_office=12">Prenotazione appuntamenti</a></p></div>
      <div class="col">
        <section><h5>Cosa fa</h5><p>Rilascia carte d'identità, certificati di residenza e di stato di famiglia.</p></section>
        <section><h5>Contatti</h5><p>Telefono: <a href="tel:+390351234567">035 1234567</a></p><p>E-mail: <a href="mailto:anagrafe@comune.example.it">Scrivi all'ufficio</a></p></section>
        <div>
          <h5>Orari di apertura</h5><p>Lunedì e mercoledì 8:30-12:30.</p>
          <h5> </h5>
          <h5>Modulistica</h5><p><a href="/media/modulo-residenza.pdf">Modulo di cambio di residenza (PDF)</a></p>
      </div>
    </div></article>
  </div>
</div></main>
<div class="after-content"><h2>Quanto sono chiare le informazioni su questa pagina?</h2><p>Valuta da 1 a 5 stelle.</p></div>
<footer>Comune di Esempio, via Roma 1</footer>
</body></html>`;

describe("page reader", () => {
  it("reads a page whose markup leaves an element open inside <main>, and only its <main>", () => {
    const page = extractPage(officePage, `${site}/amministrazione/uffici/anagrafe`);
    // Before: the parser dropped <main> and <body>, and the reader took the first <article> (the share bar).
    for (const kept of ["# Ufficio Anagrafe", "rilascia certificati", "##### Cosa fa", "di stato di famiglia", "##### Orari di apertura", "Lunedì e mercoledì 8:30-12:30."]) {
      expect(page.text).toContain(kept);
    }
    // The text after </main> is not the page's content.
    expect(page.text).not.toContain("Valuta da 1 a 5 stelle");
    expect(page.text).not.toContain("Comune di Esempio");
    expect(chunkText(page.text, page.title).find((c) => c.content.includes("8:30-12:30"))?.heading).toBe("Ufficio Anagrafe › Orari di apertura");
  });

  it("keeps all of <main> when an element left open inside it would make the parser close <main> early", () => {
    // `</div>` closes the open <span> and its <div>, and the parser closes the <div> around them too: the next
    // `</div>` then closes <main> and its wrapper, and the sections after it would fall outside <main>.
    const { text } = extractPage(
      `<html><body><div class="wrap"><main><h1>Tributi</h1><div class="a"><div class="b"><p>La tassa sui rifiuti si paga in due rate, con il modello inviato a casa o online con pagoPA.</p> <span class="x">In evidenza</div></div>
        <div class="c"><h2>Scadenze</h2><p>La prima rata scade il 16 giugno.</p></div><div class="d"><h2>Costi</h2><p>Nessun costo di spedizione.</p></div></main></div></body></html>`,
      `${site}/tributi`,
    );
    for (const kept of ["# Tributi", "In evidenza", "## Scadenze", "16 giugno", "## Costi", "Nessun costo"]) expect(text).toContain(kept);
  });

  it("keeps every section of a sheet whose template leaves two <span> and a <div> open", () => {
    // As a service-sheet template writes its update line: each section an <article>, the line's tags left open.
    const section = (title: string, body: string) => `<article class="sezione"><h2>${title}</h2><p>${body}</p></article>`;
    const html = `<html><body><header>Comune</header><main><h1>Domanda di contributo</h1>
      ${section("A chi è rivolto", "Alle famiglie residenti.")}${section("Come fare", "Compila la domanda online.")}
      ${section("Cosa serve", "Il documento di identità.")}${section("Costi", "Nessun costo.")}
      <div class="aggiornamento"><span class="etichetta">Ultimo aggiornamento: <span class="data">20/05/2026</div>
      </main><footer>Contatti del Comune</footer></body></html>`;
    const { text } = extractPage(html, `${site}/servizi/contributo`);
    // Before: «## A chi è rivolto» and its line only (the first of several <article>s).
    for (const kept of ["# Domanda di contributo", "## Come fare", "## Cosa serve", "## Costi", "Nessun costo.", "20/05/2026"]) expect(text).toContain(kept);
    expect(text).not.toContain("Contatti del Comune");
  });

  it("reads the body when the landmark holds a small part of the page's text, or when the page has several articles", () => {
    const words = (label: string, n: number) => Array.from({ length: n }, (_, i) => `${label}${i}`).join(" ");
    // No <main>: of three news articles, the first is one card, so the page is the body, every card included.
    const cards = Array.from({ length: 3 }, (_, i) => `<article><h2>Notizia ${i + 1}</h2><p>${words(`n${i}x`, 30)}</p></article>`).join("");
    const listing = extractPage(`<html><body><div class="page"><h1>Notizie</h1>${cards}</div></body></html>`, `${site}/notizie`);
    for (let i = 1; i <= 3; i++) expect(listing.text).toContain(`## Notizia ${i}`);
    // One article is the page's content.
    const single = extractPage(`<html><body><div class="banner"><p>${words("banner", 20)}</p></div><article><h1>Notizia</h1><p>${words("testo", 40)}</p></article></body></html>`, `${site}/n`);
    expect(single.text).not.toContain("banner1");
    // The threshold, on both sides: a <main> with 30% of the text is the content, one with 20% is not.
    const page = (inside: number, outside: number) =>
      extractPage(`<html><body><main><h1>Titolo</h1><p>${words("dentro", inside)}</p></main><div class="extra"><p>${words("fuori", outside)}</p></div></body></html>`, `${site}/p`).text;
    expect(page(30, 70)).not.toContain("fuori1");
    expect(page(20, 80)).toContain("fuori1");
    expect(page(20, 80)).toContain("dentro1");
  });

  it("takes role=main before an article, as it takes <main>", () => {
    const words = (label: string, n: number) => Array.from({ length: n }, (_, i) => `${label}${i}`).join(" ");
    const { text } = extractPage(
      `<html><body><div class="banner"><p>${words("banner", 20)}</p></div><div role="main"><article><h2>Uno</h2><p>${words("uno", 50)}</p></article><section><h2>Due</h2><p>${words("due", 40)}</p></section><section><h2>Tre</h2><p>${words("tre", 40)}</p></section></div></body></html>`,
      `${site}/elenco`,
    );
    expect(text).toContain("## Due");
    expect(text).toContain("## Tre");
    expect(text).not.toContain("banner1");
  });
});
