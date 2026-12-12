/**
 * One row per page under an answer: citations of the same document, or of the same page address, become one. The
 * page keeps the number it has first in the answer and that passage's row; the text names that number instead.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deterministicChecks, type CaseRow } from "../src/evals/evals.js";
import { chunkText, pdfPageHeading, pdfPageOf } from "../src/knowledge/chunk.js";
import { extractDocument } from "../src/knowledge/extract.js";
import type { SourcePassage } from "../src/models/types.js";
import { citedAnswer, citedPassages, extractCitations, markedAnswer, normalizeCitationMarks, pageAddress, streamedMarks, toCitation, withoutCitationMarks } from "../src/runs/prompt.js";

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

  it("takes addresses that differ only in a fragment, the case of the scheme or host, a slash at the end, a default port, user info or percent-encoding for one page", () => {
    for (const same of [
      "https://Comune.Example/servizi/carta-identita",
      "HTTPS://comune.example/servizi/carta-identita/",
      "https://comune.example/servizi/carta-identita#costi",
      "https://comune.example/servizi/carta-identita/#come-si-richiede",
      "https://comune.example:443/servizi/carta-identita",
      `  ${PAGE}  `,
      // User info is not part of the page.
      "https://utente@comune.example/servizi/carta-identita",
      // Percent-encoding as RFC 3986 compares it: an unreserved character encoded ("%2D" is "-", "%63" is "c").
      "https://comune.example/servizi/carta%2Didentita",
      "https://comune.example/servizi/%63arta%2didentita/",
    ]) {
      expect(pageAddress(same), same).toBe(PAGE);
      const r = citedAnswer("Si richiede [1]. Costa [2].", [card[0]!, { ...card[1]!, documentId: "other", url: same }]);
      expect(r.text, same).toBe("Si richiede [1]. Costa [1].");
    }
    expect(pageAddress("https://comune.example/")).toBe("https://comune.example/");
    expect(pageAddress("https://comune.example")).toBe("https://comune.example/");
    expect(pageAddress("https://comune.example/?id=4")).toBe("https://comune.example/?id=4");
    // Hex digits in any case, and an encoded unreserved character as itself, in the path and the query.
    for (const same of [
      ["https://comune.example/caf%c3%a9", "https://comune.example/caf%C3%A9", "https://comune.example/café"],
      ["https://comune.example/%7Euser", "https://comune.example/%7euser", "https://comune.example/~user"],
      ["https://comune.example/x?q=%7e&a=%c3%a9", "https://comune.example/x?q=~&a=%C3%A9", "https://comune.example/x/?q=~&a=é"],
    ]) {
      expect(new Set(same.map(pageAddress)), same[0]).toEqual(new Set([pageAddress(same[2]!)]));
    }
    expect(pageAddress("https://comune.example/%7Euser")).toBe("https://comune.example/~user");
    expect(pageAddress("https://comune.example/caf%c3%a9?q=%e2%82%ac")).toBe("https://comune.example/caf%C3%A9?q=%E2%82%AC");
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
      // A reserved character encoded is not that character ("%2F" in a name is not a "/" between names).
      ["https://comune.example/servizi/a/b", "https://comune.example/servizi/a%2Fb"],
      [`${PAGE}?q=a/b`, `${PAGE}?q=a%2Fb`],
      // A route as written.
      ["https://comune.example/#/servizi/%7Ecie", "https://comune.example/#/servizi/~cie"],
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

  it("rewrites a number in a link's text, and in a label no definition gives an address, as a marker; a defined label keeps its number and its row", () => {
    // A reference-style link whose definition gives its address: its number is the definition's, never changed.
    const defined = "Si richiede [1]; il [modulo][2] costa 22,21 euro [2].\n\n[2]: https://comune.example/modulo";
    expect(citedAnswer(defined, card).text).toBe(defined);
    expect(indexes(citedAnswer(defined, card))).toEqual([1, 2]);
    // A link whose text is a number, and a label without a definition: what the visitor sees is a marker; the address stays.
    for (const [answer, text] of [
      ["Si richiede [1]; vedi [[2]](https://comune.example/servizi/carta-identita?a[2]=1) e il costo [2].", "Si richiede [1]; vedi [[1]](https://comune.example/servizi/carta-identita?a[2]=1) e il costo [1]."],
      ["Si richiede [1]; il [modulo][2] costa 22,21 euro.", "Si richiede [1]; il [modulo][1] costa 22,21 euro."],
      ["Si richiede [1]; il [modulo][2] costa.\n\n[3]: https://comune.example/modulo", "Si richiede [1]; il [modulo][1] costa.\n\n[3]: https://comune.example/modulo"],
    ] as const) {
      const r = citedAnswer(answer, card);
      expect(r.text, answer).toBe(text);
      expect(indexes(r), answer).toEqual([1]);
    }
    // The page's other numbers still go to the first one.
    const r = citedAnswer("Il [modulo][1] serve [2].\n\n[1]: https://comune.example/modulo", card);
    expect(r.text).toBe("Il [modulo][1] serve [1].\n\n[1]: https://comune.example/modulo");
    expect(indexes(r)).toEqual([1]);
    // A page whose first number is in a link's text or a label: that number leads, the others become it.
    const page = [1, 2, 4].map((index) => ({ ...card[0]!, index, heading: `Sezione ${index}`, content: `Testo ${index}.` }));
    const three = [...page, { ...card[2]!, index: 3 }];
    for (const [answer, text, rows] of [
      ["Vedi [[2]](https://comune.example/servizi/cie) e il costo [1]. Anche [4].", "Vedi [[2]](https://comune.example/servizi/cie) e il costo [2]. Anche [2].", [2]],
      ["Il [modulo][2] e il costo [1]; SPID [3]. Anche [4].", "Il [modulo][2] e il costo [2]; SPID [3]. Anche [2].", [2, 3]],
      ["Vedi [la scheda [2]](https://comune.example/servizi/cie) e il costo [1]. Anche [4].", "Vedi [la scheda [2]](https://comune.example/servizi/cie) e il costo [2]. Anche [2].", [2]],
      // Later in the answer: the page's number, as a marker would have.
      ["Il costo [1]. Vedi [[2]](https://comune.example/servizi/cie). Anche [4].", "Il costo [1]. Vedi [[1]](https://comune.example/servizi/cie). Anche [1].", [1]],
      ["Il costo [1]. Il [modulo][2] serve. Anche [4].", "Il costo [1]. Il [modulo][1] serve. Anche [1].", [1]],
      // A defined label later in the answer keeps its own number and row; the page's other numbers go to its first one.
      ["Il costo [1]. Il [modulo][2] serve. Anche [4].\n\n[2]: https://comune.example/m", "Il costo [1]. Il [modulo][2] serve. Anche [1].\n\n[2]: https://comune.example/m", [1, 2]],
    ] as const) {
      const r = citedAnswer(answer, three);
      expect(r.text, answer).toBe(text);
      expect(indexes(r), answer).toEqual(rows);
      expect(r.citations[0]!.snippet, answer).toBe(`Testo ${rows[0]}.`);
    }
  });

  it("reads a marker once as written: one that goes never joins the text around it into an address, a label or a definition", () => {
    for (const [answer, text] of [
      // A group that goes keeps apart nothing: the groups it stood between are one.
      ["Prima [1] ([9]) [2] fine.", "Prima [1] fine."],
      ["Prima [1] [9] [3] ([8]) [2] fine.", "Prima [1] [3] fine."],
      // What follows a group that goes stays what it was.
      ["Vedi https://comune.example/x [9][[2]] e [2].", "Vedi https://comune.example/x[[2]] e [2]."],
      ["[9] [2]: vale [1].", "[2]: vale [2]."],
      // A label that loose numbers make ("[x][2-4]" reads "[x][2][3][4]").
      ["Vedi [x][2-4] e [1].", "Vedi [x][2][3][4] e [2]."],
    ] as const) {
      expect(citedAnswer(answer, card).text, answer).toBe(text);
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

describe("what a page's citation stands for", () => {
  const base = {
    id: "c", suite_id: "s", tenant_id: "t", question: "q", expected_answer: null, must_include: [], must_not_include: [],
    expected_sources: [], expected_outcome: null, access: [], tags: [], history: [], created_at: new Date(), updated_at: new Date(),
  } satisfies CaseRow;
  /** The "Must cite" check of an evaluation, on the answer as answerOnce returns it. */
  const mustCite = (answer: string, sources: SourcePassage[], expected: string[]) => {
    const r = citedAnswer(answer, sources);
    const result = { answer: r.text, citations: r.citations, cited: citedPassages(answer, sources), guardrail: null, refused: false, handoff: false };
    return deterministicChecks({ ...base, expected_sources: expected }, result).find((c) => c.name === "sources")!;
  };

  it("lets an evaluation find each section and each source a page's citation stands for, as before pages were merged", () => {
    expect(mustCite("Costa 22,21 euro [2].", card, ["Costi e tempi"]).passed).toBe(true);
    // The page's citation is the first section's, with the page's title; the second section is cited all the same.
    expect(mustCite("Si richiede [1]. Costa 22,21 euro [2].", card, ["Costi e tempi"]).passed).toBe(true);
    expect(mustCite("Si richiede [1]. Costa 22,21 euro [2].", card, ["Come si richiede", "Costi e tempi", "cie", PAGE]).passed).toBe(true);
    const two: SourcePassage[] = [
      { index: 1, documentId: "api-cie", title: "CIE (servizio)", url: `${PAGE}/`, heading: null, content: "Scheda del servizio." },
      { index: 2, documentId: "web-cie", title: TITLE, url: `${PAGE}#costi`, heading: "Costi e tempi", content: "Costa 22,21 euro." },
    ];
    expect(mustCite("Costa 22,21 euro [2].", two, ["web-cie"]).passed).toBe(true);
    expect(mustCite("Il servizio [1] costa 22,21 euro [2].", two, ["web-cie", "api-cie"]).passed).toBe(true);
    // What the answer does not cite still fails.
    expect(mustCite("Si richiede [1].", card, ["Costi e tempi"])).toMatchObject({ passed: false, detail: "not cited: Costi e tempi" });
    expect(mustCite("Il servizio [1].", two, ["web-cie"]).passed).toBe(false);
    // A refusal cites nothing.
    expect(citedPassages("Non posso [1].", card, false)).toEqual([]);
    // Numbers written loosely count as the markers they are stored as.
    expect(citedPassages("Vale [1, 3].", card).map((c) => c.index)).toEqual([1, 3]);
    expect(citedPassages("Vale [1-3].", card).map((c) => c.index)).toEqual([1, 2, 3]);
  });

  it("merges by the label of a link or reference, never by a number in a link's address", () => {
    // [[3]] links to another page; the [2] in its address is no marker, so the page of 1 and 2 is one row.
    for (const answer of [
      "Si richiede [1]. Vedi [[3]](https://comune.example/servizi/spid?q=x). Costa [2].",
      "Si richiede [1]. Vedi [[3]](https://comune.example/servizi/spid?q[2]=x). Costa [2].",
      "Si richiede [1]. Vedi [[3]](/servizi/spid?q[2]=x). Costa [2].",
    ]) {
      const r = citedAnswer(answer, card);
      expect(indexes(r), answer).toEqual([1, 3]);
      expect(r.text, answer).toBe(answer.replace("Costa [2]", "Costa [1]"));
    }
  });

  it("removes a list of the sources after the merge: a list naming only a page's other number goes too", () => {
    expect(citedAnswer("Si richiede all'anagrafe [1].\n\nFonti:\n[2] Costi e tempi", card).text).toBe("Si richiede all'anagrafe [1].");
  });

  it("takes one document at two addresses for one page", () => {
    const moved = [{ ...card[0]! }, { ...card[1]!, url: "https://comune.example/altro" }];
    const r = citedAnswer("A [1]. B [2].", moved);
    expect(r.text).toBe("A [1]. B [1].");
    expect(indexes(r)).toEqual([1]);
  });
});

describe("pages of a PDF", () => {
  const PDF = "https://comune.example/regolamento.pdf";
  /** A regulation: page 3 in two passages and an annex section, and page 47. */
  const regolamento: SourcePassage[] = [
    { index: 1, documentId: "reg", title: "Regolamento", url: PDF, heading: "Page 3", content: "Art. 2: il servizio è gratuito." },
    { index: 2, documentId: "reg", title: "Regolamento", url: PDF, heading: "Page 47", content: "Art. 90: ricorso entro 30 giorni." },
    { index: 3, documentId: "reg", title: "Regolamento", url: PDF, heading: "Page 3", content: "Art. 3: si richiede online." },
    { index: 4, documentId: "reg", title: "Regolamento", url: PDF, heading: "Page 3 › Allegato A", content: "Modulo di domanda." },
    { index: 5, documentId: "reg-scheda", title: "Regolamento (scheda)", url: PDF, heading: null, content: "Scheda del regolamento." },
  ];

  it("reads the page from a passage's heading path, as the PDF reader writes it", () => {
    expect(pdfPageHeading(47)).toBe("Page 47");
    expect(pdfPageOf("Page 3")).toBe(3);
    expect(pdfPageOf("Indice › Page 4 › Art. 5")).toBe(4);
    for (const none of [null, undefined, "", "Pagina 3", "Page", "Page 3a", "Regolamento"]) expect(pdfPageOf(none), String(none)).toBeNull();
  });

  it("keeps each page of a PDF apart and merges the passages of one page, sections within it too", () => {
    const r = citedAnswer("Gratuito [1]. Ricorso [2]. Online [3]; modulo [4]. Scheda [5].", regolamento);
    expect(r.text).toBe("Gratuito [1]. Ricorso [2]. Online [1]; modulo [1]. Scheda [5].");
    expect(indexes(r)).toEqual([1, 2, 5]);
    // The row of a page with sections says its page; its excerpt is the first passage's.
    expect(r.citations.map((c) => c.title)).toEqual(["Regolamento › Page 3", "Regolamento › Page 47", "Regolamento (scheda)"]);
    expect(r.citations[0]!.snippet).toBe("Art. 2: il servizio è gratuito.");
    // Uploaded, without an address: the same by the document.
    const file = regolamento.slice(0, 4).map((s) => ({ ...s, url: null }));
    expect(citedAnswer("Ricorso [2]. Gratuito [1]; modulo [4], [3].", file).text).toBe("Ricorso [2]. Gratuito [1]; modulo [1].");
  });

  it("keeps the pages of a PDF read by the knowledge reader apart", async () => {
    const pdf = await extractDocument(readFileSync(new URL("./fixtures/returns.pdf", import.meta.url)), { contentType: "application/pdf", name: "returns.pdf" });
    const passages: SourcePassage[] = chunkText(pdf.text, pdf.title).map((c, i) => ({ index: i + 1, documentId: "returns", title: pdf.title, url: null, heading: c.heading, content: c.content }));
    expect(passages.map((p) => pdfPageOf(p.heading))).toEqual([1, 2]);
    const r = citedAnswer("Within 45 days [1]; refunds [2].", passages);
    expect(r.text).toBe("Within 45 days [1]; refunds [2].");
    expect(r.citations.map((c) => c.title)).toEqual(["Returns guide › Page 1", "Returns guide › Page 2"]);
  });
});

describe("the answer as it streams", () => {
  /** The pieces a stream sends for an answer that comes in these pieces, then ends. */
  const streamed = (pieces: string[], sources: SourcePassage[]) => {
    const marks = streamedMarks(() => sources);
    return pieces.map((p) => marks.take(p)).join("") + marks.take("", true);
  };
  /** The answer cut at these places. */
  const cut = (answer: string, at: number[]) => [0, ...at, answer.length].slice(1).map((end, i, all) => answer.slice(i ? all[i - 1] : 0, end));
  /**
   * A number the stream cannot know yet: a reference-style label's whose definition gives it an address (pinned), when
   * the label or its definition comes after a marker of its page.
   */
  const pinnedLater = (written: string, sources: SourcePassage[] = card) => {
    const answer = normalizeCitationMarks(written, new Set(sources.map((s) => s.index)));
    return [...answer.matchAll(/\[(?!\d{1,2}\])[^[\]\n]+\]\[(\d{1,2})\]/gu)].some((m) => new RegExp(`^ {0,3}\\[${m[1]}\\]:`, "mu").test(answer));
  };
  /** The words of a text, whatever its numbers: without its markers (as withoutCitationMarks reads them), spaces as one. */
  const wordsOf = (t: string, sources: SourcePassage[]) => withoutCitationMarks(normalizeCitationMarks(t, new Set(sources.map((s) => s.index)))).replace(/\s+/gu, " ");
  /** What the stream sends with no limit to what it holds back: where it differs from `streamed`, the limit is why. */
  const unlimited = (pieces: string[], sources: SourcePassage[]) => {
    const marks = streamedMarks(() => sources, Infinity);
    return pieces.map((p) => marks.take(p)).join("") + marks.take("", true);
  };
  /** Answers of these tests and others the stream must read ahead for. */
  const answers = [
    "Si richiede all'anagrafe [1]. Costa 22,21 euro [2]. Si accede con SPID [3].",
    "Costa 22,21 euro [2]. Si richiede all'anagrafe [1].",
    "Costa 22,21 euro [1][2].",
    "Costa 22,21 euro [1] [2] [3].",
    "Costa 22,21 euro ([2], [1], [3]).",
    "Costa 22,21 euro [1], [3], [2].",
    "Costa 22,21 euro [1]; [2].",
    "费用为22.21欧元[1]、[2]。",
    "Costa 22,21 euro [1, 2].",
    "Si accede con SPID [3][3].",
    "Si accede con SPID [3], [3], [4].",
    "Si richiede all'anagrafe [1]. Si accede con SPID [3]. Costa 22,21 euro [2]. La TARI [4].",
    "Non posso aiutarti su questo [1][2]. Vedi ([1], [2]) e [3].",
    "Si richiede [1]; il [modulo][2] costa 22,21 euro [2].\n\n[3]: https://comune.example/modulo",
    "Si richiede [1]; vedi [[2]](https://comune.example/servizi/carta-identita) e il costo [2].",
    "Il [modulo][1] serve [2].\n\n[1]: https://comune.example/modulo",
    "Vedi [[2]](https://comune.example/servizi/cie) e il costo [1]. Anche [4].",
    "Il [modulo][2] e il costo [1]; SPID [3]. Anche [4].",
    "Vedi [la scheda [2]](https://comune.example/servizi/cie) e il costo [1]. Anche [4].",
    "Il costo [1]. Vedi [[2]](https://comune.example/servizi/cie). Anche [4].",
    "Si richiede [1]. Vedi [[3]](https://comune.example/servizi/spid?q[2]=x). Costa [2].",
    "Si richiede [1]. Vedi [[3]](/servizi/spid?q[2]=x). Costa [2].",
    "Vedi [il modulo](/moduli?a[2]=1) [1] [2].",
    "Usa `curl [2]` e poi [1] [2]; ```\nblocco [1][2]\n``` fine [2].",
    "Si richiede [1]; usa `curl [2] -s` o `[9] x` e poi [2].",
    "Indirizzo https://comune.example/?p[2]=1 e [2] [1].",
    "Costa [9] e [1], [9].",
    "Fatto [1], [9].",
    "Prima [1] (vedi [2]) e poi [3] ([9]) [2].",
    "Intervallo [1-3] e anni [18, 65] e [ 2 ].",
    "Si richiede all'anagrafe [1]. Costa 22,21 euro [2].\n\nFonti:\n[1] Come si richiede\n[2] Costi e tempi",
    "Si richiede all'anagrafe [1]. Costa 22,21 euro [2].\n\n---\n**Fonti**\n- [2] Costi e tempi",
    "Si richiede all'anagrafe [1].\n\nFonti:\n[2] Costi e tempi",
    "Costa [2].\n\nFonti: [1], [2]",
    // Inline code with two backticks, after a fence closed on its line; a link with a title; a comma before an image.
    "Costa [1]. Vedi ``a [2] b`` e altro.",
    "Costa [1].\n```\nx\n``` usa `a [2] b` e altro.",
    'Costa [1]. Il [modulo](/m?a[2]=1 "Modulo") serve.',
    "Costa 22 euro [9], ![foto](https://comune.example/f.png) qui.",
    "Vedi [[2]](https://comune.example/x \"Titolo\") e [1].",
    // A number no passage has as a link's text, its address longer than what a marker is held for.
    "Vedi [[9]](https://comune.example/servizi/anagrafe/prenotazione-appuntamento?servizio=carta-identita) e [1].",
    // Ends in markers.
    "[1][2]",
    "[1, 2]",
    "Vedi [1][2] [3]",
    "Vedi [1-3]",
    "Costo 22,21 [1, 2]",
    // Markers that go between groups, after an address, at a line's start; a label loose numbers make.
    "Prima [1] ([9]) [2] fine.",
    "Vedi https://comune.example/x [9][[2]] e [2].",
    "Vedi:\n[9] [2]: vale [1].",
    "Vedi [x][2-4] e [1].",
    "Il [modulo][2] serve [1].\n\n[2]: https://comune.example/m",
    // A fence of tildes closed with more of them: the rest opens another.
    "~~~\na [1]\n~~~~~~\nDopo [7] e [2].",
    "~~~~~\na [1]\n~~~\nDopo [7] e [2].",
    // After a group in parentheses a list comma is text, also where a run is cut.
    "([8] [7]) [8] ([8]) 8:30 [2] [6] ([9]) , [5] [5]、[7]",
  ];

  it("ends with the text that is stored, the source list the store removes apart, however the answer comes in pieces", () => {
    for (const answer of answers) {
      const want = markedAnswer(answer, card).text;
      // What is stored is that text without a list of the sources at its end.
      expect(want.startsWith(citedAnswer(answer, card).text), answer).toBe(true);
      expect(streamed([answer], card), answer).toBe(want);
      // One character at a time; cut once at every place; cut at random places.
      expect(streamed([...answer], card), answer).toBe(want);
      for (let i = 1; i < answer.length; i++) expect(streamed(cut(answer, [i]), card), `${answer} | ${i}`).toBe(want);
      for (let k = 0; k < 50; k++) {
        const at = [...new Set(Array.from({ length: 1 + (k % 6) }, (_, j) => 1 + ((k * 7919 + j * 104729) % (answer.length - 1))))].sort((a, b) => a - b);
        expect(streamed(cut(answer, at), card), `${answer} | ${at}`).toBe(want);
      }
    }
  });

  it("shows a defined label's number as its page's until its definition comes, then as written (pinned later)", () => {
    const answer = "Costa [2]. Si richiede [1]. Il [modulo][1] serve.\n\n[1]: https://comune.example/modulo";
    expect(pinnedLater(answer)).toBe(true);
    // The definition makes 1 the link's own number: never merged.
    expect(citedAnswer(answer, card).text).toBe(answer);
    expect(streamed([answer], card)).toBe(answer);
    // Shown before the definition came: [1] and the label showed the page's number 2.
    expect(streamed(cut(answer, [answer.indexOf("\n\n")]), card)).toBe("Costa [2]. Si richiede [2]. Il [modulo][2] serve.\n\n[1]: https://comune.example/modulo");
    // A link whose text is a number reads as a marker: nothing to wait for.
    const link = "Costa [2]. Si richiede [1]. Vedi [[1]](https://comune.example/servizi/cie).";
    const shown = "Costa [2]. Si richiede [2]. Vedi [[2]](https://comune.example/servizi/cie).";
    expect(pinnedLater(link)).toBe(false);
    expect(citedAnswer(link, card).text).toBe(shown);
    for (let i = 1; i < link.length; i++) expect(streamed(cut(link, [i]), card), String(i)).toBe(shown);
  });

  it("follows the passages it may cite as they change", () => {
    let sources: SourcePassage[] = [card[0]!];
    const marks = streamedMarks(() => sources);
    // [2] names no passage yet: held, not left out.
    expect(marks.take("Si richiede [1]. Costa [2] ")).toBe("Si richiede [1]. Costa");
    // A search found passage 2, of the same page as 1 (added in place, the same array), then the passages the answer quotes came.
    sources.push(card[1]!);
    expect(marks.take("e SPID [3]. ")).toBe(" [1] e SPID");
    sources = card.slice(0, 3);
    expect(marks.take("TARI [3].", true)).toBe(" [3]. TARI [3].");
    expect(citedAnswer("Si richiede [1]. Costa [2] e SPID [3]. TARI [3].", sources).text).toBe("Si richiede [1]. Costa [1] e SPID [3]. TARI [3].");
    // Held no longer than HOLD_MOST: a number that names nothing then is left out as it reads.
    const late = streamedMarks(() => [card[0]!]);
    expect(late.take(`Costa [2] ${"e ancora ".repeat(6)}`)).toBe(`Costa ${"e ancora ".repeat(6)}`.slice(0, -1));
  });

  it("never merges different pages and ends with the stored text over random answers in random pieces", () => {
    let seed = 47;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const docs: [string, string | null][] = [
      ["d1", "https://comune.example/a"],
      ["d2", "https://Comune.example/a/"],
      ["d3", "https://comune.example/a#orari"],
      ["d4", "https://comune.example/a?id=1"],
      ["d5", null],
      ["d6", "https://comune.example/#/a"],
    ];
    const words = [
      "Apre", "alle", "8:30", "lunedì,", "costa", "22,21", "euro.", "e", "(vedi", "\n", "\n\n", "`a [1]`", "```\nx [2]\n```",
      "[modulo](https://comune.example/m[2])", "[modulo](/m?a[3]=1)", "https://comune.example/?p[3]=1", "[[2]](https://comune.example/x)",
      "[modulo][3]", "[1, 2]", "[2-4]", "[ 1 ]", "[18, 65]", "\n\nFonti:\n[1] Pagina d1\n[2] Pagina d2",
    ];
    const seps = ["", " ", ", ", "; ", "、"];
    let diverged = 0;
    for (let i = 0; i < 1500; i++) {
      const sources: SourcePassage[] = Array.from({ length: 1 + next(6) }, (_, k) => {
        const [documentId, url] = docs[next(docs.length)]!;
        return { index: k + 1, documentId, url, title: `Pagina ${documentId}`, heading: [null, "Page 2", "Orari"][next(3)]!, content: `Testo ${k + 1}.` };
      });
      const parts: string[] = [];
      for (let k = 0, n = 1 + next(10); k < n; k++) {
        if (next(2)) parts.push(words[next(words.length)]!);
        else {
          const group = Array.from({ length: 1 + next(3) }, (_, j) => (j ? seps[next(seps.length)] : "") + `[${1 + next(8)}]`).join("");
          parts.push(next(4) ? group : `(${group})`);
        }
      }
      const answer = parts.join(next(3) ? " " : "");
      const want = markedAnswer(answer, sources).text;
      expect(want.startsWith(citedAnswer(answer, sources).text), answer).toBe(true);
      for (let k = 0; k < 8; k++) {
        const at = [...new Set(Array.from({ length: next(8) }, () => 1 + next(Math.max(1, answer.length - 1))))].sort((a, b) => a - b).filter((x) => x < answer.length);
        const got = streamed(cut(answer, at), sources);
        // Never a word lost or doubled.
        expect(wordsOf(got, sources), `${answer} | ${at}\n${got}\n${want}`).toBe(wordsOf(want, sources));
        if (got === want) continue;
        // Only where the stream held back as much as it may (HOLD_MOST): with no limit, the stored text.
        diverged++;
        expect(unlimited(cut(answer, at), sources), `${answer} | ${at}\n${got}\n${want}`).toBe(want);
      }
    }
    // Rare: a run of markers longer than HOLD_MOST cut where a page's number is on both sides.
    expect(diverged).toBeLessThan(12000 / 200);
  });

  it("over wider random answers (titles, backticks, images, definitions, labels), differs from the stored text only where it held back as much as it may", () => {
    let seed = 1031;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const docs: [string, string | null, string | null][] = [
      ["d1", "https://comune.example/a", null],
      ["d2", "https://comune.example/a/", "Orari"],
      ["d3", "https://comune.example/a#x", null],
      ["d4", null, "Page 2"],
      ["d4", null, "Page 3"],
      ["d5", "https://comune.example/b", null],
    ];
    const words = [
      "Apre", "alle", "8:30", "costa", "22,21", "euro.", "(vedi", "vedi)", "\n", "\r\n", "\n\n", "`a [1]`", "``b [2]``", "`", "```\nx [2]\n```", "~~~\ny [1]\n~~~",
      "[modulo](https://comune.example/m[2])", '[modulo](/m?a[3]=1 "titolo [2]")', "![img](https://comune.example/i.png)", "https://comune.example/?p[3]=1",
      "[[2]](https://comune.example/x)", "[[1]]", "[modulo][3]", "[modulo][2]", "[1, 2]", "[2-4]", "[ 1 ]", "[18, 65]", "[1]:", "[2]: https://comune.example/def",
      "\n[1]: https://comune.example/def\n", "\n[2]: https://comune.example/def\n", "Fonti:", "[la scheda [2]](https://comune.example/s)", "**[1]**", "[1]**", ",", ".", "、", "；",
      "-", "—", "(", ")", "[", "]", "\n\nFonti:\n[1] Pagina d1\n[2] Pagina d2", "| a | [1] |", "2020-2024", "[x]", "[ ]",
    ];
    const seps = ["", " ", ", ", "; ", "、", " - ", "\t"];
    const count = { diverged: 0, pinned: 0, words: 0 };
    for (let i = 0; i < 3000; i++) {
      const sources: SourcePassage[] = Array.from({ length: 1 + next(6) }, (_, k) => {
        const [documentId, url, heading] = docs[next(docs.length)]!;
        return { index: k + 1, documentId, url, title: `Pagina ${documentId}`, heading, content: `Testo ${k + 1}.` };
      });
      const parts: string[] = [];
      for (let k = 0, n = 1 + next(12); k < n; k++) {
        if (next(2)) parts.push(words[next(words.length)]!);
        else {
          const group = Array.from({ length: 1 + next(3) }, (_, j) => (j ? seps[next(seps.length)] : "") + `[${1 + next(8)}]`).join("");
          parts.push(next(4) ? group : `(${group})`);
        }
      }
      const answer = parts.join(next(3) ? " " : "");
      const want = markedAnswer(answer, sources).text;
      for (let k = 0; k < 8; k++) {
        const at = [...new Set(Array.from({ length: next(10) }, () => 1 + next(Math.max(1, answer.length - 1))))].sort((a, b) => a - b).filter((x) => x < answer.length);
        const pieces = cut(answer, at);
        const got = streamed(pieces, sources);
        if (got === want) continue;
        count.diverged++;
        if (pinnedLater(answer, sources)) {
          count.pinned++;
          continue;
        }
        const whole = unlimited(pieces, sources);
        expect(whole, `${answer} | ${at}\n${got}\n${want}`).toBe(want);
        // Words read otherwise only where inline code held that long closes later (its numbers show as written at the end).
        if (wordsOf(got, sources) !== wordsOf(want, sources)) count.words++;
      }
    }
    expect(count.diverged).toBeLessThan(24000 / 100);
    expect(count.words).toBeLessThan(24000 / 1000);
  });
});

describe("what the stream holds back, and how long", () => {
  /** The answer in pieces of `size` characters. */
  const chunks = (answer: string, size: number) => answer.match(new RegExp(`[\\s\\S]{1,${size}}`, "gu")) ?? [];
  const streamed = (pieces: string[], sources: SourcePassage[] = card, holdMost?: number) => {
    const marks = streamedMarks(() => sources, holdMost);
    return pieces.map((p) => marks.take(p)).join("") + marks.take("", true);
  };
  /** How many characters that came the stream held back at most, for an answer whose text it never changes. */
  const lagOf = (answer: string, size: number, sources: SourcePassage[] = card) => {
    const marks = streamedMarks(() => sources);
    let came = 0;
    let shown = 0;
    let most = 0;
    for (const piece of chunks(answer, size)) {
      came += piece.length;
      shown += marks.take(piece).length;
      most = Math.max(most, came - shown);
    }
    return most;
  };

  it("holds back a backtick no span closes HOLD_MOST characters at most, and numbers outside brackets not at all", () => {
    const tick = "Premi il tasto `Invio e poi compila tutti i campi del modulo con i tuoi dati anagrafici, la residenza e il codice fiscale, quindi conferma.\nFine.";
    expect(lagOf(tick, 4)).toBeLessThanOrEqual(48 + 4);
    const hours = "Gli orari: 8-12, 14-16, 8-12, 14-16, 8-12, 14-16, 8-12, 14-16, 8-12 il sabato chiuso.";
    expect(lagOf(hours, 3)).toBeLessThanOrEqual(3 + 3);
    // A link whose target is not closed is held whole.
    const link = `Prenota qui: [Prenota l'appuntamento all'anagrafe](https://comune.example/servizi/anagrafe/prenotazione?servizio=carta-identita&sede=centro) e porta un documento.`;
    expect(lagOf(link, 4)).toBeGreaterThan(100);
    for (const answer of [tick, hours, link]) expect(streamed(chunks(answer, 4)), answer).toBe(markedAnswer(answer, card).text);
  });

  it("holds a run of markers after a label, a link or code alone: what comes before it goes at once", () => {
    const marks = streamedMarks(() => card);
    expect(marks.take("Il [modulo][2] [1]")).toBe("Il [modulo][2]");
    expect(marks.take(" e [[1]](https://comune.example/m) [1]")).toBe(" [2] e [[2]](https://comune.example/m)");
    expect(marks.take(" e `x` [2]")).toBe(" [2] e `x`");
    expect(marks.take(" fine.", true)).toBe(" [2] fine.");
  });

  it("shows inline code open longer than HOLD_MOST as text: if it closes on its line, its numbers show as written only at the end", () => {
    const answer = `Vedi \`${"x".repeat(60)} [1, 2] [9]\` e [2].`;
    const pieces = chunks(answer, 4);
    const want = markedAnswer(answer, card).text;
    expect(want).toBe(`Vedi \`${"x".repeat(60)} [1, 2] [9]\` e [2].`);
    // While it streams, read as markers: one page, and [9] names none.
    expect(streamed(pieces)).toBe(`Vedi \`${"x".repeat(60)} [1]\` e [1].`);
    expect(streamed(pieces, card, Infinity)).toBe(want);
  });

  it("cuts a run of markers longer than HOLD_MOST between two markers, with or without spaces or a list comma between them", () => {
    // Each passage its own page, in order: no marker goes and none changes, so what is shown is what came.
    const pages: SourcePassage[] = Array.from({ length: 16 }, (_, i) => ({ index: i + 1, documentId: `p${i + 1}`, title: `Pagina ${i + 1}`, url: `https://comune.example/p${i + 1}`, heading: null, content: "x" }));
    const run = (between: string) => Array.from({ length: 16 }, (_, i) => `[${i + 1}]`).join(between);
    for (const between of ["", " ", ", ", "; ", "、", " - "]) {
      const answer = `Vedi ${run(between)} e poi altro testo.`;
      for (const size of [1, 4]) {
        expect(lagOf(answer, size, pages), `${between} | ${size}`).toBeLessThanOrEqual(48 + size);
        expect(streamed(chunks(answer, size), pages), `${between} | ${size}`).toBe(markedAnswer(answer, pages).text);
      }
    }
    // Counted with what is held after it: a "[" a label or a marker may follow, all in one piece.
    for (const lead of ["V", "Ve", "Ved", "Vedi", "Vedi:"]) {
      for (const tail of ["[", "[1", "[12", "[modulo"]) {
        const piece = `${lead} ${run("")}${tail}`;
        expect(piece.length - streamedMarks(() => pages).take(piece).length, `${lead} | ${tail}`).toBeLessThanOrEqual(48);
      }
    }
  });

  it("reads on in the group a run of markers was cut in: a page it named, or a number no passage has, goes there as stored", () => {
    for (const answer of [
      `Vedi ${"[1] [3] ".repeat(8)}fine.`,
      `Vedi ${Array(8).fill("[1], [3]").join(", ")}, [2], [4] fine.`,
      `Vedi ${Array(8).fill("[1][3]").join("")}[9][2], [4]. Fine.`,
      `Vedi ${Array(6).fill("[1], [3], [9]").join("、")} ([4]) [2] fine.`,
    ]) {
      const want = markedAnswer(answer, card).text;
      expect(want.length, answer).toBeLessThan(answer.length - 40);
      for (const size of [1, 3, 4, 7]) expect(streamed(chunks(answer, size)), `${answer} | ${size}`).toBe(want);
    }
  });

  it("keeps the spaces before a run cut where its group has kept no marker yet, as stored", () => {
    // Three passages on three pages; [9] names none.
    const three: SourcePassage[] = ["cie", "spid", "tari"].map((id, i) => ({ index: i + 1, documentId: id, title: id, url: `https://comune.example/${id}`, heading: null, content: "x" }));
    const run = `[9]${"[1][2][3]".repeat(5)}`;
    for (const answer of [`Costa 22 euro ${run} e altro.`, `Vedi https://comune.example/servizi ${run} e altro.`, `Vedi [il modulo] ${run} e altro.`, `Costa\t${run.replace(/\]\[/gu, "] [")} e altro.`, `Costa ${"[9]".repeat(20)}[1][2] e altro.`]) {
      const want = markedAnswer(answer, three).text;
      expect(want, answer).toMatch(/[ \t]\[1\]/u);
      for (const size of [1, 2, 4, 7]) expect(streamed(chunks(answer, size), three), `${answer} | ${size}`).toBe(want);
    }
  });

  it("leaves out the list comma a run cut where its group keeps no marker ends with, as stored", () => {
    // Three passages on three pages; [7], [8] and [9] name none.
    const three: SourcePassage[] = ["cie", "spid", "tari"].map((id, i) => ({ index: i + 1, documentId: id, title: id, url: `https://comune.example/${id}`, heading: null, content: "x" }));
    const none = (between: string) => Array.from({ length: 20 }, (_, i) => `[${7 + (i % 3)}]`).join(between);
    const answers = [`Costa 22 euro ${none(", ")}, .`, `Costa 22 euro ${none("")}, .`, `Costa [1] ${none(", ")}, .`, `Costa 22 euro ${none("")},.`, `Costa 22 euro ${none("; ")}; ?`];
    expect(markedAnswer(answers[0]!, three).text).toBe("Costa 22 euro .");
    for (const answer of answers) {
      const want = markedAnswer(answer, three).text;
      // Pieces of 1 to 7 characters from every offset, with the limit and smaller ones (more cuts).
      for (const holdMost of [48, 16, 8, 4]) {
        for (let size = 1; size <= 7; size++) {
          for (let offset = 0; offset < size; offset++) {
            const pieces = [answer.slice(0, offset), ...chunks(answer.slice(offset), size)];
            expect(streamed(pieces, three, holdMost), `${answer} | ${holdMost} | ${size}+${offset}`).toBe(want);
          }
        }
      }
    }
  });

  it("cuts a long run of markers inside parentheses after a marker that names a passage, closed or not", () => {
    const pages: SourcePassage[] = Array.from({ length: 16 }, (_, i) => ({ index: i + 1, documentId: `p${i + 1}`, title: `Pagina ${i + 1}`, url: `https://comune.example/p${i + 1}`, heading: null, content: "x" }));
    const run = (between: string) => Array.from({ length: 16 }, (_, i) => `[${i + 1}]`).join(between);
    for (const between of ["", " ", ", "]) {
      for (const answer of [`Vedi (${run(between)}) e altro testo.`, `Vedi ( ${run(between)} e altro testo, senza chiudere.`, `Vedi ([20] ${run(between)}) fine.`]) {
        const want = markedAnswer(answer, pages).text;
        for (const size of [1, 4]) {
          // What the stored text leaves out ("[20] ") counts as held here.
          expect(lagOf(answer, size, pages), `${answer} | ${size}`).toBeLessThanOrEqual(48 + size + answer.length - want.length);
          expect(streamed(chunks(answer, size), pages), `${answer} | ${size}`).toBe(want);
        }
      }
    }
    // Markers in parentheses that name no passage go with them: held, never cut.
    for (const between of ["", " ", ", "]) expect(streamed(chunks(`Vedi (${Array(16).fill("[20]").join(between)}) fine.`, 3), pages), between).toBe("Vedi fine.");
  });

  it("never cuts into closed code a run's \"[\" is found in", () => {
    const marks = streamedMarks(() => card);
    expect(marks.take("Vedi `x [2]`][1]")).toBe("Vedi");
    expect(marks.take(" fine.", true)).toBe(" `x [2]`][1] fine.");
  });

  it("reads a fence of backticks or tildes, opened and closed with 3 to 6 of them, the same wherever the answer is cut", () => {
    for (const fence of ["`", "~"]) {
      for (let open = 3; open <= 6; open++) {
        for (let close = 3; close <= 6; close++) {
          const answer = `Esempio:\n${fence.repeat(open)}\na [1]\n${fence.repeat(close)}\nDopo [7] e [2].`;
          const want = markedAnswer(answer, card).text;
          for (let i = 1; i < answer.length; i++) {
            const pieces = [answer.slice(0, i), answer.slice(i)];
            expect(streamed(pieces), `${open} ${close} | ${i}`).toBe(want);
            expect(streamed(pieces, card, Infinity), `${open} ${close} | ${i}`).toBe(want);
          }
        }
      }
    }
  });

  it("holds a link's title whose quote does not close HOLD_MOST characters at most, then reads it as text", () => {
    const head = '[modulo](https://comune.example/m "';
    const answer = `Vedi ${head}Modulo di iscrizione) e poi compila tutti i campi del modulo con i tuoi dati [2] anagrafici e la residenza [1].`;
    const want = markedAnswer(answer, card).text;
    expect(want).toContain("dati [2] anagrafici e la residenza [2].");
    for (const size of [1, 4]) {
      // The target is held whole, as any target not closed; its title HOLD_MOST characters at most.
      expect(lagOf(answer, size), `${size}`).toBeLessThanOrEqual(head.length + 48 + size);
      expect(streamed(chunks(answer, size)), `${size}`).toBe(want);
    }
    // Closed within that, it is a title, numbers as written.
    const closed = `Vedi ${head}Modulo [2]") e [2].`;
    expect(streamed(chunks(closed, 3))).toBe(markedAnswer(closed, card).text);
  });

  it("reads a label's text held longer than HOLD_MOST as written, and what follows it still as a label's", () => {
    const long = "modulo di richiesta della carta ".repeat(3).trim();
    for (const answer of [`Il [${long}][9] serve [1].`, `Si richiede [1]. Il [${long}][2] serve.`, `Si richiede [1]. Il [${long}] [2] serve.`, `Il [${long}](https://comune.example/m) serve [1].`]) {
      const want = markedAnswer(answer, card).text;
      for (const size of [1, 3, 4, 7, 40]) expect(streamed(chunks(answer, size)), `${answer} | ${size}`).toBe(want);
    }
  });

  it("takes each piece in a time that does not grow with the answer before it", () => {
    const many: SourcePassage[] = Array.from({ length: 24 }, (_, i) => ({ index: i + 1, documentId: `d${i % 6}`, url: `https://comune.example/p${i % 6}`, title: "T", heading: `S${i}`, content: "x" }));
    const unit = "Il servizio si richiede all'ufficio [3] e costa 22,21 euro [7][9]; vedi [il modulo](https://comune.example/moduli/cie?x=1) e `codice`. ";
    const answer = unit.repeat(Math.ceil(32_000 / unit.length)).slice(0, 32_000);
    const started = performance.now();
    const got = streamed(chunks(answer, 4), many);
    // Read again from its start at every piece, it took seconds (16,000 characters: 1.7 s); once, some tens of ms.
    expect(performance.now() - started).toBeLessThan(1500);
    expect(got).toBe(markedAnswer(answer, many).text);
  });
});
