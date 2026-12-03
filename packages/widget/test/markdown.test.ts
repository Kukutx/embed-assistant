// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { citationNumbers, plainText, renderMarkdown, safeUrl } from "../src/markdown.js";

const html = (md: string, citation?: (n: number) => Node | null) => {
  const div = document.createElement("div");
  div.appendChild(renderMarkdown(md, { citation }));
  return div;
};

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
      "[https://www.comune.it/pagamenti](https://evil.example/x) [www.comune.it](https://comune.it/a) [comune.it](https://servizi.comune.it/b) [info@comune.it](mailto:x@evil.example) [modulo.pdf](https://comune.it/m.pdf) [Pagamenti](https://evil.example/y)",
    );
    const a = [...d.querySelectorAll("a")];
    expect(a.map((x) => x.textContent)).toEqual(["evil.example/x", "www.comune.it", "comune.it", "x@evil.example", "modulo.pdf", "Pagamenti"]);
    expect(a[0]!.getAttribute("href")).toBe("https://evil.example/x");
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
    for (const src of [run, "a`".repeat(3000), "``x".repeat(2000) + "`", `${"*a ".repeat(1500)}`]) {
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
