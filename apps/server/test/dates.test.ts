import { describe, expect, it } from "vitest";
import { AnswerStyle, WidgetInput } from "@embed-assistant/protocol";
import { extractPage, normalizeDate } from "../src/knowledge/html.js";
import { answerTimeZone, buildSystemPrompt, buildUserTurn, currentDateLine, toCitation } from "../src/runs/prompt.js";

describe("dates the model can reason with", () => {
  it("reads the dates a page declares about itself", () => {
    const og = extractPage(
      `<html><head><meta property="article:published_time" content="2026-11-20T09:30:00+01:00"><meta property="article:modified_time" content="2026-11-22T10:00:00+0100"></head><body><main><p>Road closed until 21 November.</p></main></body></html>`,
      "https://example.com/news/1",
    );
    expect(og).toMatchObject({ published: "2026-11-20T09:30:00+01:00", modified: "2026-11-22T10:00:00+01:00" });

    const ld = extractPage(
      `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"NewsArticle","datePublished":"2026-11-18","dateModified":"2026-11-18"}]}</script></head><body><main><p>Hello</p></main></body></html>`,
      "https://example.com/news/2",
    );
    // A modified date equal to the published one adds nothing.
    expect(ld).toMatchObject({ published: "2026-11-18", modified: null });

    // A site-wide WebSite date must not make an old article look fresh.
    const graph = extractPage(
      `<html><head><script type="application/ld+json">{"@graph":[{"@type":"WebSite","dateModified":"2026-11-28"},{"@type":["NewsArticle"],"datePublished":"2020-03-01"}]}</script></head><body><p>Old news</p></body></html>`,
      "https://example.com/news/3",
    );
    expect(graph).toMatchObject({ published: "2020-03-01", modified: null });

    // Qualified type names count; an entity whose dates do not parse is skipped.
    const iri = extractPage(
      `<html><head><script type="application/ld+json">{"@graph":[{"@type":"https://schema.org/Article","datePublished":"invalid"},{"@type":"schema:WebPage","datePublished":"2020-03-01"}]}</script></head><body><p>x</p></body></html>`,
      "https://example.com/news/4",
    );
    expect(iri).toMatchObject({ published: "2020-03-01", modified: null });
    const qualified = extractPage(
      `<html><head><script type="application/ld+json">{"@type":"https://schema.org/Article","datePublished":"2021-05-02"}</script></head><body><p>x</p></body></html>`,
      "https://example.com/news/5",
    );
    expect(qualified).toMatchObject({ published: "2021-05-02" });

    const none = extractPage(`<html><head><meta name="date" content="yesterday"></head><body><p>Hello</p></body></html>`, "https://example.com/");
    expect(none).toMatchObject({ published: null, modified: null });
  });

  it("accepts only real ISO dates", () => {
    expect(normalizeDate("2026-02-30")).toBeNull();
    expect(normalizeDate("20/11/2026")).toBeNull();
    expect(normalizeDate("2026-11-20T99:75:00+25:99")).toBeNull();
    expect(normalizeDate("2026-11-20T09:30:00+15:00")).toBeNull();
    expect(normalizeDate("2026-11-20T09:30:00-0530")).toBe("2026-11-20T09:30:00-05:30");
    expect(normalizeDate("2026-11-20 09:30")).toBe("2026-11-20T09:30:00");
    expect(normalizeDate(" 2026-11-20T09:30:15.123Z ")).toBe("2026-11-20T09:30:15Z");
  });

  it("tells the model today's date in the right time zone", () => {
    const now = new Date("2026-11-29T23:30:00Z");
    expect(currentDateLine(now, "Europe/Rome")).toBe("Current date: Monday, 30 November 2026 at 00:30 (Europe/Rome; ISO 2026-11-30)");
    expect(currentDateLine(now, "Not/AZone")).toContain("(UTC; ISO 2026-11-29)");
    expect(answerTimeZone("Europe/Rome", "America/New_York")).toBe("Europe/Rome");
    expect(answerTimeZone(null, "America/New_York")).toBe("America/New_York");
    expect(answerTimeZone(null, "bogus")).toBe("UTC");

    const turn = buildUserTurn({
      question: "Are payments still delayed?",
      sources: [{ index: 1, documentId: "d", title: "Payments delayed", url: null, heading: null, content: "Delays until 21 November.", published: "2026-11-20", modified: null }],
      context: undefined,
      now: { date: now, timeZone: "Europe/Rome" },
    });
    expect(turn.startsWith("Current date: Monday, 30 November 2026")).toBe(true);
    expect(turn).toContain('<source index="1" title="Payments delayed" published="2026-11-20">');
    const base = { index: 1, documentId: "d", title: "T", url: null, heading: null, content: "x" };
    expect(toCitation({ ...base, published: "2026-11-20", modified: "2026-11-22" }).date).toBe("2026-11-22");
    expect(toCitation(base)).not.toHaveProperty("date");
    expect(buildSystemPrompt({ assistantName: "A", instructions: "", groundedOnly: true })).toContain("past, current or upcoming");
  });

  it("validates the assistant time zone and the widget look", () => {
    expect(AnswerStyle.parse({})).toEqual({ tone: "neutral", length: "medium", timeZone: null });
    expect(AnswerStyle.safeParse({ timeZone: "Mars/Olympus" }).success).toBe(false);
    const w = WidgetInput.parse({ assistantId: "ast_1", name: "W" });
    expect(w.theme).toMatchObject({ icon: "chat", iconUrl: null, launcherLabel: null });
    expect(WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: { iconUrl: "javascript:alert(1)" } }).success).toBe(false);
    expect(WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: { icon: "rocket" } }).success).toBe(false);
  });
});
