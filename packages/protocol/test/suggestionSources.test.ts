import { describe, expect, it } from "vitest";
import {
  AssistantInput,
  AssistantPatch,
  KnowledgeSourceInput,
  KnowledgeSourcePatch,
  SuggestionFeedConfig,
  SuggestionFeedTestInput,
  SuggestionItemPatch,
  SuggestionStatus,
  VerifiedAnswer,
} from "../src/index.js";

describe("suggested questions from a feed and from verified answers (1.0.43)", () => {
  it("reads a content_feed feed with no settings, and any JSON list with its own", () => {
    expect(SuggestionFeedConfig.parse({})).toEqual({
      itemsPath: "items",
      fields: { text: "title", language: "lang", rank: "data.rank", url: "data.target.url", id: "id" },
      pagination: { type: "nextUrl", nextPath: "next" },
    });
    const own = SuggestionFeedConfig.parse({ itemsPath: "", fields: { text: "label", rank: "" }, language: "it", pagination: { type: "none" } });
    expect(own).toMatchObject({ itemsPath: "", fields: { text: "label", rank: "", language: "lang" }, language: "it", pagination: { type: "none" } });
    // A text field is needed; paths are dotted paths, a language is a code.
    expect(SuggestionFeedConfig.safeParse({ fields: { text: "" } }).success).toBe(false);
    expect(SuggestionFeedConfig.safeParse({ fields: { text: "a b" } }).success).toBe(false);
    expect(SuggestionFeedConfig.safeParse({ language: "Italian" }).success).toBe(false);
  });

  it("takes a suggestions source with an address, its settings in feed", () => {
    const s = KnowledgeSourceInput.parse({ name: "Most searched", type: "suggestions", url: "https://www.example.com/feed" });
    expect(s).toMatchObject({ type: "suggestions" });
    expect(s.feed).toBeUndefined();
    expect(KnowledgeSourceInput.safeParse({ name: "Most searched", type: "suggestions" }).success).toBe(false);
    expect(KnowledgeSourcePatch.parse({ feed: { itemsPath: "data" } }).feed?.fields.text).toBe("title");
    expect(SuggestionFeedTestInput.safeParse({ url: "https://www.example.com/feed", feed: {} }).success).toBe(true);
  });

  it("keeps an assistant's suggestion sources off unless set, and replaces them as a whole", () => {
    expect(AssistantInput.parse({ name: "A" }).suggestionSources).toEqual({ feedSourceId: null, verifiedAnswers: false });
    expect(AssistantPatch.parse({}).suggestionSources).toBeUndefined();
    expect(AssistantPatch.parse({ suggestionSources: { verifiedAnswers: true } }).suggestionSources).toEqual({ feedSourceId: null, verifiedAnswers: true });
  });

  it("marks feed and verified-answer items, which a person may hide", () => {
    const item = { text: "Renew an identity card", origin: "feed", answered: true, quotesReady: false, shown: { model: true, quotes: false }, itemId: "sgi_1", hidden: false };
    expect(SuggestionStatus.parse(item)).toMatchObject({ origin: "feed", itemId: "sgi_1" });
    expect(SuggestionStatus.safeParse({ ...item, origin: "search" }).success).toBe(false);
    expect(SuggestionItemPatch.safeParse({}).success).toBe(false);
  });

  it("reads a verified answer from an older server, which does not say whose words its question is", () => {
    const answer = { id: "va_1", sourceId: "src_1", question: "Q", answer: "A", documentId: null, updatedBy: null, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" };
    expect(VerifiedAnswer.parse(answer).questionFromVisitor).toBe(false);
    expect(VerifiedAnswer.parse({ ...answer, questionFromVisitor: true }).questionFromVisitor).toBe(true);
  });
});
