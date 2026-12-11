/**
 * One row per page under an answer: citations of the same document, or of the same page address, become one. The
 * page keeps the number it has first in the answer and that passage's row; the text names that number instead.
 */
import { describe, expect, it } from "vitest";
import type { SourcePassage } from "../src/models/types.js";
import { citedAnswer, extractCitations, pageAddress, toCitation, withoutCitationMarks } from "../src/runs/prompt.js";

const PAGE = "https://comune.example/servizi/carta-identita";
const TITLE = "Carta d'identità elettronica";
/** Two sections of one page, and two other pages. */
const card: SourcePassage[] = [
  { index: 1, documentId: "cie", title: TITLE, url: PAGE, heading: "Come si richiede", content: "Si richiede all'anagrafe su appuntamento." },
  { index: 2, documentId: "cie", title: TITLE, url: PAGE, heading: "Costi e tempi", content: "Costa 22,21 euro e arriva in sei giorni." },
  { index: 3, documentId: "spid", title: "SPID", url: "https://comune.example/servizi/spid", heading: null, content: "Si accede con SPID o CIE." },
  { index: 4, documentId: "tari", title: "TARI", url: "https://comune.example/servizi/tari", heading: null, content: "La TARI si paga in due rate." },
];
const indexes = (r: { citations: { index: number }[] }) => r.citations.map((c) => c.index);

describe("citations of one page", () => {
  it("gives two passages of one page one row: the number the answer gives it first, and that passage's excerpt", () => {
    const r = citedAnswer("Si richiede all'anagrafe [1]. Costa 22,21 euro [2]. Si accede con SPID [3].", card);
    expect(r.text).toBe("Si richiede all'anagrafe [1]. Costa 22,21 euro [1]. Si accede con SPID [3].");
    expect(indexes(r)).toEqual([1, 3]);
    expect(r.citations[0]).toEqual({ ...toCitation(card[0]!), title: TITLE });
    // Cited the other way round: the number that comes first, with its own excerpt.
    const back = citedAnswer("Costa 22,21 euro [2]. Si richiede all'anagrafe [1].", card);
    expect(back.text).toBe("Costa 22,21 euro [2]. Si richiede all'anagrafe [2].");
    expect(back.citations).toEqual([{ ...toCitation(card[1]!), title: TITLE }]);
    expect(back.citations[0]!.snippet).toBe("Costa 22,21 euro e arriva in sei giorni.");
    // Passages of one section keep the section in the row's title.
    const one = card.slice(0, 2).map((s) => ({ ...s, heading: "Come si richiede" }));
    expect(citedAnswer("A [1]. B [2].", one).citations).toEqual([toCitation(one[0]!)]);
  });

  it("gives one page reached through two sources one row", () => {
    const two: SourcePassage[] = [
      { index: 1, documentId: "api-cie", title: "CIE (servizio)", url: "https://Comune.Example/servizi/carta-identita/", heading: null, content: "Scheda del servizio." },
      { index: 2, documentId: "web-cie", title: TITLE, url: `${PAGE}#costi`, heading: "Costi e tempi", content: "Costa 22,21 euro." },
      card[3]!,
    ];
    const r = citedAnswer("Il servizio [1] costa 22,21 euro [2]; la TARI [4].", two);
    expect(r.text).toBe("Il servizio [1] costa 22,21 euro [1]; la TARI [4].");
    expect(r.citations).toEqual([{ ...toCitation(two[0]!), title: "CIE (servizio)" }, toCitation(card[3]!)]);
  });

  it("names a page once in a group of markers, and keeps the group's other markers and separators", () => {
    for (const [answer, text] of [
      ["Costa 22,21 euro [1][2].", "Costa 22,21 euro [1]."],
      ["Costa 22,21 euro [1] [2] [3].", "Costa 22,21 euro [1] [3]."],
      ["Costa 22,21 euro ([2], [1], [3]).", "Costa 22,21 euro ([2], [3])."],
      ["Costa 22,21 euro [1], [3], [2].", "Costa 22,21 euro [1], [3]."],
      ["Costa 22,21 euro [1]; [2].", "Costa 22,21 euro [1]."],
      ["费用为22.21欧元[1]、[2]。", "费用为22.21欧元[1]。"],
      // Written loosely, or twice by the model.
      ["Costa 22,21 euro [1, 2].", "Costa 22,21 euro [1]."],
      ["Si accede con SPID [3][3].", "Si accede con SPID [3]."],
      ["Si accede con SPID [3], [3], [4].", "Si accede con SPID [3], [4]."],
    ] as const) {
      expect(citedAnswer(answer, card).text, answer).toBe(text);
    }
  });

  it("keeps the first number of a page cited, then another page, then the first again", () => {
    const r = citedAnswer("Si richiede all'anagrafe [1]. Si accede con SPID [3]. Costa 22,21 euro [2]. La TARI [4].", card);
    expect(r.text).toBe("Si richiede all'anagrafe [1]. Si accede con SPID [3]. Costa 22,21 euro [1]. La TARI [4].");
    expect(indexes(r)).toEqual([1, 3, 4]);
    // The numbers stay those of the passages found: the widget shows them as 1, 2, 3.
    const later = citedAnswer("Costa 22,21 euro [2]. Si accede con SPID [3]. Si richiede all'anagrafe [1].", card);
    expect(later.text).toBe("Costa 22,21 euro [2]. Si accede con SPID [3]. Si richiede all'anagrafe [2].");
    expect(indexes(later)).toEqual([2, 3]);
  });

  it("takes addresses that differ only in a fragment, the case of the scheme or host, a slash at the end or a default port for one page", () => {
    for (const same of [
      "https://Comune.Example/servizi/carta-identita",
      "HTTPS://comune.example/servizi/carta-identita/",
      "https://comune.example/servizi/carta-identita#costi",
      "https://comune.example/servizi/carta-identita/#come-si-richiede",
      "https://comune.example:443/servizi/carta-identita",
      `  ${PAGE}  `,
    ]) {
      expect(pageAddress(same), same).toBe(PAGE);
      const r = citedAnswer("Si richiede [1]. Costa [2].", [card[0]!, { ...card[1]!, documentId: "other", url: same }]);
      expect(r.text, same).toBe("Si richiede [1]. Costa [1].");
    }
    expect(pageAddress("https://comune.example/")).toBe("https://comune.example/");
    expect(pageAddress("https://comune.example")).toBe("https://comune.example/");
    expect(pageAddress("https://comune.example/?id=4")).toBe("https://comune.example/?id=4");
  });

  it("keeps apart addresses that differ in the query, the path, the scheme, the host or a route", () => {
    for (const [a, b] of [
      [`${PAGE}?id=1`, `${PAGE}?id=2`],
      [PAGE, `${PAGE}?id=1`],
      [`${PAGE}?a=1&b=2`, `${PAGE}?b=2&a=1`],
      [PAGE, PAGE.replace("carta-identita", "Carta-Identita")],
      [PAGE, PAGE.replace("https:", "http:")],
      [PAGE, PAGE.replace("comune.example", "www.comune.example")],
      ["https://comune.example/#/servizi/1", "https://comune.example/#/servizi/2"],
      ["https://comune.example/#!servizi/1", "https://comune.example/#!servizi/2"],
      ["https://comune.example/servizi", "https://comune.example/servizi/index.html"],
      ["mailto:anagrafe@comune.example", "mailto:ANAGRAFE@comune.example"],
    ]) {
      expect(pageAddress(a!), `${a} ${b}`).not.toBe(pageAddress(b!));
      const r = citedAnswer("Si richiede [1]. Costa [2].", [{ ...card[0]!, url: a! }, { ...card[1]!, documentId: "other", url: b! }]);
      expect(r.text, `${a} ${b}`).toBe("Si richiede [1]. Costa [2].");
      expect(indexes(r), `${a} ${b}`).toEqual([1, 2]);
    }
    // Documents without a page address (an uploaded file, an article) are one page only when they are one document.
    const files: SourcePassage[] = [1, 2, 3].map((index) => ({ ...card[0]!, index, documentId: index < 3 ? "file" : "other-file", url: null, title: "Regolamento", heading: null }));
    const r = citedAnswer("Art. 1 [1], art. 2 [2], art. 3 [3].", files);
    expect(r.text).toBe("Art. 1 [1], art. 2 [1], art. 3 [3].");
    expect(indexes(r)).toEqual([1, 3]);
  });

  it("leaves a refusal and any answer that cites nothing as before", () => {
    const refusal = "Non posso aiutarti su questo [1][2]. Vedi ([1], [2]) e [3].";
    expect(citedAnswer(refusal, card, false)).toEqual({ text: "Non posso aiutarti su questo. Vedi e.", citations: [] });
    expect(citedAnswer("Non ho trovato nulla.", card)).toEqual({ text: "Non ho trovato nulla.", citations: [] });
  });

  it("still removes a list of the sources at the answer's end, also when it names a page under each of its numbers", () => {
    const body = "Si richiede all'anagrafe [1]. Costa 22,21 euro [2].";
    const merged = "Si richiede all'anagrafe [1]. Costa 22,21 euro [1].";
    for (const tail of [
      "[1][2]",
      "Fonti: [1], [2]",
      "Fonti:\n[1] Carta d'identità elettronica › Come si richiede\n[2] Carta d'identità elettronica › Costi e tempi",
      "[1] Come si richiede\n[2] Costi e tempi",
      "---\n**Fonti**\n- [2] Costi e tempi",
    ]) {
      const r = citedAnswer(`${body}\n\n${tail}`, card);
      expect(r.text, tail).toBe(merged);
      expect(indexes(r), tail).toEqual([1]);
    }
    // A list that names a source cited only there stays, as before.
    const only = `Si richiede all'anagrafe [1].\n\nFonti:\n[1] Come si richiede\n[3] SPID`;
    expect(citedAnswer(only, card).text).toBe(only);
  });

  it("never changes a number written as a link's text or a reference-style label: that passage keeps its row", () => {
    for (const answer of [
      "Si richiede [1]; il [modulo][2] costa 22,21 euro [2].\n\n[2]: https://comune.example/modulo",
      "Si richiede [1]; vedi [[2]](https://comune.example/servizi/carta-identita) e il costo [2].",
    ]) {
      const r = citedAnswer(answer, card);
      expect(r.text, answer).toBe(answer);
      expect(indexes(r), answer).toEqual([1, 2]);
    }
    // The page's other numbers still go to the first one.
    const r = citedAnswer("Il [modulo][1] serve [2].\n\n[1]: https://comune.example/modulo", card);
    expect(r.text).toBe("Il [modulo][1] serve [1].\n\n[1]: https://comune.example/modulo");
    expect(indexes(r)).toEqual([1]);
    // A page whose first number is only in a link's text or a label: that number leads, the others become it.
    const page = [1, 2, 4].map((index) => ({ ...card[0]!, index, heading: `Sezione ${index}`, content: `Testo ${index}.` }));
    const three = [...page, { ...card[2]!, index: 3 }];
    for (const [answer, text, rows] of [
      ["Vedi [[2]](https://comune.example/servizi/cie) e il costo [1]. Anche [4].", "Vedi [[2]](https://comune.example/servizi/cie) e il costo [2]. Anche [2].", [2]],
      ["Il [modulo][2] e il costo [1]; SPID [3]. Anche [4].", "Il [modulo][2] e il costo [2]; SPID [3]. Anche [2].", [2, 3]],
      ["Vedi [la scheda [2]](https://comune.example/servizi/cie) e il costo [1]. Anche [4].", "Vedi [la scheda [2]](https://comune.example/servizi/cie) e il costo [2]. Anche [2].", [2]],
      // Later in the answer: it keeps its own row, and the page's other numbers go to its first one.
      ["Il costo [1]. Vedi [[2]](https://comune.example/servizi/cie). Anche [4].", "Il costo [1]. Vedi [[2]](https://comune.example/servizi/cie). Anche [1].", [1, 2]],
    ] as const) {
      const r = citedAnswer(answer, three);
      expect(r.text, answer).toBe(text);
      expect(indexes(r), answer).toEqual(rows);
      expect(r.citations[0]!.snippet, answer).toBe(`Testo ${rows[0]}.`);
    }
  });

  it("never merges citations of different pages and keeps every character that is not a source number", () => {
    // 3,000 answers of words, code, links and groups of markers (some naming no source), over passages of pages that
    // share a document or an address written differently, or not.
    let seed = 29;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    /** Each document's address, and the page it is: the same letter for the same page. */
    const docs: [string, string | null, string][] = [
      ["d1", "https://comune.example/a", "A"],
      ["d2", "https://Comune.example/a/", "A"],
      ["d3", "https://comune.example/a#orari", "A"],
      ["d4", "https://comune.example/a?id=1", "B"],
      ["d5", "https://comune.example/b", "C"],
      ["d6", null, "D"],
      ["d7", null, "E"],
      ["d8", "https://comune.example/#/a", "F"],
      ["d9", "https://comune.example/#/b", "G"],
    ];
    const pageOf = new Map(docs.map(([id, , page]) => [id, page]));
    const words = ["Apre", "alle", "8:30", "lunedì,", "costa", "22,21", "euro.", "e", "con", "SPID", "`a[1]`", "[modulo](https://comune.example/m[2])", "https://comune.example/?p[3]=1", "(vedi"];
    const seps = ["", " ", ", ", "; ", "、"];
    for (let i = 0; i < 3000; i++) {
      const sources: SourcePassage[] = Array.from({ length: 1 + next(8) }, (_, k) => {
        const [documentId, url] = docs[next(docs.length)]!;
        return { index: k + 1, documentId, url, title: `Pagina ${documentId}`, heading: [null, "Orari", "Costi"][next(3)]!, content: `Testo del passaggio ${k + 1}.` };
      });
      const parts: string[] = [];
      for (let k = 0, n = 1 + next(12); k < n; k++) {
        if (next(3)) parts.push(words[next(words.length)]!);
        else {
          const marks = Array.from({ length: 1 + next(3) }, () => `[${1 + next(10)}]`);
          const group = marks.map((m, j) => (j ? seps[next(seps.length)] : "") + m).join("");
          parts.push(next(4) ? group : `(${group})`);
        }
      }
      const answer = parts.join(" ");
      const r = citedAnswer(answer, sources);
      // Every character but the source numbers.
      expect(withoutCitationMarks(r.text), answer).toBe(withoutCitationMarks(answer));
      // The text names exactly the citations, and a group of markers names a page once.
      expect(extractCitations(r.text, sources).map((c) => c.index), answer).toEqual(indexes(r));
      for (const run of r.text.matchAll(/(?:\[\d{1,2}\](?!\()[ \t]*(?:[,;、][ \t]*)?)+/gu)) {
        const numbers = [...run[0].matchAll(/\[(\d{1,2})\]/gu)].map((m) => m[1]);
        expect(new Set(numbers).size, `${answer}\n${r.text}`).toBe(numbers.length);
      }
      // One citation per page cited, none lost: its first number in the answer, with that passage's excerpt.
      const before = extractCitations(answer, sources);
      const pages = r.citations.map((c) => pageOf.get(c.documentId));
      expect(new Set(pages).size, answer).toBe(pages.length);
      expect(new Set(pages), answer).toEqual(new Set(before.map((c) => pageOf.get(c.documentId))));
      const order = [...answer.replace(/`[^`]*`|\]\([^)]*\)|https?:\/\/\S+/gu, " ").matchAll(/\[(\d{1,2})\]/gu)].map((m) => Number(m[1]));
      for (const c of r.citations) {
        const first = order.find((n) => before.some((b) => b.index === n && pageOf.get(b.documentId) === pageOf.get(c.documentId)));
        expect(c.index, answer).toBe(first);
        expect(c.snippet, answer).toBe(toCitation(sources[c.index - 1]!).snippet);
      }
    }
  });
});
