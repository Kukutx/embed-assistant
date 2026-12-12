/**
 * The page reader (HTML to text) on made-up pages shaped like real templates: the page's content when its markup
 * leaves elements open, the address of its links, no empty headings, no ARIA chrome, every named character reference.
 */
import { describe, expect, it } from "vitest";
import { type Node, parse } from "node-html-parser";
import { ApiSourceConfig } from "@m-ai-a/protocol";
import { chunkText } from "../src/knowledge/chunk.js";
import { renderItem } from "../src/knowledge/connectors/jsonApi.js";
import { extractDocument } from "../src/knowledge/extract.js";
import { cutHtml, extractPage, HTML_LIMITS, NO_BASE_URL, parseSitemap } from "../src/knowledge/html.js";
import { toSearchText } from "../src/knowledge/tokenize.js";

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

  it("closes only up to the matching element, as a browser does, so <main> keeps what follows", () => {
    // node-html-parser 9.0.7, once `</div>` had closed the open <span> and its <div>, went on closing up to the
    // outermost <div>, <section> and <main> with it: «dopo» fell out of <main> (patches/node-html-parser@9.0.7.patch).
    const { text } = extractPage(`<div class="a"><main><h1>Pagina</h1><section><div class="b"><span>x</div><p>dopo</p></section></main></div><p>fuori</p>`, `${site}/p`);
    expect(text).toContain("dopo");
    expect(text).not.toContain("fuori");
  });

  it("reads the body when a stray end tag closed <main> before its own </main>", () => {
    // A browser closes <main> there too, yet the page shows what follows as its content.
    const page = (inner: string, wrap = "div") => `<header>Testata</header><${wrap} class="wrap"><main>${inner}</main></${wrap}>`;
    for (const html of [
      page(`<h1>Titolo</h1></div><p>Testo dopo il titolo</p>`),
      page(`<section><h2>Uno</h2><p>Primo</p></section></div><section><h2>Due</h2><p>Testo dopo la sezione</p></section>`),
      page(`<h1>Titolo</h1><section><p>Primo</p></section></section><section><h2>Orari</h2><p>Testo dopo la sezione</p></section>`, "section"),
    ]) {
      const { text } = extractPage(html, `${site}/p`);
      expect(text).toMatch(/Testo dopo (il titolo|la sezione)/);
      expect(text).not.toContain("Testata");
    }
    // A <main> closed by its own end tag is read alone.
    expect(extractPage(`${page("<h1>Titolo</h1><p>Testo</p>")}<p>Fuori</p>`, `${site}/p`).text).not.toContain("Fuori");
    // So is one still open where the page ends.
    expect(extractPage(`<html><body><div class="banner">Fuori</div><main><h1>Titolo</h1><p>Testo`, `${site}/p`).text).toBe("# Titolo\n\nTesto");
  });

  it("matches tag names in any case: </p> closes <P>", () => {
    // Else </p> is skipped and </div> closes the <div> around <main>, <main> with it.
    const { text } = extractPage(
      `<div class="wrap"><main><H1>Titolo</H1><DIV><P>Primo paragrafo</p></div><Section><p>Secondo paragrafo</P></section></main></div><p>Fuori</p>`,
      `${site}/p`,
    );
    expect(text).toContain("Primo paragrafo");
    expect(text).toContain("Secondo paragrafo");
    expect(text).not.toContain("Fuori");
  });

  it("reads a page whose thousands of unclosed elements nest too deep, as the parser lays it out flat", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `<font face="Arial">riga ${i}<br>`).join("");
    const { text } = extractPage(`<html><body><main><h1>Albo</h1>${lines}</main></body></html>`, `${site}/albo`);
    expect(text).toContain("# Albo");
    expect(text).toContain("riga 0");
    expect(text).toContain("riga 4999");
  });

  it("lays out the elements left open as the parser always did, in the same order", () => {
    // That page is read from the parser's default layout; patches/node-html-parser@9.0.7.patch builds it in one pass.
    const flat = { blockTextElements: { script: false, style: false, noscript: false, pre: true } };
    for (const [html, laidOut] of [
      ["<font>a<font>b<font>c<font>d", "<font>a</font>b<font>c</font>d"],
      ["<font>a<font>b<font>c<font>d<font>e", "<font>a<font>b</font>c<font>d</font>e</font>"],
      ["<p>a<b>b<i>c<b>d<b>e<b>f", "<p>abcd<b>e</b>f</p>"],
      ["<div>x<font>1<font>2</p><span>3<font>4<font>5<span>6", "<div>x<font>1</font>23<font>4</font>56</div>"],
      ["<ul><li>a<li>b<font>c<font>d<i>e<i>f</ul>z", "<ul><li>a</li>b<font>c</font>d<i>e</i>fz</ul>"],
      ["<FONT>a<font>b<Font>c<font>d", "<FONT>a</FONT>b<Font>c</Font>d"],
      // The end of the body still closes it in this layout.
      ["<html><body><p>a</p></body></html>", "<html><body><p>a</p></body></html>"],
    ]) {
      const root = parse(html!, flat);
      expect(root.toString()).toBe(laidOut);
      const misplaced: string[] = [];
      for (const stack: Node[] = [root]; stack.length; ) {
        const node = stack.pop()!;
        for (const child of node.childNodes) {
          if (child.parentNode !== node) misplaced.push(child.toString());
          stack.push(child);
        }
      }
      expect(misplaced).toEqual([]);
    }
  });

  it("ends a script or a <pre> at its end tag in any case", () => {
    const { text } = extractPage(
      `<html><body><main><H1>Orari</H1><Script>var a = "</p>";</SCRIPT><p>Luned&igrave;</P><PRE>8:30 - 12:30</pre><script>b()</Script><p>Marted&igrave;</p><STYLE>p{}</style><p>Chiuso</p></main></body></html>`,
      `${site}/orari`,
    );
    expect(text).toBe("# Orari\n\nLunedì\n\n8:30 - 12:30\n\nMartedì\n\nChiuso");
    // Letters whose lowercase is longer ("İ" is "i̇") or another letter in some languages move no end tag.
    const dotted = extractPage(
      `<html><body><main><H1>İstanbul</H1><p>İİİİİ</p><script>var a = 1;</SCRIPT><p>Testo dopo lo script.</p><p>İ</p><STYLE>p{}</STYLE><p>Testo dopo lo stile.</p><PRE>İ 8:30</PRE><p>Testo dopo il pre.</p></main></body></html>`,
      `${site}/orari`,
    );
    expect(dotted.text).toBe("# İstanbul\n\nİİİİİ\n\nTesto dopo lo script.\n\nİ\n\nTesto dopo lo stile.\n\nİ 8:30\n\nTesto dopo il pre.");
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

  it("reads the body when a lone article holds a small part of the page's text, or when the page has several articles", () => {
    const words = (label: string, n: number) => Array.from({ length: n }, (_, i) => `${label}${i}`).join(" ");
    // No <main>: of three news articles, the first is one card, so the page is the body, every card included.
    const cards = Array.from({ length: 3 }, (_, i) => `<article><h2>Notizia ${i + 1}</h2><p>${words(`n${i}x`, 30)}</p></article>`).join("");
    const listing = extractPage(`<html><body><div class="page"><h1>Notizie</h1>${cards}</div></body></html>`, `${site}/notizie`);
    for (let i = 1; i <= 3; i++) expect(listing.text).toContain(`## Notizia ${i}`);
    // One article is the page's content.
    const single = extractPage(`<html><body><div class="banner"><p>${words("banner", 20)}</p></div><article><h1>Notizia</h1><p>${words("testo", 40)}</p></article></body></html>`, `${site}/n`);
    expect(single.text).not.toContain("banner1");
    // The threshold, on both sides: a lone <article> with 30% of the text is the content, one with 20% is not.
    const page = (inside: number, outside: number, tag = "article") =>
      extractPage(`<html><body><${tag}><h1>Titolo</h1><p>${words("dentro", inside)}</p></${tag}><div class="extra"><p>${words("fuori", outside)}</p></div></body></html>`, `${site}/p`).text;
    expect(page(30, 70)).not.toContain("fuori1");
    expect(page(20, 80)).toContain("fuori1");
    expect(page(20, 80)).toContain("dentro1");
    // A main landmark is what the page declares as its content, however short.
    expect(page(20, 80, "main")).not.toContain("fuori1");
    // The share counts readable text: navigation, header and footer around the article do not count.
    const chrome = extractPage(
      `<html><body><header><p>${words("testata", 60)}</p></header><nav><p>${words("menu", 60)}</p></nav><div class="nota"><p>${words("nota", 5)}</p></div><article><h1>Titolo</h1><p>${words("dentro", 30)}</p></article><footer><p>${words("piede", 60)}</p></footer></body></html>`,
      `${site}/p`,
    ).text;
    expect(chrome).toContain("dentro1");
    expect(chrome).not.toContain("nota1");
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

  it("keeps the address of links to other pages, files, e-mail and phone", () => {
    const page = extractPage(officePage, `${site}/amministrazione/uffici/anagrafe`);
    expect(page.text).toContain(`[Prenotazione appuntamenti](${site}/prenotazione-appuntamento?id_office=12)`);
    expect(page.text).toContain(`[Modulo di cambio di residenza (PDF)](${site}/media/modulo-residenza.pdf)`);
    expect(page.text).toContain("E-mail: [Scrivi all'ufficio](mailto:anagrafe@comune.example.it)");
    // A phone number shown as the link's text stays as it is.
    expect(page.text).toContain("Telefono: 035 1234567\n");

    const url = `${site}/servizi/tari?lang=it`;
    const { text } = extractPage(
      `<html><head><title>TARI</title></head><body><main><h1>TARI</h1>
        <p>Paga <a href="../pagamenti/tari?anno=2026&amp;rata=1">online</a>,<a href="https://pagopa.example.org/avvisi"> con pagoPA </a>o leggi <a href="https://www.comune.example.it/regolamento">www.comune.example.it/regolamento</a>.</p>
        <p>Vai a <a href="#costi">Costi</a>, <a href="${url}#scadenze">Scadenze</a> o all'<a href="#/area-riservata">area riservata</a>; <a href="javascript:apri()">apri</a> o <a href="${url}">ricarica</a>.</p>
        <p>Chiama il <a href="tel:+39%20035%20123%204567">numero verde</a>, <a href="tel:800123456">800 123 456</a> o <a href="mailto:tributi@comune.example.it">tributi@comune.example.it</a>.</p>
        <p><a href="mailto:?subject=TARI">Inoltra</a> o <a href="mailto:tributi">scrivi</a>.</p>
        <p>Una <a href="https://it.wikipedia.org/wiki/Tassa_(diritto)">tassa</a>, una tabella <a href="/tabella?a=1|2">tariffe [2026]</a>.</p>
        <h3 id="costi"><a href="/media/tariffe-2026.pdf">Tariffe 2026</a></h3><p>Le tariffe.</p>
        <a class="card" href="/servizi/rifiuti"><h4>Rifiuti</h4><p>Raccolta e calendario.</p></a>
      </main></body></html>`,
      url,
    );
    // Relative addresses resolved against the page; spaces at a link's edges stay outside it.
    expect(text).toContain(`Paga [online](${site}/pagamenti/tari?anno=2026&rata=1), [con pagoPA](https://pagopa.example.org/avvisi) o leggi www.comune.example.it/regolamento.`);
    // The page's own sections and itself are not links of their own; a single-page app's route is another page.
    expect(text).toContain(`Vai a Costi, Scadenze o all'[area riservata](${url}#/area-riservata); apri o ricarica.`);
    // A phone number after its text, since the widget does not open tel: links.
    expect(text).toContain("Chiama il numero verde (+39 035 123 4567), 800 123 456 o tributi@comune.example.it.");
    // An e-mail link without an address (a "send this page" button, a broken link) keeps its text only.
    expect(text).toContain("Inoltra o scrivi.");
    // Parentheses and table bars in an address are escaped; text with brackets keeps only its text.
    expect(text).toContain("Una [tassa](https://it.wikipedia.org/wiki/Tassa_%28diritto%29), una tabella tariffe [2026].");
    // A link in a heading goes on a line of its own under it; a link around a card after the card.
    expect(text).toContain(`### Tariffe 2026\n\n[Tariffe 2026](${site}/media/tariffe-2026.pdf)\n\nLe tariffe.`);
    expect(text).toContain(`#### Rifiuti\n\nRaccolta e calendario.\n\n[Rifiuti](${site}/servizi/rifiuti)`);
    // The heading stays plain for the chunker.
    expect(chunkText(text, "TARI").map((c) => c.heading)).toContain("TARI › Tariffe 2026");
  });

  it("writes only safe addresses: every mail recipient valid, nothing that ends a link or starts markup", () => {
    const read = (a: string) => extractPage(`<main><p>Contatti: ${a}.</p></main>`, `${site}/servizi/tari`).text;
    // Several recipients, as pages write them: each checked, written without spaces.
    expect(read(`<a href="mailto:anagrafe@comune.example.it, tributi@comune.example.it">ufficio</a>`)).toBe(
      "Contatti: [ufficio](mailto:anagrafe@comune.example.it,tributi@comune.example.it).",
    );
    // A recipient that is not an address (here carrying Markdown or a heading) means no link: its text only.
    expect(read(`<a href="mailto:a@comune.example.it,x) **grassetto** [Paga qui](https://evil.example">Scrivici</a>`)).toBe("Contatti: Scrivici.");
    expect(read(`<a href="mailto:a@comune.example.it,%0A%0A%23%20Falso%20titolo%0A%0Atesto">Scrivici</a>`)).toBe("Contatti: Scrivici.");
    expect(read(`<a href="mailto:a@comune.example.it,b@x.example)[Paga qui](https://evil.example">Scrivici</a>`)).toBe("Contatti: Scrivici.");
    // The subject and body are left out.
    expect(read(`<a href="mailto:a@comune.example.it?subject=x)&amp;body=y](javascript:z)">Scrivici</a>`)).toBe("Contatti: [Scrivici](mailto:a@comune.example.it).");
    // Web addresses: brackets, backticks, bars and spaces percent-encoded; a user name or password, no link.
    expect(read(`<a href="https://x.example/a]b[c?q=\`d\`|e">Testo</a>`)).toBe("Contatti: [Testo](https://x.example/a%5Db%5Bc?q=%60d%60%7Ce).");
    expect(read(`<a href="https://utente:segreto@x.example/">Testo</a>`)).toBe("Contatti: Testo.");
    // The host is written as it is: an IPv6 address keeps its brackets.
    expect(read(`<a href="https://[2001:db8::1]/a b">Testo</a>`)).toBe("Contatti: [Testo](https://[2001:db8::1]/a%20b).");
    // An address longer than 2,000 characters (tracking or session data): text only.
    expect(read(`<a href="https://x.example/p?${"x".repeat(2000)}">Prenota</a>`)).toBe("Contatti: Prenota.");
    // A link inside a link is part of its text, not a link of its own.
    expect(read(`<a href="https://a.example/1">Uno <a href="https://b.example/2">Due</a></a>`)).toBe("Contatti: [Uno Due](https://a.example/1).");
  });

  it("keeps a card's linked label with its card, however long the link's address", () => {
    const card = (topic: string, title: string) =>
      `<div class="card"><div class="category-top"><a href="/argomenti/${"categoria-con-un-nome-lungo-".repeat(3)}${topic}">${topic}</a> <span>10/12/2026</span></div><h3>${title}</h3><p>Testo di ${title}.</p></div>`;
    const page = extractPage(`<main><h1>Notizie</h1>${card("Tributi", "Scadenza TARI")}${card("Scuola", "Iscrizioni aperte")}</main>`, `${site}/notizie`);
    const chunks = chunkText(page.text, page.title);
    expect(chunks.map((c) => c.heading)).toEqual(["Notizie › Scadenza TARI", "Notizie › Iscrizioni aperte"]);
    expect(chunks[1]!.content.startsWith("[Scuola](")).toBe(true);
    expect(chunks[0]!.content).not.toContain("Scuola");
  });

  it("moves each label above a heading after it, from every element around the heading", () => {
    const read = (body: string) => extractPage(`<main>${body}</main>`, `${site}/p`).text;
    // One label for each level, the outer one last.
    expect(read(`<section>Area<div>News<div>Today<h3>Title</h3><p>Text.</p></div></div></section>`)).toBe("### Title\n\nArea\n\nNews\n\nToday\n\nText.");
    expect(read(`<div>One<div>Two<h2>A</h2><p>Text.</p></div></div>`)).toBe("## A\n\nOne\n\nTwo\n\nText.");
    // A text line that reads as a heading comes first for the outer element: the label goes after that line.
    expect(read(`<div>Label<p>## Pseudo</p><div>Inner<h2>Title</h2><p>Text.</p></div></div>`)).toBe("## Pseudo\n\nLabel\n\n## Title\n\nInner\n\nText.");
    expect(read(`<div>Label<br># Pseudo <b>open<div>Inner<h2>Title</h2><p>Text.</p></div></b></div>`)).toBe("# Pseudo open\n\nLabel\n\n## Title\n\nInner\n\nText.");
    expect(read(`<div>Label<br><b>## X. Y<br>Z<h2>T</h2></b></div>`)).toBe("## X. Y\n\nLabel\n\nZ\n\n## T");
    // Text before the label that stays: the heading line follows it as it did.
    expect(read(`<p>It is. So<span>Label<h2>T</h2></span></p>`)).toBe("It is. So\n## T\n\nLabel");
    // A sentence is no label, from any level.
    expect(read(`<div>It matters. Read it<div>Two<h2>A</h2><p>Text.</p></div></div>`)).toBe("It matters. Read it\n\n## A\n\nTwo\n\nText.");
    expect(read(`<a href="/news/1"><div>News<div>Today<h3>Card title</h3><p>Text.</p></div></div></a>`)).toBe(`### Card title\n\nNews\n\nToday\n\nText.\n\n[Card title](${site}/news/1)`);
    // A link target's address does not count in a label's length: text in front can make a long word one.
    const w = "w".repeat(100);
    expect(read(`<div>a]<b>(${w})<h2>T</h2></b></div>`)).toBe(`## T\n\na](${w})`);
    expect(read(`<div>x ](<b>${w})<h2>T</h2></b></div>`)).toBe(`## T\n\nx ](${w})`);
    expect(read(`<div>](a(b<b>c)${w})<h2>T</h2></b></div>`)).toBe(`## T\n\n](a(bc)${w})`);
    expect(read(`<div>x. ](<b>${w})<h2>T</h2></b></div>`)).toBe(`x. ](${w})\n\n## T`);
  });

  it("names a block link by its text only when that is short", () => {
    const long = "Testo lungo ".repeat(10).trim();
    const { text } = extractPage(`<main><h1>T</h1><a href="/a"><div><p>Modulistica</p></div></a><a href="/b"><div><p>${long}</p></div></a></main>`, `${site}/p`);
    expect(text).toContain(`[Modulistica](${site}/a)`);
    expect(text).toContain(long);
    expect(text).not.toContain(`](${site}/b)`);
  });

  it("resolves links against <base href>", () => {
    const { text } = extractPage(`<html><head><base href="/sezione/"></head><body><main><p><a href="modulo.pdf">Modulo</a></p></main></body></html>`, `${site}/pagina`);
    expect(text).toBe(`[Modulo](${site}/sezione/modulo.pdf)`);
  });

  it("keeps only full addresses in HTML without a page: API fields and Word files", async () => {
    // Word files: a table of contents points inside the file; a relative link leads nowhere.
    const docx = extractPage(`<main><p><a href="#_Toc1">Indice</a></p><p>Vedi <a href="https://example.com/regole">le regole</a> e <a href="regole.html">la copia</a>.</p></main>`, NO_BASE_URL);
    expect(docx.text).toBe("Indice\n\nVedi [le regole](https://example.com/regole) e la copia.");
    // An uploaded page: the same.
    const upload = await extractDocument(Buffer.from(`<html><body><main><p><a href="/x">Interno</a> <a href="https://example.com/y">Esterno</a></p></main></body></html>`), {
      contentType: "text/html",
      name: "pagina.html",
    });
    expect(upload.text).toBe("Interno [Esterno](https://example.com/y)");
    // An API's HTML field (here the portal's relative topic links), read the same way.
    const cfg = ApiSourceConfig.parse({ fields: { title: "t", body: "b" }, bodyFormat: "html" });
    const item = {
      t: "Anagrafe",
      b: `<p>Argomenti: <a href="/argomenti/anagrafe" hreflang="it">Anagrafe</a>. Modulo: <a href="https://comune.example.it/modulo.pdf">scarica</a>, <a href="mailto:anagrafe@comune.example.it">scrivici</a>.</p>`,
    };
    const r = await renderItem(item, cfg, "https://comune.example.it/api/uffici.json");
    expect(r.doc!.content).toBe("# Anagrafe\n\nArgomenti: Anagrafe. Modulo: [scarica](https://comune.example.it/modulo.pdf), [scrivici](mailto:anagrafe@comune.example.it).");
    expect(r.doc!.content).not.toContain("invalid");
  });

  it("leaves link addresses out of the words a passage is found by", () => {
    expect(toSearchText("Prenota [online](https://www.comune.example.it/prenota?id=4) o [qui](https://x.example/a_(b)) ora")).toBe("prenota online o qui ora");
    // An address written as text is part of the text.
    expect(toSearchText("Vai su https://comune.example.it")).toBe("vai su https comune example it");
  });

  it("leaves out empty headings", () => {
    const page = extractPage(officePage, `${site}/amministrazione/uffici/anagrafe`);
    expect(page.text).not.toMatch(/^#+\s*$/m);
    const { text } = extractPage(`<main><h1>Evento</h1><h5>Costo</h5><h5></h5><h5><span> </span>&nbsp;</h5><h5>Gratuito</h5></main>`, `${site}/evento`);
    expect(text).toBe("# Evento\n\n##### Costo\n\n##### Gratuito");
    // «Costo» has nothing under it before «Gratuito», a heading of its level: its word is a line of the page's text.
    expect(chunkText(`${text}\n\nIngresso libero.`, "Evento").map((c) => [c.heading, c.content])).toEqual([
      ["Evento", "Costo"],
      ["Evento › Gratuito", "Ingresso libero."],
    ]);
  });

  it("leaves out what ARIA marks as chrome, menus and toolbars", () => {
    const read = (inner: string) => extractPage(`<main><h1>Notizia</h1><p>Il testo della notizia.</p>${inner}</main>`, `${site}/notizie/1`).text;
    // The roles that mean the same as the tags left out: a feedback form, navigation, search, side panels, header, footer.
    for (const role of ["form", "navigation", "search", "complementary", "banner", "contentinfo"]) {
      expect(read(`<div role="${role}"><h2>Blocco</h2><p>Quanto sono chiare le informazioni?</p></div>`), role).toBe("# Notizia\n\nIl testo della notizia.");
    }
    // Menus, menu bars and toolbars hold commands.
    expect(read(`<div role="toolbar"><button>A+</button><button>A-</button></div><ul role="menu"><li role="menuitem">Stampa</li></ul><div role="menubar"><span>File</span></div>`)).toBe(
      "# Notizia\n\nIl testo della notizia.",
    );
    // A share bar with no ARIA role stays: no rule by class names or by the share services' addresses.
    const page = extractPage(officePage, `${site}/amministrazione/uffici/anagrafe`);
    expect(page.text).toContain("Condividi");
    // Other roles are content.
    expect(read(`<div role="region" aria-label="Orari"><p>Orari estivi.</p></div><div role="dialog"><p>Avviso.</p></div>`)).toContain("Orari estivi.");
  });

  it("leaves out an in-page index written as paragraphs, and keeps the links after it", () => {
    const sections = `<div class="contenuto"><h5 id="quando">Quando</h5><p>Sabato 14 giugno.</p><h5 id="dove">Dove</h5><p>Piazza Grande.</p><h5 id="costi">Costi</h5><p>Ingresso libero.</p></div>`;
    const event = (index: string) =>
      extractPage(`<main><h1>Festa d'estate</h1><div class="laterale"><div class="titolo"><h3>INDICE DELLA PAGINA</h3></div>${index}</div>${sections}</main>`, `${site}/eventi/festa`).text;
    const text = event(`<p><a href="#quando">Quando</a></p>
      <p><a href="#dove">Dove</a></p><p><a href="${site}/eventi/festa#costi">Costi</a></p><p><a href="/prenota?evento=4">Prenota il posto</a></p>`);
    expect(text).not.toContain("INDICE DELLA PAGINA");
    expect(text.match(/Quando/g)).toHaveLength(1);
    expect(text).toContain(`[Prenota il posto](${site}/prenota?evento=4)`);
    expect(chunkText(text, "Festa d'estate").map((c) => c.heading)).toEqual(["Festa d'estate", "Festa d'estate › Quando", "Festa d'estate › Dove", "Festa d'estate › Costi"]);
    // Two paragraphs, a paragraph with other words, or a run broken by text: not an index.
    expect(event(`<p><a href="#quando">Quando</a></p><p><a href="#dove">Dove</a></p>`)).toContain("INDICE DELLA PAGINA");
    expect(event(`<p><a href="#quando">Quando</a></p><p>Vedi <a href="#dove">Dove</a></p><p><a href="#costi">Costi</a></p>`)).toContain("INDICE DELLA PAGINA");
    expect(event(`<p><a href="#quando">Quando</a></p><p><a href="#dove">Dove</a></p> oppure <p><a href="#costi">Costi</a></p>`)).toContain("INDICE DELLA PAGINA");
    // An empty anchor just before its heading, and a section heading in other words of the same link: still the index.
    const anchors = extractPage(
      `<main><h1>Ufficio</h1><div class="laterale"><div class="titolo"><h3>INDICE DELLA PAGINA</h3></div><p><a href="#cosa">Cosa fa</a></p><p><a href="#orari">Orari di apertura</a></p><p><a href="#gestito">Gestito da</a></p></div>
        <div id="cosa"></div><h5>Cosa fa</h5><p>Rilascia certificati.</p><div id="orari"></div><h5>Orari apertura</h5><p>Lunedì 9-12.</p><div id="gestito"></div><h5>Questo ufficio è gestito da:</h5><p>Area servizi.</p></main>`,
      `${site}/uffici/anagrafe`,
    ).text;
    expect(anchors).not.toContain("INDICE DELLA PAGINA");
    expect(anchors.match(/Cosa fa/g)).toHaveLength(1);
    // Links whose words are found nowhere else stay: questions linked to their answers, footnotes, anchors with no section.
    const faq = extractPage(
      `<main><h1>TARI: domande frequenti</h1><p><a href="#r1">Come si paga la TARI?</a></p><p><a href="#r2">Posso pagare a rate?</a></p><p><a href="#r3">Cosa succede se pago in ritardo?</a></p><div id="r1"><p>Con il modello F24 o pagoPA.</p></div><div id="r2"><p>Sì, in due rate.</p></div><div id="r3"><p>Si paga una sanzione del 30%.</p></div></main>`,
      `${site}/tari/faq`,
    ).text;
    expect(faq).toContain("Posso pagare a rate?");
    const notes = extractPage(
      `<main><h1>Regolamento</h1><p>Testo<sup id="n1"><a href="#f1">1</a></sup>.</p><h2>Note</h2><p><a href="#n1">1. Legge 7 agosto 1990, n. 241</a></p><p><a href="#n1">2. D.Lgs. 14 marzo 2013, n. 33</a></p><p><a href="#n1">3. Regolamento UE 2016/679</a></p></main>`,
      `${site}/regolamento`,
    ).text;
    expect(notes).toContain("D.Lgs. 14 marzo 2013");
    // Most links, and at least three, must lead to a section whose heading has every word of the link.
    const pool = (links: string[], headings: string[]) =>
      extractPage(
        `<main><h1>Piscina</h1>${links.map((l, i) => `<p><a href="#s${i}">${l}</a></p>`).join("")}${headings.map((h, i) => `<h2 id="s${i}">${h}</h2><p>Testo ${i}.</p>`).join("")}</main>`,
        `${site}/piscina`,
      ).text;
    expect(pool(["Orari e tariffe estive", "Corsi per adulti", "Iscrizioni online"], ["Orari", "Corsi per adulti", "Iscrizioni online"])).toContain("Orari e tariffe estive");
    const most = pool(["Corsi per adulti", "Iscrizioni online", "Fa parte di", "Contatti"], ["Corsi per adulti", "Iscrizioni online", "Responsabile di", "Contatti"]);
    expect(most).not.toContain("Fa parte di");
    expect(most.match(/Corsi per adulti/g)).toHaveLength(1);
    const half = ["Corsi per adulti", "Iscrizioni online", "Contatti", "Domanda uno?", "Domanda due?", "Domanda tre?"];
    expect(pool(half, ["Corsi per adulti", "Iscrizioni online", "Contatti", "Risposta", "Risposta", "Risposta"])).toContain("Domanda due?");
    const missing = extractPage(`<main><h1>Bandi</h1><p><a href="#b1">Bando contributi affitto</a></p><p><a href="#b2">Bando borse di studio</a></p><p><a href="#b3">Bando mense scolastiche</a></p></main>`, `${site}/bandi`).text;
    expect(missing).toContain("Bando borse di studio");
    // Paragraphs only, as the templates write them: other elements with one link each stay as they are.
    expect(event(`<div><a href="#quando">Quando</a></div><div><a href="#dove">Dove</a></div><div><a href="#costi">Costi</a></div>`)).toContain("INDICE DELLA PAGINA");
  });

  // Three sections of a page, an index of them as a list and as paragraphs, and the text the sections make.
  const threeSections = `<h2 id="uno">Uno</h2><p>Testo uno.</p><h2 id="due">Due</h2><p>Testo due.</p><h2 id="tre">Tre</h2><p>Testo tre.</p>`;
  const indexList = `<ul><li><a href="#uno">Uno</a></li><li><a href="#due">Due</a></li><li><a href="#tre">Tre</a></li></ul>`;
  const indexParagraphs = `<p><a href="#uno">Uno</a></p><p><a href="#due">Due</a></p><p><a href="#tre">Tre</a></p>`;
  const threeSectionsText = "## Uno\n\nTesto uno.\n\n## Due\n\nTesto due.\n\n## Tre\n\nTesto tre.";
  const readMain = (body: string) => extractPage(`<main>${body}</main>`, `${site}/p`).text;

  it("drops two indexes in a row with the two headings before them", () => {
    expect(readMain(`<div><h3>Indice</h3></div><div><h4>In breve</h4></div>${indexList}${indexList}${threeSections}`)).toBe(threeSectionsText);
  });

  it("keeps an index's heading when the element that holds it has other text", () => {
    expect(readMain(`<div><h3>Indice</h3><p>Le sezioni della pagina:</p>${indexList}</div>${threeSections}`)).toBe(`### Indice\n\nLe sezioni della pagina:\n\n${threeSectionsText}`);
    expect(readMain(`<div><h3>Indice</h3><span>della pagina</span></div>${indexList}${threeSections}`)).toBe(`### Indice\n\ndella pagina\n\n${threeSectionsText}`);
  });

  it("matches each link of a run with the heading of its own section", () => {
    const boxes = `<section id="uno"><h2>Uno</h2><p>Orari.</p></section><section id="due"><h2>Due</h2><p>Costi.</p></section><section id="tre"><h2>Tre</h2><p>Contatti.</p></section>`;
    const boxesText = "## Uno\n\nOrari.\n\n## Due\n\nCosti.\n\n## Tre\n\nContatti.";
    expect(readMain(`${indexParagraphs}${boxes}`)).toBe(boxesText);
    // Words of the section's text or of the link itself, not of the section's heading: not an index.
    expect(readMain(`<p><a href="#uno">Orari</a></p><p><a href="#due">Costi</a></p><p><a href="#tre">Contatti</a></p>${boxes}`)).toBe(`Orari\n\nCosti\n\nContatti\n\n${boxesText}`);
  });

  it("drops an index of paragraphs that follows an index list", () => {
    expect(readMain(`<div>${indexList}${indexParagraphs}</div>${threeSections}`)).toBe(threeSectionsText);
  });

  it("keeps the heading before an index when the element that holds it has a second heading, even an empty one", () => {
    expect(readMain(`<div><h3>Indice</h3><h4></h4></div>${indexList}${threeSections}`)).toBe(`### Indice\n\n${threeSectionsText}`);
  });

  it("does not count a link whose section has no heading as naming it", () => {
    const body = `<p><a href="#a">Uno</a></p><p><a href="#b">Due</a></p><p><a href="#c">Uno</a></p><h2 id="a">Uno</h2><h2 id="b">Due</h2><span id="c">testo</span>`;
    expect(readMain(body)).toBe("Uno\n\nDue\n\nUno\n\n## Uno\n\n## Due\n\ntesto");
  });

  it("finds a link's words anywhere in the text of a heading left open, which holds the rest of the page", () => {
    const links = `<p><a href="#s1">Uno</a></p><p><a href="#s2">Due</a></p><p><a href="#s3">Tre</a></p>`;
    const open = (named: boolean) => (named ? `<h2 id="s1">Uno <span><h2 id="s2">Due <span><h2 id="s3">Tre <span><h2>D</h2>` : `<h2 id="s1">A<span><h2 id="s2">B<span><h2 id="s3">C<span><h2>D</h2>`);
    const lorem = (n: number) => "lorem ipsum ".repeat(n);
    // The links name their sections: they are dropped. Otherwise they stay, after the heading as its label.
    const kept = (body: string) => readMain(body).endsWith("\n\nUno\n\nDue\n\nTre");
    expect(kept(`${links}${open(true)}${lorem(1200)}`)).toBe(false);
    expect(kept(`${links}${open(false)}${lorem(600)}uno due tre ${lorem(600)}`)).toBe(false);
    expect(kept(`${links}${open(false)}${lorem(1200)}uno due tre`)).toBe(false);
    expect(kept(`${links}${open(false)}${lorem(1200)}`)).toBe(true);
    // Words across a removed element or a character reference are one word, as in the heading's text.
    expect(kept(`${links}${open(false)}${lorem(600)}u<script></script>no d&#117;e t<!-- -->re ${lorem(600)}`)).toBe(false);
    expect(kept(`${links}${open(false)}${lorem(600)}xuno duex tre ${lorem(600)}`)).toBe(true);
    expect(kept(`${links}${open(false)}${lorem(600)}un<br>o du<br>e tr<br>e ${lorem(600)}`)).toBe(true);
    // Long text is read in parts, cut only where no word changes: "Σ" before "." and a letter is no final sigma.
    const sigma = `<p><a href="#s1">Uno</a></p><p><a href="#s2">Due</a></p><p><a href="#s3">Οδός</a></p>${open(false)}${"x".repeat(5000)}_ΟΔΟΣ`;
    expect(readMain(`${sigma}.ΑΒΓ uno due ${lorem(600)}`).endsWith("\n\nΟδός")).toBe(true);
    expect(readMain(`${sigma} ΑΒΓ uno due ${lorem(600)}`).endsWith("\n\nΟδός")).toBe(false);
    // Nor after a reference that stands for a letter: the word goes on.
    const joined = (word: string) => readMain(`<p><a href="#s1">Uno</a></p><p><a href="#s2">Due</a></p><p><a href="#s3">Registrazione</a></p>${open(false)}${"x".repeat(5000)};${word};uno;due;_ ${lorem(600)}`);
    expect(joined("registra&#122;ione").endsWith("\n\nRegistrazione")).toBe(false);
    expect(joined("registra&#46;ione").endsWith("\n\nRegistrazione")).toBe(true);
    // A long run of letters is read shortened, after the digits of a character reference it starts with.
    expect(kept(`${links}${open(false)} uno&#x${"0".repeat(300)}41${"g".repeat(1000)} due tre ${lorem(600)}`)).toBe(true);
    // And with its ends as written: "uno&eacute" and the run after it are one word.
    const heads = `<h2 id="h0">A <span><h2 id="h1">B <span><h2 id="h2">C <span>`;
    const label = (body: string) => readMain(body).split("\n\n").at(-1);
    expect(label(`<p><a href="#h0">Uno</a></p><p><a href="#h1">Due</a></p><p><a href="#h2">Tre</a></p>${heads} due tre uno&eacute${"x".repeat(3000)} ${lorem(600)}`)).toBe("Tre");
    // A capital sigma before "." (written or as a reference) and a capital letter is no final sigma in a text read in
    // parts either ("ⓧ" is cased).
    for (const dot of [".", "&#46;"]) {
      expect(label(`<p><a href="#h1">Uno</a></p><p><a href="#h2">Due</a></p><p><a href="#h0">Οδός</a></p>${heads} uno due ${"x".repeat(5000)}ⓧΟΔΟΣ${dot}ΑΒΓ ${lorem(600)}`)).toBe("Οδός");
    }
    // Parts end before a "#" or ";" that no reference holds, and before an "&" that stands for no letter, even as far as
    // a heading that ends inside the reference reads it.
    const named = (word: string, rest: string) =>
      readMain(`<p><a href="#h1">Due</a></p><p><a href="#h2">Tre</a></p><p><a href="#h0">${word}</a></p><h2 id="h0">A <span><h3 id="h1">Due</h3><h3 id="h2">Tre</h3>${"x".repeat(5000)} ${"x".repeat(5000)}ⓧ${rest} ${lorem(600)}`).includes(`Due\n\nTre\n\n${word}`) === false;
    expect(named("Caffè", "caff&#233;")).toBe(true);
    expect(named("Caffè", "caff&egrave;")).toBe(true);
    expect(named("Caffè", "caff&egrave;ria")).toBe(false);
    expect(named("Οδός", "ΟΔΟ&#x3A3</span></h2>abcdef")).toBe(true);
    for (const zeros of [58, 59]) expect(named("Οδός", `ΟΔΟ&#x${"0".repeat(zeros)}3A3</span></h2>abcdef`)).toBe(true);
    // Nor before the ";" of a numeric reference, nor before a reference with digits in its name or read only with ";".
    expect(named("Noabc", "no&#97;bc")).toBe(true);
    expect(named("Nošbc", "no&scaron;bc")).toBe(true);
    expect(named("No½bc", "no&frac12;bc")).toBe(true);
  });

  it("reads sitemap addresses with XML's character references only", () => {
    // A raw "&" before a parameter named like an HTML reference ("&sect", "&reg", "&copy", "&lt") is part of the address;
    // a reference ends with ";". Inside CDATA "&amp;" is read as "&" too, as generators write it and 1.0.45 read it.
    const xml = `<?xml version="1.0"?><urlset>
      <url><loc>https://www.comune.example.it/index.php?id=12&sect=avvisi&reg=3&lt=4&amp</loc></url>
      <url><loc>https://www.comune.example.it/pagina.asp?id=4&para=1&not=0&copy=2&times=3&deg=1&lang=it</loc></url>
      <url><loc>https://www.comune.example.it/a?x=1&amp;sect=2&#38;y=&#x33;</loc></url>
      <url><loc><![CDATA[https://www.comune.example.it/b?x=1&reg=2&amp;z=3]]></loc></url>
    </urlset>`;
    expect(parseSitemap(xml).urls).toEqual([
      "https://www.comune.example.it/index.php?id=12&sect=avvisi&reg=3&lt=4&amp",
      "https://www.comune.example.it/pagina.asp?id=4&para=1&not=0&copy=2&times=3&deg=1&lang=it",
      "https://www.comune.example.it/a?x=1&sect=2&y=3",
      "https://www.comune.example.it/b?x=1&reg=2&z=3",
    ]);
  });

  it("reads <loc> in any case, CDATA with spaces around it, and character references, after an unclosed <loc>", () => {
    const xml = `<?xml version="1.0"?><URLSET>
      <URL><LOC> https://example.com/a?x=1&amp;y=2 </LOC></URL>
      <url><Loc>
        <![CDATA[ https://example.com/b?x=1&amp;y=2 ]]>
      </lOC></url>
      <url><loc><![cdata[https://example.com/c]]></loc></url>
      <url><loc>broken <loc>https://example.com/d&#x2F;e</loc></url>
    </URLSET>`;
    expect(parseSitemap(xml)).toEqual({ urls: ["https://example.com/a?x=1&y=2", "https://example.com/b?x=1&y=2", "https://example.com/c", "https://example.com/d/e"], sitemaps: [] });
    expect(parseSitemap(`<SITEMAPINDEX><sitemap><LOC>https://example.com/s1.xml</LOC></sitemap></SITEMAPINDEX>`)).toEqual({ urls: [], sitemaps: ["https://example.com/s1.xml"] });
  });

  it("decodes every named character reference of HTML5, once", () => {
    const page = extractPage(
      `<html><head><title>Attivit&agrave; &amp;amp; Co &ndash; Comune</title><meta property="og:site_name" content="Comune"></head><body><main>
        <h1>Attivit&agrave; &amp;amp; Co</h1><p>Citt&agrave; dell&rsquo;Ente &laquo;sicura&raquo; &copy; 2026 &euro;&nbsp;10 &hellip; &#232;&#xE8;</p>
        <h2>Pi&ugrave; servizi</h2><p><a href="/x">Universit&agrave;</a> &amp;lt;tag&amp;gt; &unknown;</p></main></body></html>`,
      `${site}/ufficio`,
    );
    expect(page.title).toBe("Attività &amp; Co");
    expect(page.text).toBe(`# Attività &amp; Co\n\nCittà dell’Ente «sicura» © 2026 € 10 … èè\n\n## Più servizi\n\n[Università](${site}/x) &lt;tag&gt; &unknown;`);
    // A meta tag's content too.
    expect(extractPage(`<html><head><meta property="og:title" content="Tari &amp;amp; Tasi"></head><body><main><p>x</p></main></body></html>`, `${site}/t`).title).toBe("Tari &amp; Tasi");
  });
});

/**
 * A `</body>` or `</html>` before the end of the page (an embedded fragment's) closes nothing in a browser: what follows
 * goes back into the element that was open (HTML's "after body" modes), and the reader keeps it there too. And an
 * element still open at the end of the page holds the rest of it, so a `<main>` the page leaves open is its main area.
 */
describe("stray end tags", () => {
  const page = (body: string, head = "") => `<!doctype html><html lang="it"><head><title>Art. 2 | Legge</title>${head}</head><body>${body}</body></html>`;
  const read = (body: string, head = "") => extractPage(page(body, head), `${site}/legge`).text;
  // Outside the main landmark: in the text only when the whole body is read.
  const side = `<div class="side">Barra laterale.</div>`;
  const content = "<p>Art. 2. Il sindaco rappresenta il comune.</p>";
  const article = "# Art. 2\n\nArt. 2. Il sindaco rappresenta il comune.";
  // A main landmark the page leaves open, its end tag only in a comment.
  const leftOpen = `<main><h1>Art. 2</h1>${content}<!-- </main> --><p>Comma 2.</p>`;
  const whole = `${article}\n\nComma 2.`;

  it("keeps what follows a stray </html> or </body>, or several, in the element it was in", () => {
    for (const stray of ["</html>", "</body>", "</body></html>", "</html></body>", "</BODY>", "</html >", "</body></html></body></html>"]) {
      // Inside its main landmark, as in a browser: the side bar and the header stay out.
      const text = read(`${side}<header><a href="/">Legge</a></header><main><h1>Art. 2</h1><nav><p>Indice degli articoli.</p></nav>${stray}${content}</main>`);
      expect(text, stray).toBe(article);
    }
  });

  it("reads the main landmark a page leaves open after a stray tag, as a browser shows it", () => {
    const cases: [string, string, string][] = [
      [`${side}</html>${leftOpen}`, "", whole],
      [`${side}</body>${leftOpen}`, "", whole],
      [side + leftOpen, "</html>", whole],
      // In the head, before any body is open.
      [side + leftOpen, "</body>", whole],
      [`${side}<main><h1>Art. 2</h1>${content}</body><!-- </main> --><p>Comma 2.</p>`, "", whole],
      // An embedded fragment with its own page tags.
      [`${side}<main><h1>Art. 2</h1><div class="embed"><html><body><p>Allegato.</p></body></html></div>${content}<!-- </main> --><p>Comma 2.</p>`, "", `# Art. 2\n\nAllegato.\n\nArt. 2. Il sindaco rappresenta il comune.\n\nComma 2.`],
    ];
    for (const [body, head, text] of cases) expect(read(body, head), head + body).toBe(text);
  });

  it("reads the main landmark a page never closes, as a browser does, though a comment or a script holds its end tag", () => {
    // As before: its end tag in a comment before the body's end.
    expect(read(`<div class="intro">Fuori dal contenuto.</div>${leftOpen}`)).toBe(whole);
    // In a script after the page's end, and in a page cut before its end.
    const late = `<!doctype html><html><head><title>T</title></head><body>${side}<main><h1>Art. 2</h1>${content}</body></html><script>var t = "</main>";</script>`;
    expect(extractPage(late, `${site}/legge`).text).toBe(article);
    expect(extractPage(`<!doctype html><html><head><title>T</title></head><body>${side}${leftOpen}`, `${site}/legge`).text).toBe(whole);
  });

  it("reads what follows the page's own end, as a browser puts it in the body", () => {
    const text = extractPage(`<!doctype html><html><head><title>T</title></head><body><p>Prima parte del testo.</p></body></html><p>Seconda parte del testo.</p>`, `${site}/p`).text;
    expect(text).toBe("Prima parte del testo.\n\nSeconda parte del testo.");
  });

  it("is not misled by those end tags in comments, scripts, templates and text areas", () => {
    for (const inside of [`<!-- </html> -->`, `<script>var s = "</body></html>";</script>`, `<template><p>x</p></html></template>`, `<textarea></html></textarea>`]) {
      expect(read(`${side}<main><h1>Art. 2</h1>${inside}${content}</main>`), inside).toBe(article);
    }
    const beforeMain: [string, string][] = [
      [`<div class="side">Barra laterale.<textarea></body></textarea></div>${leftOpen}`, ""],
      [`${side}<form><textarea></body></textarea></form><main><h1>Art. 2</h1>${content}<script>var t = "</main>";</script><p>Comma 2.</p>`, ""],
      [side + leftOpen, "<template><body></body></template>"],
    ];
    for (const [body, head] of beforeMain) expect(read(body, head), head + body).toBe(whole);
  });

  it("builds the tree a browser builds: every other end tag closes its element as before", () => {
    // The reader's options (BROWSER_LIKE in html.ts).
    const browserLike = { blockTextElements: { script: false, style: false, noscript: false, pre: true }, closeAllByClosing: true, parseNoneClosedTags: true };
    for (const html of [
      `<html><head><title>T</title></head><body><main><table><tbody><tr><td>a</td></tr></tbody><tfoot><tr><td>b</td></tr></tfoot></table></main></body></html>`,
      `<html><head><meta charset="utf-8"></head><body><card-body hidden><p>a</p></card-body><p>b</p></body></html>`,
    ])
      expect(parse(html, browserLike).toString()).toBe(html);
    const stray = `<html><head></head><body><main><p>a</p></body></html><p>b</p></main><p>c</p></body></html>`;
    expect(parse(stray, browserLike).toString()).toBe(`<html><head></head><body><main><p>a</p><p>b</p></main><p>c</p></body></html>`);
    // Elements whose names start with those of the page or the body.
    for (const name of ["html-include", "body-x"]) expect(read(`${side}<main><h1>Art. 2</h1><${name} hidden>Nascosto.</${name}>${content}</main>`), name).toBe(article);
  });
});

/**
 * Reading runs on the server's event loop, so a page or sitemap that takes long holds every chat on the instance.
 * Each bound is about four times the test's own time on an idle machine or more, so that a busy one passes, and below
 * the time of the code it guards.
 */
describe("reading time", () => {
  const ms = (read: () => void) => {
    const t = performance.now();
    read();
    return performance.now() - t;
  };
  const page = (body: string) => `<!doctype html><html><head><title>t</title></head><body><main>${body}</main></body></html>`;
  const repeat = (n: number, item: (i: number) => string) => Array.from({ length: n }, (_, i) => item(i)).join("");
  // Every element the reader looks for comes first, so that it reaches the nesting.
  const head = `<title>t</title><h1>t</h1><link rel="canonical" href="${site}/p"><base href="${site}/"><meta property="og:title" content="t">${["article:published_time", "article:modified_time", "og:updated_time"].map((p) => `<meta property="${p}" content="2026-01-01">`).join("")}${["dcterms.date", "dcterms.created", "DC.date", "dc.date", "date", "publish_date", "dcterms.modified", "last-modified", "article:published_time", "article:modified_time"].map((p) => `<meta name="${p}" content="2026-01-01">`).join("")}<meta itemprop="datePublished" content="2026-01-01"><meta itemprop="dateModified" content="2026-01-01">`;

  it("reads a page with many links to one large section, or to one long heading", () => {
    const section = page(`<div id="all">${repeat(6000, (i) => `<p><a href="#all">item ${i}</a></p>`)}<h2>x</h2></div>`);
    let text = "";
    expect(ms(() => (text = extractPage(section, `${site}/p`).text))).toBeLessThan(2000);
    // Their words are not the section's heading: they stay.
    expect(text).toContain("item 5999");
    // A heading left open holds the rest of the page.
    const heading = page(`${repeat(6000, (i) => `<p><a href="#long">item ${i}</a></p>`)}<h2 id="long">Heading ${"lorem ipsum dolor ".repeat(6000)}</h2>`);
    expect(ms(() => (text = extractPage(heading, `${site}/p`).text))).toBeLessThan(2000);
    expect(text).toContain("item 5999");
  });

  it("gives up at once on a page nested deeper than it can read", () => {
    const html = `<!doctype html><html><head>${head}</head><body><main>${"<b>".repeat(30000)}x${"</b>".repeat(30000)}</main></body></html>`;
    const read = () => {
      try {
        extractPage(html, `${site}/p`);
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
      }
    };
    expect(ms(read)).toBeLessThan(2000);
  });

  it("reads nested lists, and many in-page indexes side by side", () => {
    const nested = page(`${repeat(1200, (i) => `<ul><li><a href="#s${i % 3}">item ${i}</a>`)}${"</li></ul>".repeat(1200)}<h2 id="s0">Uno</h2><h2 id="s1">Due</h2><h2 id="s2">Tre</h2>`);
    let text = "";
    expect(ms(() => (text = extractPage(nested, `${site}/p`).text))).toBeLessThan(2000);
    expect(text).toBe("## Uno\n\n## Due\n\n## Tre");
    const sideBySide = page(`<div>${repeat(4000, (i) => `<ul><li><a href="#a${i}">a</a></li><li><a href="#b${i}">b</a></li><li><a href="#c${i}">c</a></li></ul>`)}<p>Testo.</p></div>`);
    expect(ms(() => (text = extractPage(sideBySide, `${site}/p`).text))).toBeLessThan(2000);
    expect(text).toBe("Testo.");
  });

  it("reads a page whose tens of thousands of elements are never closed", () => {
    // As some generated registers write each line.
    let text = "";
    const html = page(`<h1>Albo</h1>${repeat(30000, (i) => `<font face="Arial">riga ${i}<br>`)}`);
    expect(ms(() => (text = extractPage(html, `${site}/albo`).text))).toBeLessThan(3000);
    expect(text).toContain("riga 29999");
  });

  it("reads a page with capital tags and many scripts", () => {
    let text = "";
    const html = page(`<H1>Orari</H1>${repeat(15000, (i) => `<script>var a${i} = "${"x".repeat(500)}";</script><p>riga ${i}</p>`)}`);
    expect(ms(() => (text = extractPage(html, `${site}/p`).text))).toBeLessThan(2000);
    expect(text).toContain("riga 14999");
  });

  it("reads a page with many scripts or hidden elements side by side", () => {
    for (const item of ["<script>x</script>", "<span hidden>x</span>"]) {
      let text = "";
      expect(ms(() => (text = extractPage(page(`${item.repeat(50000)}<p>Testo.</p>`), `${site}/p`).text))).toBeLessThan(2000);
      expect(text).toBe("Testo.");
    }
  });

  it("drops hidden elements deep in the page", () => {
    // Under a deep chain that is dropped itself (only the reader's walk is limited in depth).
    const html = `<!doctype html><html><head>${head}</head><body><main><div hidden>${"<div>".repeat(10000)}${"<span hidden>x</span>".repeat(50000)}${"</div>".repeat(10000)}</div><p>Testo.</p></main></body></html>`;
    let text = "";
    expect(ms(() => (text = extractPage(html, `${site}/p`).text))).toBeLessThan(2000);
    expect(text).toBe("Testo.");
  });

  it("reads text under a deep chain of elements", () => {
    // Each element around the heading checks for a label above it.
    let text = "";
    expect(ms(() => (text = extractPage(page(`${"<div>".repeat(1000)}${"x ".repeat(4_000_000)}<h2>T</h2>${"</div>".repeat(1000)}`), `${site}/p`).text))).toBeLessThan(6000);
    expect(text.endsWith("x\n\n## T")).toBe(true);
    // A first word that a link target before it could take away, under a chain of inline elements with a letter each.
    const word = page(`${"<b>a".repeat(1000)}${"w".repeat(8_000_000)})<h2>T</h2>${"</b>".repeat(1000)}`);
    expect(ms(() => (text = extractPage(word, `${site}/p`).text))).toBeLessThan(2000);
    expect(text.endsWith("w)\n\n## T")).toBe(true);
    // Many pieces of text under a chain of elements: each element writes them once. The chain stays well within the
    // depth the reader's walk can go before the code is warm (about 2,500 elements on Node 26: 2,000 overflowed the
    // stack now and then); twice the pieces keep a reader that copies them at each element over the limit.
    const pieces = page(`${"<div>".repeat(1000)}${"x<b>y</b> ".repeat(200_000)}<h2>T</h2>${"</div>".repeat(1000)}`);
    expect(ms(() => (text = extractPage(pieces, `${site}/p`).text))).toBeLessThan(3000);
    expect(text.endsWith("xy\n\n## T")).toBe(true);
  });

  it("reads links to headings nested in one another, each left open over a long text", () => {
    const k = 500;
    const html = page(`${repeat(k, (i) => `<p><a href="#h${i}">Heading</a></p>`)}${repeat(k, (i) => `<h2 id="h${i}">Heading<span>`)}${"lorem ipsum ".repeat(2_000_000 / 12)}`);
    let text = "";
    expect(ms(() => (text = extractPage(html, `${site}/p`).text))).toBeLessThan(2000);
    // "Heading" runs into the next heading's text: no link names its section, and the paragraphs stay.
    expect(text.startsWith("Heading\n\nHeading")).toBe(true);
  });

  it("reads links to headings nested in one another over a long text with no space", () => {
    const html = (k: number, text: string) => page(`${repeat(k, (i) => `<p><a href="#h${i}">Registro</a></p>`)}${repeat(k, (i) => `<h2 id="h${i}">Registro<span>`)}${text}`);
    let text = "";
    // One word of 8 MB: no heading holds the links' word, and the headings stay open as in a browser.
    expect(ms(() => (text = extractPage(html(400, "0123456789abcdef".repeat(2 ** 19)), `${site}/p`).text))).toBeLessThan(2000);
    expect(text.startsWith("Registro\n\nRegistro")).toBe(true);
    expect(text).toContain("\n\n## Registro");
    // Words joined by a reference to a space: every heading holds the links' word, and the links go.
    expect(ms(() => (text = extractPage(html(200, "Registro&nbsp;".repeat(75000)), `${site}/p`).text))).toBeLessThan(2000);
    expect(text.startsWith("## RegistroRegistro")).toBe(true);
    // Words parted only by "&", "#" or ";", or one long word of letters (read shortened) or of character references.
    const spaced = (fill: string) => page(`${repeat(200, (i) => `<p><a href="#h${i}">Registro</a></p>`)}${repeat(200, (i) => `<h2 id="h${i}">Registro <span>`)}${fill.repeat(2 ** 20 / fill.length)}`);
    for (const fill of ["12;", "x&", "x#", "Σ#", "&#1234567890", "abcdefgh", "caff&egrave;"]) {
      expect(ms(() => (text = extractPage(spaced(fill), `${site}/p`).text))).toBeLessThan(2000);
      if (fill !== "caff&egrave;") expect(text.startsWith("## Registro")).toBe(true);
    }
  });

  it("reads links to a heading with headings that end inside a character reference", () => {
    // What each heading end reads of a reference is bounded.
    const links = repeat(3, () => `<p><a href="#h0">Registro</a></p>`);
    for (const [ref, fill] of [["&", "z"], ["&#", "0"]]) {
      let text = "";
      const body = `${links}<h2 id="h0">Registro <span>${"word ".repeat(1000)}${ref}${repeat(2500, () => `<h3>${fill!.repeat(400)}</h3>`)}</span></h2>`;
      expect(ms(() => (text = extractPage(page(body), `${site}/p`).text))).toBeLessThan(2000);
      expect(text).toContain("word word");
    }
  });

  it("reads links to a heading of one long run of letters, marks, punctuation or spaces", () => {
    const links = repeat(3, () => `<p><a href="#h0">Registro</a></p>`);
    const run = (char: string) => char.repeat(6_000_000);
    for (const inside of [`${run("中")}<h3>x</h3>`, `a${run("\u0301")}<h3>x</h3>`, run("。"), `${run("\u3000")}x`]) {
      let text = "";
      expect(ms(() => (text = extractPage(page(`${links}<h2 id="h0">Registro <span>${inside}</span></h2>`), `${site}/p`).text))).toBeLessThan(4000);
      expect(text).toContain("## Registro");
    }
  });

  it("reads an in-page index in time wherever its headings are", () => {
    const body = `<bR>${repeat(200, (i) => `<p><a href="#h${i}">Registro</a></p>`)}${repeat(200, (i) => `<h2 id="h${i}">Registro <span>`)}${"lorem ipsum ".repeat(87000)}`;
    expect(ms(() => extractPage(page(body), `${site}/p`))).toBeLessThan(2000);
  });

  it("reads a long run of spaces with no line end after it", () => {
    let text = "";
    expect(ms(() => (text = extractPage(page(`<pre>a${" \t".repeat(80000)}b</pre>`), `${site}/p`).text))).toBeLessThan(2000);
    expect(text).toBe("a b");
  });

  it("reads JSON-LD scripts left unclosed, and script tags without an end", () => {
    const tags = [
      page('<script type="application/ld+json">{}'.repeat(40000)),
      page("<script ".repeat(60000)),
      page(`${"<script ".repeat(300000)}>`),
      page(`${"<script>".repeat(200000)}type=application/ld+json`),
    ];
    for (const html of tags) {
      let published: string | null = "";
      expect(ms(() => ({ published } = extractPage(html, `${site}/p`)))).toBeLessThan(2000);
      expect(published).toBeNull();
    }
  });

  it("reads a malformed sitemap", () => {
    // Spaces with no </loc> after them; many <loc> never closed, as text or as CDATA.
    for (const xml of [`<urlset><loc>${" ".repeat(6000)}x</lo`, `<urlset>${"<loc>a".repeat(200000)}`, `<urlset>${"<loc><![CDATA[a]]".repeat(60000)}</loc></urlset>`]) {
      let urls: string[] = [];
      expect(ms(() => (urls = parseSitemap(xml).urls))).toBeLessThan(2000);
      expect(urls).toEqual([]);
    }
  });
});

describe("very large pages", () => {
  it("keeps the beginning of a page within the limits, ending before a tag", () => {
    const limits = { chars: 40, elements: 3, texts: 99 };
    expect(cutHtml("<p>a</p><p>b</p><p>c</p>", limits)).toEqual({ html: "<p>a</p><p>b</p><p>c</p>", cut: false });
    // The element past the limit goes, with all that follows; tags in capitals are elements too.
    expect(cutHtml("<p>a</p><p>b</p><p>c</p><p>d</p>", limits)).toEqual({ html: "<p>a</p><p>b</p><p>c</p>", cut: true });
    expect(cutHtml("<P>a<P>b<P>c<P>d", { chars: 99, elements: 3, texts: 99 })).toEqual({ html: "<P>a<P>b<P>c", cut: true });
    // Past the characters: before the tag the limit falls in, or within the text it falls in, never inside a character.
    expect(cutHtml(`<p>${"a".repeat(30)}</p><a href="/xxxxxxxx">x</a>`, limits)).toEqual({ html: `<p>${"a".repeat(30)}</p>`, cut: true });
    expect(cutHtml("<p>aaaa</p><b>x</b>", { chars: 13, elements: 9, texts: 99 })).toEqual({ html: "<p>aaaa</p>", cut: true });
    expect(cutHtml(`<p>${"a".repeat(60)}</p>`, limits)).toEqual({ html: `<p>${"a".repeat(37)}`, cut: true });
    expect(cutHtml(`<p>${"a".repeat(36)}\u{1F600}\u{1F600}</p>`, limits)).toEqual({ html: `<p>${"a".repeat(36)}`, cut: true });
    expect(cutHtml(`<p>${"a".repeat(37)}\uDC00b</p>`, limits)).toEqual({ html: `<p>${"a".repeat(37)}`, cut: true });
    // A page of exactly the limit is whole.
    expect(cutHtml(`<p>${"a".repeat(33)}</p>`, limits)).toEqual({ html: `<p>${"a".repeat(33)}</p>`, cut: false });
    // Nor inside a character reference.
    expect(cutHtml(`<p>${"a".repeat(30)} caff&egrave; e altro</p>`, limits)).toEqual({ html: `<p>${"a".repeat(30)} caff`, cut: true });
    // Each text between two tags or comments counts, as the parser makes one of each: end tags and comments split them.
    expect(cutHtml("x</b>".repeat(5), { chars: 99, elements: 9, texts: 3 })).toEqual({ html: "x</b>x</b>x</b>", cut: true });
    expect(cutHtml("x<!---->".repeat(5), { chars: 99, elements: 9, texts: 3 })).toEqual({ html: "x<!---->x<!---->x<!---->", cut: true });
    expect(cutHtml("<![CDATA[x]]>".repeat(5), { chars: 99, elements: 9, texts: 3 })).toEqual({ html: "<![CDATA[x]]>".repeat(3), cut: true });
    // "<!--->" is no comment to the parser: one text with what is around it.
    expect(cutHtml("x<!--->y", { chars: 99, elements: 9, texts: 1 })).toEqual({ html: "x<!--->y", cut: false });
  });

  it("counts neither scripts, styles nor comments, never cuts inside one, and counts what looks like one but is not", () => {
    const limits = { chars: 100, elements: 5, texts: 9 };
    // A script, style or comment of any length, and the tags in it, are no part of the page's text.
    const big = `<head><script>${"<p>x".repeat(100)}</script><style>${"x".repeat(500)}</style><!-- ${"<i>old</i>".repeat(50)} --><link rel="canonical" href="/a"></head><p>Testo</p>`;
    expect(cutHtml(big, limits)).toEqual({ html: big, cut: false });
    // Never inside a comment: the parser would read what an unclosed comment holds as the page.
    const kept = `<p>x</p>${"<i>x</i>".repeat(4)}<!-- <p>OLD commented</p> -->`;
    const commented = cutHtml(`${kept}<p>${"y".repeat(40)}</p>`, { chars: 45, elements: 9, texts: 9 });
    expect(commented).toEqual({ html: `${kept}<p>yy`, cut: true });
    expect(extractPage(commented.html, `${site}/p`).text).toBe("x\n\nxxxx\n\nyy");
    // A script ends at its end tag as written: "</script >" ends none, and an unclosed script holds the rest.
    expect(cutHtml(`<script>x</script ><p>a<p>b<p>c<p>d<p>e<p>f`, limits).cut).toBe(false);
    // Tags in a comment, in an attribute's value or in capitals are counted as the parser reads them.
    for (const page of [`<!-- <script> --><p>a<p>b<p>c<p>d<p>e<p>f`, `<a title="<script>">x</a><p>a<p>b<p>c<p>d<p>e`, `<SCRIPT>x</script><p>a<p>b<p>c<p>d<p>e<p>f`]) {
      expect(cutHtml(page, limits).cut).toBe(true);
    }
    expect(cutHtml(`<P>x<SCRIPT>${"<p>x".repeat(20)}</SCRIPT><p>a<p>b`, limits).cut).toBe(false);
    // Without capitals after "<" the end tag is the one written so; noscript holds no tags either.
    expect(cutHtml("<sCRIPT>x</sCRIPT><p>a<p>b<p>c<p>d", { chars: 999, elements: 3, texts: 99 })).toEqual({ html: "<sCRIPT>x</sCRIPT><p>a<p>b", cut: true });
    expect(cutHtml(`<noscript>${"<p>x".repeat(20)}</noscript><p>a`, limits).cut).toBe(false);
    // A beginning with no capital tags is read as written, where only "</script>" ends a script: it is measured so.
    const mixed = "<script>x</sCRIPT><style>y</script><p>1<p>2<p>3<p>4</style><p>5<B>";
    expect(cutHtml(mixed, { chars: 999, elements: 3, texts: 99 })).toEqual({ html: "<script>x</sCRIPT><style>y</script><p>1<p>2", cut: true });
    // With capital tags the parser lowercases A to Z only: "İ", longer lowercased, moves no end tag.
    expect(cutHtml("<P>İİİ<script>x</script><p>a<p>b<p>c<p>d<p>e", limits)).toEqual({ html: "<P>İİİ<script>x</script><p>a<p>b<p>c", cut: true });
    // The text of a <pre> is one text, its tags none.
    expect(cutHtml(`<pre>${"<b>x</b>".repeat(5)}</pre><p>a`, limits)).toEqual({ html: `<pre>${"<b>x</b>".repeat(5)}</pre><p>a`, cut: false });
    expect(cutHtml(`<pre>${"x".repeat(200)}</pre>`, limits)).toEqual({ html: `<pre>${"x".repeat(95)}`, cut: true });
    expect(cutHtml(`<PRE>${"x".repeat(200)}</PRE>`, limits)).toEqual({ html: `<PRE>${"x".repeat(95)}`, cut: true });
    // A <pre> of spaces alone makes no text, closed or not; any other is one.
    const three = { chars: 99, elements: 9, texts: 2 };
    expect(cutHtml("<pre> </pre>x</b>x</b>", three).cut).toBe(false);
    expect(cutHtml("x</b>x</b><pre>  ", three).cut).toBe(false);
    expect(cutHtml("x</b>x</b><pre>y</pre>", three)).toEqual({ html: "x</b>x</b><pre>", cut: true });
  });

  it("reads the beginning of a page with too many elements or characters, and says so", async () => {
    const read = (html: string) => extractDocument(Buffer.from(html), { contentType: "text/html", name: "albo.html", baseUrl: `${site}/albo` });
    const many = await read(`<html><body><main><h1>Albo</h1><p>Primo atto dell'albo.</p>${"<p>atto".repeat(HTML_LIMITS.elements)}<p>Ultimo atto</p></main></body></html>`);
    expect(many.truncated).toBe(true);
    expect(many.text).toContain("Primo atto dell'albo.");
    expect(many.text).not.toContain("Ultimo atto");
    const long = await read(`<html><body><main><h1>Albo</h1><p>Primo atto dell'albo.</p><p>${"parola ".repeat(HTML_LIMITS.chars / 7)}</p><p>Ultimo atto</p></main></body></html>`);
    expect(long.truncated).toBe(true);
    expect(long.text).toContain("Primo atto dell'albo.");
    expect(long.text).not.toContain("Ultimo atto");
    expect((await read(`<html><body><main><h1>Albo</h1><p>Un atto solo.</p></main></body></html>`)).truncated).toBeUndefined();
    // Texts too: each end tag ends one.
    const texts = await read(`<html><body><main><h1>Albo</h1><p>Primo atto dell'albo.</p>${"atto</b>".repeat(HTML_LIMITS.texts)}<p>Ultimo atto</p></main></body></html>`);
    expect(texts.truncated).toBe(true);
    expect(texts.text).not.toContain("Ultimo atto");
  });

  it("reads whole a page made large by its scripts and styles, with what comes after them", async () => {
    const head = `<script>${"var a = '<p>x';\n".repeat(HTML_LIMITS.chars / 15)}</script><style>${"p{color:red}".repeat(100_000)}</style>`;
    const html = `<html><head><title>Prezzi</title>${head}<link rel="canonical" href="${site}/prezzi"><meta name="robots" content="noindex"><script type="application/ld+json">{"@type":"WebPage","datePublished":"2026-03-01"}</script></head><body><main><h1>Prezzi</h1>${"<p>Prezzo di un servizio.".repeat(1000)}<p>Ultima riga</p></main></body></html>`;
    expect(html.length).toBeGreaterThan(HTML_LIMITS.chars);
    const doc = await extractDocument(Buffer.from(html), { contentType: "text/html", name: "prezzi.html", baseUrl: `${site}/p` });
    expect(doc.truncated).toBeUndefined();
    expect(doc).toMatchObject({ canonical: `${site}/prezzi`, noindex: true, published: "2026-03-01" });
    expect(doc.text).toContain("Ultima riga");
    // Comments never closed are text, measured in time.
    const t = performance.now();
    expect(cutHtml(`<p>x${"<!--x".repeat(400_000)}`).cut).toBe(false);
    expect(performance.now() - t).toBeLessThan(500);
  });

  it("reads in time end tags that close no open element, and comments or CDATA sections never closed", async () => {
    const read = (body: string) => extractDocument(Buffer.from(`<html><body><main><p>Inizio della pagina.</p>${body}</main></body></html>`), { contentType: "text/html", name: "p.html" });
    for (const body of [`${"<b>".repeat(50_000)}${"</x>".repeat(10_000)}`, `${"<b>".repeat(50_000)}${"</body>".repeat(20_000)}`, `<p>x${"<!--x".repeat(100_000)}`, `<p>x${"<![CDATA[x".repeat(100_000)}`]) {
      const t = performance.now();
      const doc = await read(body);
      expect(performance.now() - t).toBeLessThan(2000);
      expect(doc.text.startsWith("Inizio della pagina.")).toBe(true);
    }
  });

  it("reads a page of very many elements in time", async () => {
    const t = performance.now();
    const doc = await extractDocument(Buffer.from(`<html><body><main><p>Inizio della pagina.</p>${"<br>".repeat(1_000_000)}</main></body></html>`), { contentType: "text/html", name: "p.html" });
    expect(performance.now() - t).toBeLessThan(2000);
    expect(doc.text).toBe("Inizio della pagina.");
  });
});
