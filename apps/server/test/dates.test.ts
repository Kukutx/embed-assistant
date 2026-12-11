import { describe, expect, it } from "vitest";
import { AnswerStyle, isTimeZone, WidgetInput } from "@m-ai-a/protocol";
import { styleOf } from "../src/db/store.js";
import { validTimeZone } from "../src/insights/overview.js";
import { extractPage, normalizeDate } from "../src/knowledge/html.js";
import { answerTimeZone, buildSystemPrompt, buildUserTurn, currentDateLine, relativeDay, sourcesBlock, toCitation } from "../src/runs/prompt.js";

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
    // Tags in any case, the type among other attributes; a block without dates and a script of another type come first.
    const blocks = extractPage(
      `<html><head><SCRIPT id="a" TYPE='application/ld+json'>{"@type":"WebSite"}</SCRIPT><script type="text/plain">{"@type":"Article","datePublished":"2019-01-01"}</script><script async type=application/ld+json data-b>{"@type":"Article","datePublished":"2021-06-07"}</Script></head><body><p>x</p></body></html>`,
      "https://example.com/news/6",
    );
    expect(blocks).toMatchObject({ published: "2021-06-07" });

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
    expect(turn).toContain('<source index="1" title="Payments delayed" published="2026-11-20" published_when="10 days ago">');
    const base = { index: 1, documentId: "d", title: "T", url: null, heading: null, content: "x" };
    expect(toCitation({ ...base, published: "2026-11-20", modified: "2026-11-22" }).date).toBe("2026-11-22");
    expect(toCitation(base)).not.toHaveProperty("date");
    expect(buildSystemPrompt({ assistantName: "A", instructions: "", groundedOnly: true })).toContain("past, current or upcoming");
  });

  it("says how far each source date is from today, so the model need not count", () => {
    const now = new Date("2026-12-01T10:00:00Z");
    expect(relativeDay("2026-01-15", now, "Europe/Rome")).toBe("320 days ago");
    expect(relativeDay("2026-11-30", now, "Europe/Rome")).toBe("1 day ago");
    expect(relativeDay("2026-12-01", now, "Europe/Rome")).toBe("today");
    expect(relativeDay("2026-12-01T08:00:00+01:00", now, "Europe/Rome")).toBe("today");
    expect(relativeDay("2026-12-02", now, "Europe/Rome")).toBe("in 1 day");
    expect(relativeDay("2026-12-13", now, "Europe/Rome")).toBe("in 12 days");
    expect(relativeDay("2027-01-15", now, "Europe/Rome")).toBe("in 45 days");
    // Unreadable dates get no hint.
    expect(relativeDay("15/01/2026", now, "Europe/Rome")).toBeNull();
    expect(relativeDay("", now, "Europe/Rome")).toBeNull();
  });

  it("counts days in the assistant's time zone, across midnight", () => {
    // 23:30 UTC on 30 November is already 1 December in Rome.
    const now = new Date("2026-11-30T23:30:00Z");
    expect(relativeDay("2026-11-30", now, "Europe/Rome")).toBe("1 day ago");
    expect(relativeDay("2026-11-30", now, "UTC")).toBe("today");
    // A moment with an offset falls on its day in the time zone; a local time keeps its own day.
    expect(relativeDay("2026-11-30T23:15:00Z", now, "Europe/Rome")).toBe("today");
    expect(relativeDay("2026-11-30T23:15:00Z", now, "UTC")).toBe("today");
    expect(relativeDay("2026-12-01T00:30:00+01:00", now, "America/New_York")).toBe("today");
    expect(relativeDay("2026-11-30T23:15:00", now, "Europe/Rome")).toBe("1 day ago");
    expect(relativeDay("2026-12-01", now, "Not/AZone")).toBe("in 1 day");
  });

  it("puts the hints in the sources, never in the system prompt", () => {
    const now = { date: new Date("2026-12-01T10:00:00Z"), timeZone: "Europe/Rome" };
    const base = { documentId: "d", url: null, heading: null, content: "x" };
    const block = sourcesBlock(
      [
        { ...base, index: 1, title: "Old event", published: "2026-01-15", modified: "2026-12-01" },
        { ...base, index: 2, title: "Next event", published: "2026-12-13", modified: null },
        { ...base, index: 3, title: "Undated", published: null, modified: null },
      ],
      now,
    );
    expect(block).toContain('<source index="1" title="Old event" published="2026-01-15" published_when="320 days ago" updated="2026-12-01" updated_when="today">');
    expect(block).toContain('<source index="2" title="Next event" published="2026-12-13" published_when="in 12 days">');
    expect(block).toContain('<source index="3" title="Undated">');
    // Without a clock (tool results built before this change), no hint.
    expect(sourcesBlock([{ ...base, index: 1, title: "T", published: "2026-01-15", modified: null }])).not.toContain("_when");
    const system = buildSystemPrompt({ assistantName: "A", instructions: "", groundedOnly: true });
    expect(system).toContain("published_when");
    expect(system).toContain("not upcoming");
    // The system prompt has no date of its own, so it stays cacheable.
    expect(system).not.toContain("2026-");
  });

  it("validates the assistant time zone and the widget look", () => {
    expect(AnswerStyle.parse({})).toEqual({ tone: "neutral", length: "medium", timeZone: null, quotesMinRelevance: null });
    expect(AnswerStyle.safeParse({ timeZone: "Mars/Olympus" }).success).toBe(false);
    // UTC offsets are refused everywhere: the database reads "+02:00" with the opposite sign of JavaScript.
    for (const tz of ["+02:00", "-0500", "+05", " +01:00"]) {
      expect(isTimeZone(tz), tz).toBe(false);
      expect(validTimeZone(tz), tz).toBe(false);
    }
    for (const tz of ["UTC", "Europe/Rome", "America/New_York", "Etc/GMT+2"]) expect(validTimeZone(tz), tz).toBe(true);
    expect(AnswerStyle.safeParse({ timeZone: "+02:00" }).error?.issues[0]?.message).toMatch(/IANA time zone such as Europe\/Rome, or UTC/);
    // An offset saved by an older release drops only the time zone, not the rest of the style.
    expect(styleOf({ style: { tone: "formal", length: "short", timeZone: "+02:00" } })).toEqual({ tone: "formal", length: "short", timeZone: null, quotesMinRelevance: null });
    const w = WidgetInput.parse({ assistantId: "ast_1", name: "W" });
    expect(w.theme).toMatchObject({ icon: "chat", iconUrl: null, launcherLabel: null });
    expect(WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: { iconUrl: "javascript:alert(1)" } }).success).toBe(false);
    expect(WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: { icon: "rocket" } }).success).toBe(false);
  });
});
