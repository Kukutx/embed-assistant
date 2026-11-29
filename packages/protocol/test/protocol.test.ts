import { describe, expect, it } from "vitest";
import { AssistantInput, AssistantPatch, CreateRunRequest, CreateSessionRequest, RunEvent, WidgetInput, WidgetPatch, isTerminalEvent } from "../src/index.js";

describe("protocol", () => {
  it("validates run requests", () => {
    expect(CreateRunRequest.parse({ content: "  hi  " }).content).toBe("hi");
    expect(CreateRunRequest.safeParse({ content: "" }).success).toBe(false);
    expect(CreateRunRequest.safeParse({ content: "x".repeat(4001) }).success).toBe(false);
    expect(CreateRunRequest.safeParse({ content: "x", context: { attributes: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, "v"])) } }).success).toBe(false);
  });

  it("requires anonymous ids with enough entropy", () => {
    expect(CreateSessionRequest.safeParse({ widgetId: "wgt_1", anonymousId: "short" }).success).toBe(false);
    expect(CreateSessionRequest.safeParse({ widgetId: "wgt_1", anonymousId: "a".repeat(22) }).success).toBe(true);
  });

  it("applies defaults on create but never on patch", () => {
    expect(AssistantInput.parse({ name: "A" })).toMatchObject({ modelAlias: "standard", groundedOnly: true, sourceIds: [] });
    expect(AssistantPatch.parse({ name: "B" })).toEqual({ name: "B" });
    expect(WidgetPatch.parse({ name: "W" })).toEqual({ name: "W" });
  });

  it("accepts start-screen links and a notice, only with web addresses", () => {
    const theme = (extra: object) => WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: extra });
    const ok = theme({ notice: "Offices closed on 8 December", noticeUrl: "https://example.com/news", links: [{ label: "Help center", url: "https://help.example.com" }] });
    expect(ok.success && ok.data.theme.links).toEqual([{ label: "Help center", url: "https://help.example.com", description: null }]);
    expect(WidgetInput.parse({ assistantId: "ast_1", name: "W" }).theme).toMatchObject({ notice: null, noticeUrl: null, links: [] });
    expect(theme({ links: [{ label: "x", url: "javascript:alert(1)" }] }).success).toBe(false);
    expect(theme({ noticeUrl: "data:text/html,hi" }).success).toBe(false);
    expect(theme({ links: [{ label: "x", url: "https://#status" }] }).success).toBe(false);
    expect(theme({ noticeUrl: "http://exa mple.com" }).success).toBe(false);
    expect(theme({ noticeUrl: "https://status.example.com/incident?id=1#now" }).success).toBe(true);
    // One-line texts keep no line breaks, so what the console shows in a single-line field is what is stored.
    const multi = theme({ notice: "Closed\non Monday", teaser: " Ask\r\n me ", links: [{ label: "Help\nSupport", url: "https://h.example", description: "A\n\nB" }] });
    expect(multi.success && multi.data.theme).toMatchObject({ notice: "Closed on Monday", teaser: "Ask me", links: [{ label: "Help Support", description: "A B" }] });
    expect(theme({ links: Array.from({ length: 7 }, (_, i) => ({ label: `L${i}`, url: "https://x.example" })) }).success).toBe(false);
  });

  it("parses events and knows terminal types", () => {
    const e = RunEvent.parse({ seq: 1, runId: "run_1", ts: "2026-01-01T00:00:00Z", type: "message.delta", data: { messageId: "msg_1", text: "hi" } });
    expect(e.type).toBe("message.delta");
    expect(isTerminalEvent("run.failed")).toBe(true);
    expect(isTerminalEvent("message.delta")).toBe(false);
  });
});
