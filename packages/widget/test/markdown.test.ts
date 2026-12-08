// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { citationNumbers, plainText, renderMarkdown, safeUrl } from "../src/markdown.js";

const html = (md: string, citation?: (n: number) => Node | null) => {
  const div = document.createElement("div");
  div.appendChild(renderMarkdown(md, { citation }));
  return div;
};

const sup = (n: number) => Object.assign(document.createElement("sup"), { textContent: String(n) });
/** The text of each group kept on one line (a citation marker with what goes with it). */
const groups = (md: string) => [...html(md, sup).querySelectorAll("span")].filter((s) => s.style.whiteSpace === "nowrap").map((s) => s.textContent);

describe("renderMarkdown", () => {
  it("never interprets HTML", () => {
    const d = html('<img src=x onerror="alert(1)"> <script>alert(2)</script> **bold**');
    expect(d.querySelector("img")).toBeNull();
    expect(d.querySelector("script")).toBeNull();
    expect(d.textContent).toContain("<img src=x");
    expect(d.querySelector("strong")?.textContent).toBe("bold");
  });

  it("only links safe protocols", () => {
    const d = html("[a](javascript:alert(1)) [b](https://example.com/x) [c](data:text/html,hi) see https://example.org/page.");
    const links = [...d.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toEqual(["https://example.com/x", "https://example.org/page"]);
    expect(d.querySelector("a")?.getAttribute("rel")).toContain("noopener");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("/relative")).toBeNull();
  });

  it("renders blocks", () => {
    const d = html("# Title\n\nPara one\nline two\n\n- a\n- b `code`\n\n1. first\n2. second\n\n```js\nconst x = 1 < 2;\n```\n\n> quote");
    expect(d.querySelector("h3")?.textContent).toBe("Title");
    expect(d.querySelector("p")?.innerHTML).toContain("<br>");
    expect(d.querySelectorAll("ul li")).toHaveLength(2);
    expect(d.querySelectorAll("ol li")).toHaveLength(2);
    expect(d.querySelector("pre code")?.textContent).toBe("const x = 1 < 2;");
    expect(d.querySelector("blockquote")?.textContent).toContain("quote");
  });

  it("renders tables", () => {
    const d = html("| Plan | Price |\n|---|---:|\n| Free | 0 |\n| Pro | 10 |");
    expect(d.querySelectorAll("th")).toHaveLength(2);
    expect(d.querySelectorAll("tbody tr")).toHaveLength(2);
  });

  it("tolerates an unterminated code fence while streaming", () => {
    const d = html("Try:\n\n```bash\nnpm i");
    expect(d.querySelector("pre code")?.textContent).toBe("npm i");
  });

  it("turns [n] into citation nodes but keeps [text](url) links", () => {
    const seen: number[] = [];
    const d = html("Do this [1][2]. See [docs](https://e.com).", (n) => {
      seen.push(n);
      const s = document.createElement("sup");
      s.textContent = String(n);
      return s;
    });
    expect(seen).toEqual([1, 2]);
    expect(d.querySelectorAll("sup")).toHaveLength(2);
    expect(d.querySelector("a")?.textContent).toBe("docs");
  });

  it("keeps the word before a citation marker and the punctuation after it on the marker's line", () => {
    const d = html("Open until 17 [1]. Also [2]), and [3] here.", sup);
    const [one, two, three] = [...d.querySelectorAll("sup")];
    expect(one!.parentElement!.style.whiteSpace).toBe("nowrap");
    expect(one!.parentElement!.textContent).toBe("17 1.");
    expect(two!.parentElement!.textContent).toBe("Also 2),");
    expect(three!.parentElement!.textContent).toBe("and 3");
    expect(d.textContent).toBe("Open until 17 1. Also 2), and 3 here.");
  });

  it("a number never starts a line: the word, every marker after it and the punctuation in one group", () => {
    expect(groups("Aperto dal lunedì al venerdì [1][2].")).toEqual(["venerdì 12."]);
    expect(groups("Vedi gli orari [1] [2], poi (anagrafe[3]).")).toEqual(["orari 1 2,", "(anagrafe3)."]);
    expect(groups("Si paga con PagoPA [2], [3]; o allo sportello [1].")).toEqual(["PagoPA 2, 3;", "sportello 1."]);
    expect(groups("Aperto [1], e chiuso [2].")).toEqual(["Aperto 1,", "chiuso 2."]);
    // Chinese, Japanese and Korean break between any two characters: the last two, and full-width punctuation.
    expect(groups("办理时间为周一至周五[1]。")).toEqual(["周五1。"]);
    expect(groups("窓口は平日に開いています[2]、ご確認ください")).toEqual(["ます2、"]);
    expect(groups("민원실은 평일에 엽니다[3].")).toEqual(["니다3."]);
    // Inside emphasis, the word in the same element.
    expect(groups("**Orari [1]**")).toEqual(["Orari 1"]);
    expect(html("**Orari [1]**", sup).querySelector("strong > span > sup")).not.toBeNull();
    // A marker that is a link's text is not a citation.
    expect(groups("Vedi [1][2](https://e.it/x).")).toEqual(["Vedi 1"]);
  });

  it("keeps four markers together at most: the next ones start a group of their own", () => {
    expect(groups("Vedi [1][2][3][4][5][6].")).toEqual(["Vedi 1234", "56."]);
    expect(groups("Vedi [1], [2], [3], [4], [5].")).toEqual(["Vedi 1, 2, 3, 4,", "5."]);
  });

  it("leaves the marker alone after code, a link or emphasis (not plain text), as before", () => {
    expect(groups("Il codice `URP-12` [1].")).toEqual(["1."]);
    expect(groups("Vedi [la pagina](https://e.it/x) [1].")).toEqual(["1."]);
    expect(groups("Vedi [la pagina](https://e.it/x)[1].")).toEqual(["1."]);
    expect(groups("Gli **orari** [1].")).toEqual(["1."]);
    expect(groups("[1] all'inizio")).toEqual(["1"]);
  });

  it("keeps only the end of a long word made of letters, never between a letter and its accent or inside an emoji", () => {
    expect(groups(`${"x".repeat(40)} [1].`)).toEqual([`${"x".repeat(12)} 1.`]);
    const accent = `aaaaa${"é"}${"b".repeat(11)} [1]`; // the 12th character back is the accent
    expect(groups(accent)).toEqual([`${"b".repeat(11)} 1`]);
    const emoji = `${"😀".repeat(8)}a [1]`;
    expect(groups(emoji)).toEqual(["a 1"]);
    expect(html(emoji, sup).textContent).toBe(`${"😀".repeat(8)}a 1`);
    // Nothing joined after an emoji or a symbol: a flag, a skin tone, a sign stay whole.
    expect(groups("ab🇮🇹👍👍👍👍👍[1]")).toEqual(["1"]);
    expect(groups("Grazie 👍🏽[1]")).toEqual(["1"]);
    expect(groups("Costa 20 €[1].")).toEqual(["1."]);
    expect(groups("ok❤️[1]")).toEqual(["1"]);
  });

  it("cuts a word only where a character ends, as Intl.Segmenter finds it, in any script", () => {
    // Accents, emoji with modifiers and joiners, flags, keycaps, Indic conjuncts, Thai, Hangul jamo, Arabic number signs.
    const parts = ["a", "é", "e\u0301", "7", "(", ".", "€", "👍", "👍🏽", "🇮🇹", "\u2764\ufe0f", "#\ufe0f\u20e3", "👨\u200d👩", "\u0915\u094d\u0937", "\u0915\u094d\u200d\u0937", "\u0e01\u0e33", "\u0e33", "\u1100\u1161\u11a8", "\u1161", "\u1100", "\u0600\u0661\u0662", "\uff76\uff9e", "\uff9e", "中", "\u200c"];
    const seg = new Intl.Segmenter();
    let seed = 7;
    const pick = () => parts[(seed = (seed * 48271) % 2147483647) % parts.length]!;
    for (let k = 0; k < 2000; k++) {
      let text = "Vedi ";
      for (let n = 1 + (k % 9); n--; ) text += pick();
      const p = html(`${text}[1]`, sup).querySelector("p")!;
      const g = [...p.querySelectorAll("span")].find((s) => s.style.whiteSpace === "nowrap")!;
      const cut = p.textContent!.length - g.textContent!.length;
      const ends = new Set([...seg.segment(text)].map((x) => x.index)).add(text.length);
      if (!ends.has(cut)) expect.fail(`cut at ${cut} in ${JSON.stringify(text)}`);
    }
  });

  it("while streaming, a marker not yet closed stays text until it is", () => {
    expect(groups("Aperto il venerdì [1")).toEqual([]);
    expect(html("Aperto il venerdì [1", sup).textContent).toBe("Aperto il venerdì [1");
    expect(groups("Aperto il venerdì [1]")).toEqual(["venerdì 1"]);
  });

  it("renders many citations and long words in linear time", () => {
    const inputs: Record<string, (n: number) => string> = {
      "many markers": (n) => "parola [1]. ".repeat(n / 12),
      "markers in a row": (n) => `x ${"[1]".repeat(n / 3)}.`,
      "long words": (n) => `${"x".repeat(n / 2)} ${"y".repeat(n / 2)} [1]`,
      "a long word, then a short one": (n) => `${"x".repeat(n)} y [1]`,
      "long spaces": (n) => `a${" ".repeat(n)}[1]${" ".repeat(n)}[2]`,
    };
    const time = (src: string) => {
      const t0 = performance.now();
      html(src, sup);
      return performance.now() - t0;
    };
    for (const [name, make] of Object.entries(inputs)) {
      const full = time(make(48_000));
      // A slow machine may take longer: only time that grows faster than the text fails.
      if (full < 400) continue;
      const quarter = time(make(12_000));
      expect(full, `${name}: ${Math.round(full)} ms, ${Math.round(quarter)} ms for a quarter`).toBeLessThan(8 * quarter + 200);
    }
  }, 60_000);

  it("a marker with nothing to show stays text, its punctuation too", () => {
    expect(html("Unknown [9]. Next", () => null).textContent).toBe("Unknown [9]. Next");
    expect(html("No sources [1], here.").textContent).toBe("No sources [1], here.");
  });

  it("strips citation markers for copy", () => {
    expect(plainText("Hello [1] world [2][3].")).toBe("Hello world.");
  });

  it("plain text for screen readers has no Markdown", () => {
    const md = "### Orari\n\nVedi la [pagina dei servizi](https://e.it/servizi) [1], il codice `URP-12` e **gli orari** di *oggi*.\n\n| A | B |\n|---|---|\n| 1 | 2 |";
    const text = plainText(md);
    expect(text).toBe("Orari\n\nVedi la pagina dei servizi, il codice URP-12 e gli orari di oggi.\n\n| A | B |\n\n| 1 | 2 |");
    expect(plainText("[sito](https://e.it/x)", { urls: true })).toBe("sito (https://e.it/x)");
    expect(plainText("snake_case_name e 2 * 3 * 4")).toBe("snake_case_name e 2 * 3 * 4");
  });
});

describe("links", () => {
  it("lets the caller decide how links open", () => {
    const d = document.createElement("div");
    d.appendChild(renderMarkdown("[a](https://e.com/x) e https://e.org/y", { link: (a) => a.setAttribute("data-done", "1") }));
    const links = [...d.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("data-done"))).toEqual(["1", "1"]);
    expect(links[0]!.hasAttribute("target")).toBe(false);
  });

  it("shows the real address when the text names another one", () => {
    const d = html(
      "[https://www.example.org/pagamenti](https://evil.example/x) [www.example.org](https://example.org/a) [example.org](https://servizi.example.org/b) [info@example.org](mailto:x@evil.example) [modulo.pdf](https://example.org/m.pdf) [Pagamenti](https://evil.example/y)",
    );
    const a = [...d.querySelectorAll("a")];
    expect(a.map((x) => x.textContent)).toEqual(["evil.example/x", "www.example.org", "example.org", "x@evil.example", "modulo.pdf", "Pagamenti"]);
    expect(a[0]!.getAttribute("href")).toBe("https://evil.example/x");
  });

  it("shows a bare address without scheme, www, parameters or a long path, and links the whole address", () => {
    const d = html(
      `Prenota: https://www.portal.example.com/prenotazione-appuntamento?id_office=41&service=1091. Scheda: https://example.org/servizi/salute-benessere-e-assistenza/richiesta-servizio-assistenza-domiciliare-sad e https://example.org/ o https://e.it/${"x".repeat(60)}`,
    );
    const a = [...d.querySelectorAll("a")];
    expect(a.map((x) => x.textContent)).toEqual([
      "portal.example.com/prenotazione-appuntamento",
      "example.org/…/richiesta-servizio-assistenza-domiciliare-sad",
      "example.org",
      `e.it/…/${"x".repeat(47)}…`,
    ]);
    expect(a[0]!.getAttribute("href")).toBe("https://www.portal.example.com/prenotazione-appuntamento?id_office=41&service=1091");
  });

  it("shows a link alone in its paragraph as a button, not one in a sentence, a list or a bare address", () => {
    const cite = (n: number) => Object.assign(document.createElement("a"), { textContent: String(n) });
    const d = html(
      [
        "Per il SAD:",
        "[Prenota l'appuntamento](https://e.it/p?id=1) [1]",
        "**[Paga online](https://e.it/pay)**",
        "Oppure [scrivi all'ufficio](mailto:u@e.it).",
        "- [Modulo](https://e.it/m)",
        "https://e.it/x",
        "[a](javascript:x) [2]",
        "[Uno](https://e.it/1)\n[Due](https://e.it/2)",
      ].join("\n\n"),
      cite,
    );
    expect([...d.querySelectorAll("a.ea-link-action")].map((a) => a.textContent)).toEqual(["Prenota l'appuntamento", "Paga online"]);
  });

  /** Each paragraph as [its text, the text of its button or null]. */
  const paras = (md: string) => [...html(md, sup).querySelectorAll("p")].map((p) => [p.textContent, p.querySelector("a.ea-link-action")?.textContent ?? null]);

  it("shows one link after a closing colon as a button on its own line, with its source numbers", () => {
    const sad = "https://www.portal.example.com/prenotazione-appuntamento?id_office=41&service=1091";
    const d = html(
      `Puoi prenotare un appuntamento con l'ufficio responsabile del servizio SAD (Segreteria) tramite questo link: [Prenota un appuntamento per il SAD](${sad}) [1]\n\n` +
        "Per informazioni sul servizio puoi consultare la pagina [Richiesta Servizio Assistenza Domiciliare (SAD)](https://www.portal.example.com/servizi/sad) [1]",
      sup,
    );
    const p = [...d.querySelectorAll("p")];
    expect(p.map((x) => x.textContent)).toEqual([
      "Puoi prenotare un appuntamento con l'ufficio responsabile del servizio SAD (Segreteria) tramite questo link:",
      "Prenota un appuntamento per il SAD 1",
      "Per informazioni sul servizio puoi consultare la pagina Richiesta Servizio Assistenza Domiciliare (SAD) 1",
    ]);
    const button = p[1]!.querySelector("a.ea-link-action");
    expect(button?.getAttribute("href")).toBe(sad);
    expect(p[1]!.querySelector("sup")?.textContent).toBe("1");
    // The paragraph of the button keeps its numbers beside it (styles: p.ea-action).
    expect(p.map((x) => x.className)).toEqual(["", "ea-action", ""]);
    // No colon before it: an ordinary link in the sentence.
    expect(p[2]!.querySelector("a")?.className).toBe("");
  });

  it("finds the closing colon also full-width, bold, before a line break or with a period after the link", () => {
    expect(paras("Per il SAD: **[Prenota](https://e.it/p)** [1]")).toEqual([
      ["Per il SAD:", null],
      ["Prenota 1", "Prenota"],
    ]);
    expect(paras("**Prenota online:** [Prenota](https://e.it/p)")).toEqual([
      ["Prenota online:", null],
      ["Prenota", "Prenota"],
    ]);
    expect(paras("预约服务：[预约](https://e.it/p)")).toEqual([
      ["预约服务：", null],
      ["预约", "预约"],
    ]);
    expect(paras("Riga uno\nPuoi prenotare qui:\n[Prenota](https://e.it/p) [1]")).toEqual([
      ["Riga unoPuoi prenotare qui:", null],
      ["Prenota 1", "Prenota"],
    ]);
    expect(paras("Puoi prenotare qui: [Prenota](https://e.it/p) [1][2].")).toEqual([
      ["Puoi prenotare qui:", null],
      ["Prenota 12.", "Prenota"],
    ]);
    expect(groups("Puoi prenotare qui: [Prenota](https://e.it/p) [1][2].")).toEqual(["12."]);
  });

  it("keeps a link after a colon in the text when it is not the paragraph's only link, ends no sentence, or is in a list or table", () => {
    const md = [
      "Vedi [la pagina](https://e.it/a) oppure prenota qui: [Prenota](https://e.it/p)",
      "Vai su https://e.it o prenota qui: [Prenota](https://e.it/p)",
      "Due link: [Uno](https://e.it/1) [Due](https://e.it/2)",
      "Prenota qui: [Prenota](https://e.it/p) entro venerdì.",
      "Prenota qui:\n[Prenota](https://e.it/p)\n[Altro](https://e.it/x)",
      "Senza due punti\n[Prenota](https://e.it/p)",
      "Prenota qui: [Prenota](https://e.it/p)\n[1]",
      "[Prenota](https://e.it/p)\n[1]",
      "- Prenota qui: [Prenota](https://e.it/p) [1]",
      "- Prenota qui: [Prenota](https://e.it/p)\n  - dettaglio",
      "- [Modulo](https://e.it/m)\n  - dettaglio",
      "| Servizio | Link |\n|---|---|\n| SAD | Prenota: [Prenota](https://e.it/p) |",
    ].join("\n\n");
    const d = html(md, sup);
    expect(d.querySelector("a.ea-link-action")).toBeNull();
    expect(d.querySelectorAll("a")).toHaveLength(16);
    // Nothing split off: one paragraph each (the two list items with a nested list hold one too).
    expect(d.querySelectorAll("p")).toHaveLength(10);
  });

  it("reads a bare address without its parameters, and copies it whole", () => {
    const md = "Prenota qui: https://www.e.it/prenota?id=4&s=9 [1].";
    expect(plainText(md)).toBe("Prenota qui: e.it/prenota.");
    expect(plainText(md, { urls: true })).toBe("Prenota qui: https://www.e.it/prenota?id=4&s=9.");
  });

  it("renders a link with a malformed percent escape instead of throwing", () => {
    const d = html("Scrivi a [support%ops@example.com](mailto:support%ops@example.com) oppure [x%zz.it](https://x.it/%zz).");
    const a = [...d.querySelectorAll("a")];
    expect(a.map((x) => x.textContent)).toEqual(["support%ops@example.com", "x%zz.it"]);
    expect(a[0]!.getAttribute("href")).toBe("mailto:support%ops@example.com");
    expect(d.textContent).toContain("Scrivi a");
  });

  it("renders a long run of backticks quickly", () => {
    // Took 6.6 s with a regex for code spans (cubic time).
    const run = `x ${"`".repeat(4000)}`;
    for (const src of [run, "a`".repeat(3000), "``x".repeat(2000) + "`", `${"*a ".repeat(1500)}`, ":[".repeat(3000)]) {
      const start = performance.now();
      html(src);
      expect(performance.now() - start).toBeLessThan(250);
    }
    expect(html(run).textContent).toBe(run);
  });

  it("keeps code spans whole, also inside emphasis and with backticks inside", () => {
    const d = html("**see `a*b` here** and ``x ` y`` end `open");
    expect(d.querySelector("strong code")?.textContent).toBe("a*b");
    expect([...d.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["a*b", "x ` y"]);
    expect(d.textContent).toContain("end `open");
  });
});

describe("headings", () => {
  it("start at the given level and never skip one", () => {
    const d = html("### Orari\n\ntesto\n\n#### Sabato\n\n### Tariffe");
    expect([...d.querySelectorAll("h3,h4,h5,h6")].map((h) => `${h.tagName}:${h.textContent}`)).toEqual(["H3:Orari", "H4:Sabato", "H3:Tariffe"]);
    const e = document.createElement("div");
    e.appendChild(renderMarkdown("# A\n\n## B\n\n```\n# not a heading\n```", { headingLevel: 2 }));
    expect([...e.querySelectorAll("h2,h3,h4")].map((h) => h.tagName)).toEqual(["H2", "H3"]);
  });
});

describe("tables and code", () => {
  it("are named, focusable regions that can scroll", () => {
    const d = document.createElement("div");
    d.appendChild(renderMarkdown("| Giorni | Orario |\n|---|---|\n| lun–ven | 9–12 |\n\n```\ncode\n```", { labels: { table: "Tabella", code: "Codice" } }));
    const wrap = d.querySelector(".ea-table")!;
    expect(wrap.getAttribute("role")).toBe("region");
    expect(wrap.getAttribute("tabindex")).toBe("0");
    expect(wrap.getAttribute("aria-label")).toBe("Tabella");
    expect(wrap.querySelector("th")?.getAttribute("scope")).toBe("col");
    const pre = d.querySelector("pre")!;
    expect([pre.getAttribute("role"), pre.getAttribute("tabindex"), pre.getAttribute("aria-label")]).toEqual(["region", "0", "Codice"]);
  });
});

describe("citationNumbers", () => {
  it("numbers cited passages in order of first appearance", () => {
    expect([...citationNumbers("Closed [6]. Buses [6][4]. Link [x](/a) and [9].", new Set([4, 6]))]).toEqual([[6, 1], [4, 2]]);
    expect([...citationNumbers("A [3] b [3] c [1]")]).toEqual([[3, 1], [1, 2]]);
  });
});

describe("images and addresses with parentheses", () => {
  it("an image is never loaded: a link named by its text, or only its text when the address is not allowed", () => {
    const d = html("![Map of the office](https://example.org/map.png) ![](https://example.org/x.png) ![tracker](data:image/png;base64,AAAA) ![js](javascript:alert(1))");
    expect(d.querySelector("img")).toBeNull();
    expect([...d.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Map of the office", "https://example.org/map.png"],
      ["example.org/x.png", "https://example.org/x.png"],
    ]);
    expect(d.textContent).toContain("tracker");
    expect(d.textContent).not.toContain("data:");
    expect(d.textContent).not.toContain("alert");
  });

  it("an image whose text names another site shows the real address", () => {
    const a = html("![www.bank.example](https://evil.example/x.png)").querySelector("a")!;
    expect(a.textContent).toBe("evil.example/x.png");
  });

  it("addresses with parentheses stay whole, and nothing is left over", () => {
    const d = html("See [Rome](https://en.wikipedia.org/wiki/Rome_(city)) and [file](data:text/plain;charset=utf-8,(hello)).");
    expect(d.querySelector("a")!.getAttribute("href")).toBe("https://en.wikipedia.org/wiki/Rome_(city)");
    expect(d.querySelectorAll("a")).toHaveLength(1);
    expect(d.textContent).toBe("See Rome and file.");
  });

  it("plain text: images and links become their text", () => {
    expect(plainText("![Map](https://e.it/m.png) and [x](data:text/html,(a))")).toBe("Map and x");
    expect(plainText("![Map](https://e.it/m.png)", { urls: true })).toBe("Map (https://e.it/m.png)");
    expect(plainText("[x](data:text/html,(a))", { urls: true })).toBe("x");
  });
});
