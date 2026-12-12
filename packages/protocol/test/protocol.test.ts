import { describe, expect, it } from "vitest";
import {
  ackParts,
  Assistant,
  AssistantInput,
  AssistantPatch,
  AssistantPreviewInput,
  CapacityAlert,
  ConversationEvent,
  CreateRunRequest,
  CreateSessionRequest,
  ErrorCode,
  isTerminalEvent,
  isTimeZone,
  ModelConnectionInput,
  ModelConnectionPatch,
  ModelConnectionListQuery,
  Overview,
  PauseWidgetInput,
  PublicWidgetConfig,
  ReadinessConfirmInput,
  ReadinessQuery,
  ReadinessWithdrawInput,
  RunCancelReason,
  RunEvent,
  Widget,
  WidgetInput,
  WidgetPatch,
  isStorableText,
  isVisibleLine,
  normalizeOrigin,
  MAX_TEXT_LANGUAGES,
  textInLanguage,
  toStorableText,
  VisibleLine,
  Text,
  ApiKeyInput,
  VerifiedAnswerImport,
  AssistantTextVersion,
  WidgetTextVersion,
  baseLanguage,
  inLanguage,
  LAUNCHER_STYLES,
  LAUNCHER_SIZES,
} from "../src/index.js";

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

  it("takes an optional team name for the handoff, on one line", () => {
    const handoff = (extra: object) => AssistantPatch.safeParse({ handoff: { enabled: true, message: "A person will join.", url: null, label: null, ...extra } });
    const ok = handoff({ agentName: "  Ufficio Relazioni\ncon il Pubblico " });
    expect(ok.success && ok.data.handoff?.agentName).toBe("Ufficio Relazioni con il Pubblico");
    expect(handoff({}).success).toBe(true);
    expect(handoff({ agentName: null }).success).toBe(true);
    expect(handoff({ agentName: " \n " }).success).toBe(false);
    expect(handoff({ agentName: "x".repeat(81) }).success).toBe(false);
    expect(AssistantInput.parse({ name: "A" }).handoff.agentName).toBeUndefined();
  });

  it("refuses a blank handoff message and trims the one it takes (1.0.46)", () => {
    const handoff = (message: string) => AssistantPatch.safeParse({ handoff: { enabled: true, message, url: null, label: null } });
    for (const blank of ["", "   ", " \n\t "]) expect(handoff(blank).success, JSON.stringify(blank)).toBe(false);
    const ok = handoff("  Una persona le risponderà qui.\nOrari: 9-13.  ");
    expect(ok.success && ok.data.handoff?.message).toBe("Una persona le risponderà qui.\nOrari: 9-13.");
  });

  it("reads a text per language by the language of a locale, from own keys only", () => {
    const texts = { pt: "Li", en: " Read ", zh: " ", "de-AT": "Gelesen" };
    for (const locale of ["pt", "pt-BR", "PT_br", " pt "]) expect(textInLanguage(texts, locale), locale).toBe("Li");
    expect(textInLanguage(texts, "en-GB")).toBe("Read");
    // Blank, a region tag as a key, another language, nothing, or a key every object has: none.
    for (const locale of ["zh", "de-AT", "de", "", null, undefined, "constructor", "__proto__"]) expect(textInLanguage(texts, locale), String(locale)).toBeNull();
    expect(textInLanguage(undefined, "pt")).toBeNull();
  });

  it("keys the privacy acknowledgement's texts as the handoff message's: the language alone, lowercase, at most 30", () => {
    const texts = (t: Record<string, string>) =>
      WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: { privacyUrl: "https://x.example/privacy", privacyAck: { enabled: true, texts: t } } });
    for (const key of ["pt-BR", "it-IT", "ZH", "zh_CN", "chinese", "e", "", " en"]) expect(texts({ [key]: "Ho letto l'[informativa]" }).success, key).toBe(false);
    for (const key of ["pt", "fil"]) expect(texts({ [key]: "Ho letto l'[informativa]" }).success, key).toBe(true);
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`a${String.fromCharCode(97 + (i % 26))}${i < 26 ? "" : "x"}`, "Text"]));
    expect(MAX_TEXT_LANGUAGES).toBe(30);
    expect(texts(many(30)).success).toBe(true);
    expect(texts(many(31)).error?.issues[0]?.message).toBe("at most 30 languages");
  });

  it("takes the handoff message in other languages, by language code, within limits", () => {
    const handoff = (messages: unknown) => AssistantPatch.safeParse({ handoff: { enabled: true, message: "Un operatore ti risponderà.", url: null, label: null, messages } });
    const ok = handoff({ zh: "  工作人员会尽快回复你。 ", en: "A person will reply soon." });
    expect(ok.success && ok.data.handoff?.messages).toEqual({ zh: "工作人员会尽快回复你。", en: "A person will reply soon." });
    expect(handoff({}).success).toBe(true);
    // Omitted: an update keeps the saved ones (older clients send none).
    expect(AssistantPatch.parse({ handoff: { enabled: true, message: "x", url: null, label: null } }).handoff).not.toHaveProperty("messages");
    expect(AssistantInput.parse({ name: "A" }).handoff.messages).toBeUndefined();
    // The language alone, lowercase: no region, no names, no upper case.
    for (const key of ["pt-BR", "ZH", "zh_CN", "chinese", "e", "", " en"]) expect(handoff({ [key]: "Text" }).success, key).toBe(false);
    for (const key of ["pt", "fil"]) expect(handoff({ [key]: "Text" }).success, key).toBe(true);
    // A text: not blank, at most 1000 characters, like the main message.
    expect(handoff({ en: " \n " }).success).toBe(false);
    expect(handoff({ en: "x".repeat(1001) }).success).toBe(false);
    expect(handoff({ en: "x".repeat(1000) }).success).toBe(true);
    expect(handoff({ en: null }).success).toBe(false);
    expect(handoff(["en", "Text"]).success).toBe(false);
    // At most 30 languages.
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`a${String.fromCharCode(97 + (i % 26))}${i < 26 ? "" : "x"}`, "Text"]));
    expect(Object.keys(many(31))).toHaveLength(31);
    expect(handoff(many(30)).success).toBe(true);
    expect(handoff(many(31)).success).toBe(false);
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

  it("accepts the layout and start-screen fields, absent by default", () => {
    const theme = (extra: object) => WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: extra });
    const all = {
      zIndex: 0,
      zIndexOpen: 2147483647,
      offsetX: 24,
      offsetY: 96,
      subtitle: " Comune di\nEsempio ",
      intro: "Rispondo sui servizi online.",
      suggestionsTitle: "Domande frequenti",
      linksTitle: "Servizi online",
      privacyUrl: "https://www.comune.example.com/privacy",
      feedbackStyle: "text",
      messageMeta: "name-time",
      sections: true,
      links: [{ label: "Anagrafe", url: "https://www.comune.example.com/anagrafe", icon: "user" }],
    };
    const ok = theme(all);
    expect(ok.success && ok.data.theme).toMatchObject({ ...all, subtitle: "Comune di Esempio", links: [{ label: "Anagrafe", icon: "user", description: null }] });
    // Absent means "the preset's default": nothing is stored for fields the console does not send.
    const plain = WidgetInput.parse({ assistantId: "ast_1", name: "W" });
    for (const k of ["zIndex", "zIndexOpen", "offsetX", "subtitle", "feedbackStyle", "sections"]) expect(plain.theme).not.toHaveProperty(k);
    expect(plain.features).not.toHaveProperty("storage");
    expect(theme({ zIndex: null, offsetY: null, privacyUrl: null }).success).toBe(true);
    expect(theme({ zIndex: -1 }).success).toBe(false);
    expect(theme({ zIndex: 2147483648 }).success).toBe(false);
    expect(theme({ zIndexOpen: null }).success).toBe(true);
    expect(theme({ zIndexOpen: -1 }).success).toBe(false);
    expect(theme({ zIndexOpen: 2147483648 }).success).toBe(false);
    expect(theme({ zIndexOpen: 1.5 }).success).toBe(false);
    expect(theme({ offsetX: 401 }).success).toBe(false);
    expect(theme({ offsetY: 1.5 }).success).toBe(false);
    expect(theme({ subtitle: "x".repeat(81) }).success).toBe(false);
    expect(theme({ intro: "x".repeat(301) }).success).toBe(false);
    expect(theme({ suggestionsTitle: "x".repeat(61) }).success).toBe(false);
    expect(theme({ privacyUrl: "javascript:alert(1)" }).success).toBe(false);
    expect(theme({ feedbackStyle: "emoji" }).success).toBe(false);
    expect(theme({ messageMeta: "time" }).success).toBe(false);
    expect(theme({ links: [{ label: "x", url: "https://x.example", icon: "rocket" }] }).success).toBe(false);
    const features = (storage: unknown) => WidgetInput.safeParse({ assistantId: "ast_1", name: "W", features: { storage } });
    expect(features("session").success && features("session").data?.features.storage).toBe("session");
    expect(features("cookie").success).toBe(false);
  });

  it("saves the organization logo as icon, which the public config never carries", () => {
    const theme = (extra: object) => WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: extra });
    expect(theme({ icon: "brand" }).data?.theme).toMatchObject({ icon: "brand", iconUrl: null });
    expect(theme({ icon: "logo" }).success).toBe(false);
    // Older widgets: no icon (= chat) or a built-in one, unchanged.
    expect(WidgetInput.parse({ assistantId: "ast_1", name: "W" }).theme.icon).toBe("chat");
    expect(theme({ icon: "help", iconUrl: "https://cdn.example.org/logo.png" }).data?.theme).toMatchObject({ icon: "help", iconUrl: "https://cdn.example.org/logo.png" });
    // Visitors get a built-in icon plus the logo's address in iconUrl.
    const publicTheme = PublicWidgetConfig.shape.theme;
    expect(publicTheme.safeParse({ icon: "chat", iconUrl: "https://assistant.example.org/v1/widgets/wgt_1/logo?v=abc" }).success).toBe(true);
    expect(publicTheme.safeParse({ icon: "brand" }).success).toBe(false);
  });

  it("validates the access mode, open to everyone by default", () => {
    const widget = (extra: object) => WidgetInput.safeParse({ assistantId: "ast_1", name: "W", ...extra });
    expect(WidgetInput.parse({ assistantId: "ast_1", name: "W" })).toMatchObject({ access: "everyone", signInUrl: null, signInMessage: null });
    const ok = widget({ access: "signed-in", signInUrl: " https://www.comune.example.com/accedi ", signInMessage: "Accedi con SPID\no CIE." });
    expect(ok.success && ok.data).toMatchObject({ access: "signed-in", signInUrl: "https://www.comune.example.com/accedi", signInMessage: "Accedi con SPID o CIE." });
    expect(widget({ access: "staff" }).success).toBe(false);
    expect(widget({ signInUrl: "javascript:alert(1)" }).success).toBe(false);
    expect(widget({ signInUrl: "/login" }).success).toBe(false);
    expect(widget({ signInMessage: "x".repeat(201) }).success).toBe(false);
    // A patch that leaves the mode out keeps the saved one.
    expect(WidgetPatch.parse({ name: "W" })).not.toHaveProperty("access");
    expect(WidgetPatch.parse({ access: "signed-in" })).toEqual({ access: "signed-in" });
    expect(ErrorCode.SignInRequired).toBe("sign_in_required");
    expect(PublicWidgetConfig.shape.access.safeParse(undefined).success).toBe(true);
  });

  it("says how a request for a person ended, absent from older servers", () => {
    const updated = (conversation: object) =>
      ConversationEvent.safeParse({ id: 1, conversationId: "conv_1", ts: "2026-01-01T00:00:00Z", type: "conversation.updated", data: { conversation: { id: "conv_1", title: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...conversation } } });
    expect(updated({ mode: "assistant", handoffEnded: "resolved" }).success).toBe(true);
    expect(updated({ mode: "assistant", handoffEnded: "released" }).success).toBe(true);
    expect(updated({ handoffEnded: null }).success).toBe(true);
    expect(updated({}).success).toBe(true);
    expect(updated({ handoffEnded: "closed" }).success).toBe(false);
  });

  it("takes IANA time zones only, never UTC offsets", () => {
    for (const tz of ["UTC", "Europe/Rome", "America/New_York", "Etc/GMT+2"]) expect(isTimeZone(tz), tz).toBe(true);
    for (const tz of ["+02:00", "-0500", "+05", "Mars/Olympus", ""]) expect(isTimeZone(tz), tz).toBe(false);
    const style = AssistantPatch.safeParse({ style: { timeZone: "+02:00" } });
    expect(style.success).toBe(false);
    expect(style.error?.issues[0]?.message).toContain("IANA time zone such as Europe/Rome, or UTC");
  });

  it("leaves out a quotes floor an update does not send, so the saved one stays (older clients)", () => {
    const older = { tone: "formal", length: "short", timeZone: null } as const;
    expect(AssistantPatch.parse({ style: older }).style).toEqual(older);
    expect(AssistantPatch.parse({ style: { ...older, quotesMinRelevance: null } }).style).toEqual({ ...older, quotesMinRelevance: null });
    expect(AssistantPreviewInput.parse({ question: "q", draft: { style: older } }).draft.style).toEqual(older);
    expect(AssistantInput.parse({ name: "A", style: older }).style.quotesMinRelevance).toBeNull();
    expect(AssistantPatch.safeParse({ style: { quotesMinRelevance: 1.5 } }).success).toBe(false);
  });

  it("parses events and knows terminal types", () => {
    const e = RunEvent.parse({ seq: 1, runId: "run_1", ts: "2026-01-01T00:00:00Z", type: "message.delta", data: { messageId: "msg_1", text: "hi" } });
    expect(e.type).toBe("message.delta");
    expect(isTerminalEvent("run.failed")).toBe(true);
    expect(isTerminalEvent("message.delta")).toBe(false);
  });

  it("takes optional model prices, never negative", () => {
    const base = { name: "M", provider: "openai-compatible", baseUrl: "https://api.example.com/v1", model: "m" };
    expect(ModelConnectionInput.parse(base)).toMatchObject({ inputPricePerMillion: null, outputPricePerMillion: null });
    expect(ModelConnectionInput.parse({ ...base, inputPricePerMillion: 0.25, outputPricePerMillion: 2 })).toMatchObject({ inputPricePerMillion: 0.25, outputPricePerMillion: 2 });
    expect(ModelConnectionInput.safeParse({ ...base, inputPricePerMillion: -1 }).success).toBe(false);
    expect(ModelConnectionPatch.parse({ outputPricePerMillion: null })).toEqual({ outputPricePerMillion: null });
    expect(ModelConnectionPatch.parse({ name: "N" })).toEqual({ name: "N" });
  });

  it("knows the capacity alert codes", () => {
    const alert = { code: "budget_used_up", severity: "critical", params: { widget: "Site", used: 10, runsOutAt: null }, target: { type: "widget", id: "wgt_1", name: "Site" } };
    expect(CapacityAlert.parse(alert).code).toBe("budget_used_up");
    expect(CapacityAlert.safeParse({ ...alert, code: "something_else" }).success).toBe(false);
    expect(CapacityAlert.safeParse({ ...alert, params: { list: [1] } }).success).toBe(false);
  });

  it("takes a readiness confirmation of what was shown (its fingerprint and revision), with a note of at most 500 characters, and a viewer's time zone", () => {
    const fp = "a".repeat(64);
    expect(ReadinessConfirmInput.parse({ check: "privacy_review", fingerprint: fp, revision: 0 })).toEqual({ check: "privacy_review", note: null, fingerprint: fp, revision: 0 });
    expect(ReadinessConfirmInput.parse({ check: "privacy_review", note: ` ${"x".repeat(500)} `, fingerprint: fp, revision: 3 }).note).toHaveLength(500);
    expect(ReadinessConfirmInput.safeParse({ check: "privacy_review", note: "x".repeat(501), fingerprint: fp, revision: 0 }).success).toBe(false);
    expect(ReadinessConfirmInput.safeParse({ check: "Privacy Review", fingerprint: fp, revision: 0 }).success).toBe(false);
    // Without what the person was shown, nothing is confirmed or withdrawn.
    expect(ReadinessConfirmInput.safeParse({ check: "privacy_review" }).success).toBe(false);
    expect(ReadinessConfirmInput.safeParse({ check: "privacy_review", fingerprint: "", revision: 0 }).success).toBe(false);
    expect(ReadinessConfirmInput.safeParse({ check: "privacy_review", fingerprint: fp }).success).toBe(false);
    for (const revision of [-1, 1.5, 2 ** 31]) expect(ReadinessConfirmInput.safeParse({ check: "privacy_review", fingerprint: fp, revision }).success, String(revision)).toBe(false);
    expect(ReadinessWithdrawInput.parse({ check: "privacy_review", revision: 2 })).toEqual({ check: "privacy_review", revision: 2 });
    expect(ReadinessWithdrawInput.safeParse({ check: "privacy_review" }).success).toBe(false);
    expect(ReadinessQuery.parse({ tz: "Europe/Rome" })).toEqual({ tz: "Europe/Rome" });
    expect(ModelConnectionListQuery.safeParse({ tz: "x".repeat(65) }).success).toBe(false);
  });
});

describe("text rules", () => {
  it("refuses text no database stores: NUL and unpaired surrogates", () => {
    expect(isStorableText("ok \ud83d\ude00")).toBe(true);
    for (const bad of ["a\u0000b", "\ud83d", "x\ude00", "\ude00\ud83d"]) expect(isStorableText(bad), JSON.stringify(bad)).toBe(false);
    expect(toStorableText("a\u0000b\ud83dc\ude00\ud83d\ude00")).toBe("ab\ufffdc\ufffd\ud83d\ude00");
    const r = Text().safeParse("a\u0000");
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]).toMatchObject({ code: "custom", params: { reason: "text_unstorable" } });
    expect(CreateRunRequest.safeParse({ content: "hi\ud800" }).success).toBe(false);
  });

  it("keeps names visible and on one line", () => {
    expect(VisibleLine().parse("  Maria \n Rossi ")).toBe("Maria Rossi");
    expect(isVisibleLine("\u0645\u0631\u062d\u0628\u0627")).toBe(true);
    // Joiners stay (emoji, Indic scripts); direction overrides and zero-width spaces do not.
    expect(isVisibleLine("\ud83d\udc69\u200d\ud83d\udcbb")).toBe(true);
    for (const bad of ["abc\u202edcba", "\u200b", "a\u0007", "\u2066x"]) expect(isVisibleLine(bad), JSON.stringify(bad)).toBe(false);
    expect(ApiKeyInput.safeParse({ name: "\u200b\u200b", scopes: ["admin"] }).success).toBe(false);
    const r = ApiKeyInput.safeParse({ name: "x\u202e", scopes: ["admin"] });
    expect(r.error?.issues[0]).toMatchObject({ params: { reason: "text_not_visible" } });
  });

  it("normalizes origins and takes one wildcard shape", () => {
    expect(normalizeOrigin(" HTTPS://WWW.Example.COM:443/ ")).toBe("https://www.example.com");
    expect(normalizeOrigin("http://localhost:8080")).toBe("http://localhost:8080");
    expect(normalizeOrigin("https://example.com/path")).toBe("https://example.com/path");
    const origins = (list: string[]) => WidgetPatch.safeParse({ allowedOrigins: list });
    expect(WidgetPatch.parse({ allowedOrigins: ["https://Example.com/"] }).allowedOrigins).toEqual(["https://example.com"]);
    expect(origins(["*"]).success).toBe(true);
    expect(origins(["https://*.Example.com:443/"]).data?.allowedOrigins).toEqual(["https://*.example.com"]);
    expect(origins(["http://*.example.com:8080"]).data?.allowedOrigins).toEqual(["http://*.example.com:8080"]);
    expect(origins(["example.com"]).error?.issues).toMatchObject([{ params: { reason: "origin_format" } }]);
    for (const bad of ["*.example.com", "https://*", "https://*.com", "https://*.0.0.1", "https://a.*.example.com", "https://*.*.example.com", "https://*example.com", "https://*.example.com/path"]) {
      expect(origins([bad]).error?.issues, bad).toMatchObject([{ params: { reason: "origin_wildcard" } }]);
    }
  });

  it("takes time zone names, never offsets", () => {
    expect(isTimeZone("Europe/Rome")).toBe(true);
    expect(isTimeZone("UTC")).toBe(true);
    for (const tz of ["+02:00", "-05:00", "\u221205:00", "Not/AZone"]) expect(isTimeZone(tz), tz).toBe(false);
    const r = AssistantPatch.safeParse({ style: { timeZone: "+02:00" } });
    expect(r.error?.issues[0]).toMatchObject({ params: { reason: "time_zone" } });
  });

  it("privacy acknowledgement: links open web pages only, and addresses keep their parentheses", () => {
    const NOTICE = "https://www.comune.example.com/privacy_(gdpr)";
    const theme = (extra: object) => WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: { privacyUrl: "https://www.comune.example.com/privacy", ...extra } });
    const texts = (it: string) => theme({ privacyAck: { enabled: true, texts: { it } } });
    // An address with parentheses in pairs is one link, as the 428's markdown writes it.
    expect(ackParts(`Ho letto l'[informativa privacy](${NOTICE})`)).toEqual([
      { text: "Ho letto l'", link: false, url: null },
      { text: "informativa privacy", link: true, url: NOTICE },
    ]);
    expect(ackParts("[a](https://x.example/a_(b)_(c)) e [d](HTTPS://x.example/d)")).toEqual([
      { text: "a", link: true, url: "https://x.example/a_(b)_(c)" },
      { text: " e ", link: false, url: null },
      { text: "d", link: true, url: "HTTPS://x.example/d" },
    ]);
    expect(theme({ privacyUrl: NOTICE, privacyAck: { enabled: true } }).success).toBe(true);
    // Switched on without the notice address: the address is marked, with a reason the console says in words.
    expect(theme({ privacyUrl: null, privacyAck: { enabled: true } }).error?.issues).toMatchObject([{ path: ["theme", "privacyUrl"], params: { reason: "privacy_url_needed" } }]);
    expect(theme({ privacyUrl: null, privacyAck: { enabled: false } }).success).toBe(true);
    expect(texts(`Ho letto l'[informativa](${NOTICE}) e le [condizioni](https://x.example/t_(1)).`).success).toBe(true);
    expect(texts("Ho letto l'[informativa] (art. 13)").success).toBe(true);
    // Any other link target is refused with a reason the console says in words.
    for (const bad of ["[informativa](javascript:alert(1))", "[informativa](mailto:dpo@example.com)", "[informativa](//x.example)", "[informativa](https://x.example/a b)", "[informativa](https://)"]) {
      expect(texts(bad).error?.issues, bad).toMatchObject([{ path: ["theme", "privacyAck", "texts", "it"], params: { reason: "web_url" } }]);
    }
    expect(theme({ privacyUrl: "javascript:alert(1)" }).error?.issues).toMatchObject([{ path: ["theme", "privacyUrl"], params: { reason: "web_url" } }]);
    expect(theme({ privacyUrl: "ftp://x.example/privacy" }).error?.issues).toMatchObject([{ params: { reason: "web_url" } }]);
    // A notice address the acknowledgement cannot link whole: refused while the acknowledgement is on.
    for (const odd of ["https://x.example/a)b", "https://x.example/a(b"]) {
      expect(theme({ privacyUrl: odd }).success, odd).toBe(true);
      expect(theme({ privacyUrl: odd, privacyAck: { enabled: true } }).error?.issues, odd).toMatchObject([{ path: ["theme", "privacyUrl"], params: { reason: "url_parentheses" } }]);
    }
  });

  it("knows the 1.0.42 error codes and import fields", () => {
    expect(ErrorCode).toMatchObject({ FileEmpty: "file_empty", FileUnreadable: "file_unreadable", FileType: "file_type", FileTooLarge: "file_too_large", StorageFull: "storage_full", FilesUnavailable: "files_unavailable", InvalidKey: "invalid_key", FileBinary: "file_binary" });
    expect(VerifiedAnswerImport.parse({ items: [{ question: "q", answer: "a", line: 3 }], firstLine: 2 })).toEqual({ items: [{ question: "q", answer: "a", line: 3 }], firstLine: 2 });
  });
});

describe("texts per language (1.0.43)", () => {
  it("reads a locale's language: the language alone, lowercase", () => {
    for (const [locale, code] of [["pt-BR", "pt"], ["PT_br", "pt"], [" zh-Hans-CN ", "zh"], ["fil", "fil"], ["it", "it"]] as const) expect(baseLanguage(locale), locale).toBe(code);
    for (const locale of ["", " ", null, undefined, "english", "e", "1a"]) expect(baseLanguage(locale), String(locale)).toBeNull();
    expect(inLanguage({ pt: { greeting: "Olá" } }, "pt-PT")).toEqual({ greeting: "Olá" });
    for (const locale of ["constructor", "__proto__", "en"]) expect(inLanguage({ pt: { greeting: "Olá" } }, locale), locale).toBeNull();
  });

  it("keys versions as every text per language, with a reason for each refusal", () => {
    const assistant = (texts: unknown) => AssistantPatch.safeParse({ texts });
    expect(assistant({ en: { greeting: " Hello ", suggestions: [" Hours? "] } }).data?.texts).toEqual({ en: { greeting: "Hello", suggestions: ["Hours?"] } });
    const region = assistant({ "pt-BR": { greeting: "Olá" } });
    expect(region.error?.issues[0]).toMatchObject({ code: "invalid_key", path: ["texts", "pt-BR"] });
    expect(JSON.stringify(region.error?.issues[0])).toContain("language_code");
    const many = Object.fromEntries(Array.from({ length: MAX_TEXT_LANGUAGES + 1 }, (_, i) => [`a${String.fromCharCode(97 + (i % 26))}${i < 26 ? "" : "x"}`, { greeting: "x" }]));
    expect(assistant(many).error?.issues[0]).toMatchObject({ message: "at most 30 languages", params: { reason: "languages_max" } });
    expect(AssistantPatch.safeParse({ mainLanguage: "it-IT" }).error?.issues[0]).toMatchObject({ path: ["mainLanguage"], params: { reason: "language_code" } });
    // Defaults: none, and no language named.
    expect(AssistantInput.parse({ name: "A" })).toMatchObject({ texts: {}, mainLanguage: null });
    expect(AssistantPatch.parse({})).not.toHaveProperty("texts");
  });

  it("gives each field of a version the limits of its main field", () => {
    expect(AssistantTextVersion.safeParse({ greeting: "x".repeat(501) }).success).toBe(false);
    expect(AssistantTextVersion.safeParse({ suggestions: Array(7).fill("q") }).success).toBe(false);
    expect(AssistantTextVersion.safeParse({ teamName: "\u202eTeam" }).success).toBe(false);
    expect(AssistantTextVersion.safeParse({ greeting: "  " }).success).toBe(false);
    expect(WidgetTextVersion.safeParse({ noticeUrl: "javascript:alert(1)" }).success).toBe(false);
    expect(WidgetTextVersion.safeParse({ links: Array(7).fill({ label: "a", url: "https://example.com" }) }).success).toBe(false);
    expect(WidgetTextVersion.parse({ subtitle: " Two\n lines " })).toEqual({ subtitle: "Two lines" });
    expect(WidgetInput.parse({ assistantId: "ast_1", name: "W" }).texts).toEqual({});
  });

  it("refuses a version's notice address the acknowledgement cannot link whole", () => {
    for (const odd of ["https://x.example/a)b", "https://x.example/privacy_(it"]) {
      expect(WidgetTextVersion.safeParse({ privacyUrl: odd }).error?.issues, odd).toMatchObject([{ params: { reason: "url_parentheses" } }]);
      expect(WidgetPatch.safeParse({ texts: { it: { privacyUrl: odd } } }).error?.issues, odd).toMatchObject([{ path: ["texts", "it", "privacyUrl"], params: { reason: "url_parentheses" } }]);
    }
    expect(WidgetTextVersion.parse({ privacyUrl: "https://x.example/privacy_(gdpr)" })).toEqual({ privacyUrl: "https://x.example/privacy_(gdpr)" });
  });

  it("saves a regional widget language as its language alone", () => {
    expect(WidgetInput.parse({ assistantId: "ast_1", name: "W", defaultLocale: "pt-BR" }).defaultLocale).toBe("pt");
    expect(WidgetPatch.parse({ defaultLocale: "zh_Hans_CN" }).defaultLocale).toBe("zh");
    expect(WidgetPatch.parse({ defaultLocale: null }).defaultLocale).toBeNull();
  });

  it("reads an assistant and a widget from an older server, which sends no texts and no main language", () => {
    expect(Assistant.shape.texts.parse(undefined)).toEqual({});
    expect(Assistant.shape.mainLanguage.parse(undefined)).toBeNull();
    expect(Assistant.shape.suggestionSources.parse(undefined)).toEqual({ feedSourceId: null, verifiedAnswers: false });
    expect(Widget.shape.texts.parse(undefined)).toEqual({});
    // Sent, they are read as before.
    expect(Assistant.shape.mainLanguage.parse("it")).toBe("it");
    expect(Widget.shape.texts.parse({ en: { subtitle: "Help" } })).toEqual({ en: { subtitle: "Help" } });
  });

  it("reads a public config without the new fields (an older server)", () => {
    const old = { widgetId: "wgt_1", assistant: { name: "A", greeting: "Hi", suggestions: [], placeholder: null, disclaimer: null }, theme: {}, defaultLocale: null, features: { feedback: true, sources: true, history: true }, protocolVersion: "1" };
    expect(PublicWidgetConfig.parse(old)).not.toHaveProperty("texts");
    const now = { ...old, mainLocale: "it", texts: { en: { greeting: "Hello", links: [{ label: "A", url: "https://example.com", description: null }] } }, languages: { it: { name: "Italiano" }, en: { name: "English" } } };
    expect(PublicWidgetConfig.parse(now)).toMatchObject({ mainLocale: "it", texts: { en: { greeting: "Hello" } } });
  });
});

describe("pausing a widget (1.0.45)", () => {
  const config = { widgetId: "wgt_1", assistant: { name: "A", greeting: "Hi", suggestions: [], placeholder: null, disclaimer: null }, theme: {}, defaultLocale: null, features: { feedback: true, sources: true, history: true }, protocolVersion: "1" };

  it("reads a public config with and without the pause (an older server sends none)", () => {
    expect(PublicWidgetConfig.parse(config).paused).toBeUndefined();
    expect(PublicWidgetConfig.parse({ ...config, paused: null }).paused).toBeNull();
    expect(PublicWidgetConfig.parse({ ...config, paused: { mode: "hide" } }).paused).toEqual({ mode: "hide" });
    expect(PublicWidgetConfig.parse({ ...config, paused: { mode: "notice" } }).paused).toEqual({ mode: "notice" });
  });

  it("reads a widget and an overview from an older server as not paused", () => {
    expect(Widget.shape.paused.parse(undefined)).toBeNull();
    const paused = { at: "2026-12-08T10:00:00.000Z", by: "Ada", mode: "notice" };
    expect(Widget.shape.paused.parse(paused)).toEqual(paused);
    expect(Widget.shape.paused.safeParse({ ...paused, mode: "off" }).success).toBe(false);
    const attention = Overview.shape.attention;
    const older = { waitingHandoffs: 0, knowledgeGaps: 0, downvoted: 0, failedAnswers: 0, failedSources: [], failedMcpServers: [], expiringModels: [] };
    expect(attention.safeParse(older).success, JSON.stringify(attention.safeParse(older).error?.issues)).toBe(true);
    expect(attention.parse(older).pausedWidgets).toBeUndefined();
  });

  it("reads a run stopped by a pause, and one stopped without a reason (the visitor, a person, an older server)", () => {
    const at = { seq: 3, runId: "run_1", ts: "2026-12-08T10:00:00Z", type: "run.cancelled" } as const;
    const paused = RunEvent.parse({ ...at, data: { reason: RunCancelReason.WidgetPaused, message: "The assistant is paused for now." } });
    expect(paused.type === "run.cancelled" && paused.data).toEqual({ reason: "widget_paused", message: "The assistant is paused for now." });
    const plain = RunEvent.parse({ ...at, data: {} });
    expect(plain.type === "run.cancelled" && plain.data).toEqual({});
  });

  it("needs a mode to pause, and names the refusal", () => {
    expect(PauseWidgetInput.safeParse({}).success).toBe(false);
    expect(PauseWidgetInput.safeParse({ mode: "off" }).success).toBe(false);
    expect(PauseWidgetInput.parse({ mode: "hide" })).toEqual({ mode: "hide" });
    expect(ErrorCode.WidgetPaused).toBe("widget_paused");
  });
});

describe("button styles and moving hints (1.0.47)", () => {
  const theme = (extra: object) => WidgetInput.safeParse({ assistantId: "ast_1", name: "W", theme: extra });
  const config = { widgetId: "wgt_1", assistant: { name: "A", greeting: "Hi", suggestions: [], placeholder: null, disclaimer: null }, theme: {}, defaultLocale: null, features: { feedback: true, sources: true, history: true }, protocolVersion: "1" };

  it("accepts each style, size and hint mode, and keeps them as sent", () => {
    for (const launcherStyle of LAUNCHER_STYLES) expect(theme({ launcherStyle }).data?.theme.launcherStyle).toBe(launcherStyle);
    for (const launcherSize of LAUNCHER_SIZES) expect(theme({ launcherSize }).data?.theme.launcherSize).toBe(launcherSize);
    const all = { launcherStyle: "avatar-capsule", launcherSize: 64, teaserMode: "rotate", teaserOnHover: true, iconUrl: "https://cdn.example.org/still.png", iconUrlAnimated: "https://cdn.example.org/moving.webp" };
    expect(theme(all).data?.theme).toMatchObject(all);
    expect(theme({ teaserMode: "once", teaserOnHover: false, iconUrlAnimated: null }).data?.theme).toMatchObject({ teaserMode: "once", teaserOnHover: false, iconUrlAnimated: null });
    expect(WidgetPatch.parse({ theme: all }).theme).toMatchObject(all);
  });

  it("refuses what is not one of them", () => {
    expect(theme({ launcherStyle: "neon" }).success).toBe(false);
    expect(theme({ launcherSize: 60 }).success).toBe(false);
    expect(theme({ launcherSize: "64" }).success).toBe(false);
    expect(theme({ teaserMode: "loop" }).success).toBe(false);
    expect(theme({ teaserOnHover: "yes" }).success).toBe(false);
    expect(theme({ iconUrlAnimated: "http://cdn.example.org/moving.webp" }).success).toBe(false);
    expect(theme({ iconUrlAnimated: "javascript:alert(1)" }).success).toBe(false);
    expect(theme({ iconUrlAnimated: `https://cdn.example.org/${"x".repeat(2048)}` }).success).toBe(false);
  });

  it("stores nothing for a widget that sets none of them, and reads a public config without them", () => {
    const plain = WidgetInput.parse({ assistantId: "ast_1", name: "W" });
    const read = PublicWidgetConfig.parse(config).theme;
    for (const k of ["launcherStyle", "launcherSize", "teaserMode", "teaserOnHover", "iconUrlAnimated"]) {
      expect(plain.theme).not.toHaveProperty(k);
      expect(read).not.toHaveProperty(k);
    }
    const set = { launcherStyle: "pill", launcherSize: 72, teaserMode: "rotate", teaserOnHover: true, iconUrlAnimated: "https://cdn.example.org/moving.webp" };
    expect(PublicWidgetConfig.parse({ ...config, theme: set }).theme).toMatchObject(set);
    expect(PublicWidgetConfig.shape.theme.safeParse({ launcherSize: 60 }).success).toBe(false);
  });

  it("reads the mark that the button settings change something: true or absent, as older servers send it", () => {
    expect(PublicWidgetConfig.parse(config)).not.toHaveProperty("launcherLook");
    expect(PublicWidgetConfig.parse({ ...config, launcherLook: true }).launcherLook).toBe(true);
    expect(PublicWidgetConfig.safeParse({ ...config, launcherLook: false }).success).toBe(false);
  });
});
