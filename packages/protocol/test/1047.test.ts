import { describe, expect, it, vi } from "vitest";
import {
  AdminConversation,
  AdminDefaults,
  AnswerLanguages,
  AnswerStyle,
  AnswerStyleUpdate,
  AssistantPatch,
  clockMinutes,
  DEFAULT_ANSWER_LANGUAGES,
  DEFAULT_STYLE,
  fixTimeZoneCase,
  HandoffResult,
  isCalendarDate,
  MAX_ANSWER_LANGUAGES,
  OperatorHours,
  OperatorHoursInput,
  OperatorHoursView,
  PublicWidgetConfig,
  RunEvent,
  TimeRange,
  Widget,
  WidgetInput,
  WidgetPatch,
} from "../src/index.js";

/** The issues of a failed parse as `path reason` lines, for exact comparison. */
function reasons(r: { success: boolean; error?: { issues: { path: PropertyKey[]; params?: unknown }[] } }): string[] {
  expect(r.success).toBe(false);
  return (r.error?.issues ?? []).map((i) => `${i.path.join(".")} ${(i.params as { reason?: string } | undefined)?.reason ?? "-"}`);
}

const week = (mon: { from: string; to: string }[] = [{ from: "09:00", to: "17:00" }]) => ({ timeZone: "Europe/Rome", weekly: { mon } });

describe("operator hours (1.0.47)", () => {
  it("reads times of the 24-hour clock; 24:00 only as an end", () => {
    expect(clockMinutes("00:00")).toBe(0);
    expect(clockMinutes("09:30")).toBe(570);
    expect(clockMinutes("23:59")).toBe(1439);
    expect(clockMinutes("24:00")).toBeNull();
    expect(clockMinutes("24:00", true)).toBe(1440);
    for (const bad of ["9:00", "24:01", "25:00", "12:60", "12:5", "1200", " 09:00", "09:00 ", ""]) expect(clockMinutes(bad, true), bad).toBeNull();
  });

  it("refuses a malformed time with hours_time and an end not after the start with hours_order", () => {
    expect(TimeRange.parse({ from: "09:00", to: "24:00" })).toEqual({ from: "09:00", to: "24:00" });
    expect(reasons(TimeRange.safeParse({ from: "9:00", to: "12:00" }))).toEqual(["from hours_time"]);
    expect(reasons(TimeRange.safeParse({ from: "24:00", to: "24:00" }))).toEqual(["from hours_time"]);
    expect(reasons(TimeRange.safeParse({ from: "09:00", to: "25:00" }))).toEqual(["to hours_time"]);
    expect(reasons(TimeRange.safeParse({ from: "10:00", to: "10:00" }))).toEqual(["to hours_order"]);
    expect(reasons(TimeRange.safeParse({ from: "22:00", to: "02:00" }))).toEqual(["to hours_order"]);
    // A malformed time is not also called out of order.
    expect(reasons(TimeRange.safeParse({ from: "x", to: "y" }))).toEqual(["from hours_time", "to hours_time"]);
  });

  it("fills the defaults: contact mode, no message, every day not given closed, no exceptions", () => {
    expect(OperatorHours.parse({ timeZone: "Europe/Rome", weekly: { fri: [{ from: "09:00", to: "12:00" }] } })).toEqual({
      timeZone: "Europe/Rome",
      weekly: { mon: [], tue: [], wed: [], thu: [], fri: [{ from: "09:00", to: "12:00" }], sat: [], sun: [] },
      exceptions: [],
      outsideHours: "contact",
      message: null,
    });
    const h = OperatorHours.parse({ ...week(), exceptions: [{ date: "2026-12-25" }] });
    expect(h.exceptions).toEqual([{ date: "2026-12-25", yearly: false, ranges: [], note: null }]);
    expect(OperatorHours.parse({ ...week(), outsideHours: "message", message: "  Back soon  ", messages: { en: "Back soon" } })).toMatchObject({ outsideHours: "message", message: "Back soon", messages: { en: "Back soon" } });
    expect(OperatorHours.safeParse({ ...week(), outsideHours: "queue" }).success).toBe(false);
    expect(OperatorHours.safeParse({ ...week(), message: "x".repeat(1001) }).success).toBe(false);
    expect(OperatorHours.safeParse({ ...week(), message: "   " }).success).toBe(false);
  });

  it("takes only the seven day keys", () => {
    const typo = OperatorHours.safeParse({ timeZone: "Europe/Rome", weekly: { mon: [], monday: [{ from: "09:00", to: "12:00" }] } });
    expect(typo.success).toBe(false);
    expect(typo.error?.issues.map((i) => `${i.path.join(".")} ${i.code}`)).toEqual(["weekly unrecognized_keys", "weekly custom"]);
  });

  it("refuses unknown keys in the schedule and in an exception, instead of dropping them", () => {
    const codes = (r: ReturnType<typeof OperatorHours.safeParse>) => r.error?.issues.map((i) => `${i.path.join(".")} ${i.code}`);
    const misspelt = OperatorHours.safeParse({ ...week(), exceptions: [{ date: "2026-12-24", range: [{ from: "09:00", to: "12:00" }] }] });
    expect(misspelt.success).toBe(false);
    expect(codes(misspelt)).toEqual(["exceptions.0 unrecognized_keys"]);
    const single = OperatorHours.safeParse({ ...week(), exception: [{ date: "2026-12-25" }] });
    expect(single.success).toBe(false);
    expect(codes(single)).toEqual([" unrecognized_keys"]);
    expect(OperatorHours.parse({ ...week(), exceptions: [{ date: "2026-12-24", ranges: [{ from: "09:00", to: "12:00" }] }] }).exceptions[0]!.ranges).toHaveLength(1);
  });

  it("keeps the time zone name given and corrects only its letter case", () => {
    const zone = (timeZone: string) => OperatorHours.parse({ ...week(), timeZone }).timeZone;
    expect(zone("europe/rome")).toBe("Europe/Rome");
    expect(zone("america/new_york")).toBe("America/New_York");
    expect(zone("utc")).toBe("UTC");
    // Aliases stay as given: the runtime's own name for them (Asia/Calcutta, America/Los_Angeles) differs between versions.
    for (const alias of ["Asia/Kolkata", "Asia/Calcutta", "US/Pacific", "EST", "Europe/Rome", "UTC"]) expect(zone(alias)).toBe(alias);
    expect(reasons(OperatorHours.safeParse({ ...week(), timeZone: "Europe/Atlantis" }))).toEqual(["timeZone time_zone"]);
    expect(fixTimeZoneCase("Nowhere/City")).toBe("Nowhere/City");
  });

  it.runIf(typeof (globalThis as { Temporal?: unknown }).Temporal === "object")("corrects the case of an alias too where the runtime has Temporal", () => {
    expect(fixTimeZoneCase("asia/kolkata")).toBe("Asia/Kolkata");
    expect(fixTimeZoneCase("us/pacific")).toBe("US/Pacific");
    expect(fixTimeZoneCase("est")).toBe("EST");
  });

  it("without Temporal, or with one that renames aliases, keeps an alias whose case it cannot tell as given", () => {
    try {
      vi.stubGlobal("Temporal", undefined);
      expect(fixTimeZoneCase("europe/rome")).toBe("Europe/Rome");
      expect(fixTimeZoneCase("utc")).toBe("UTC");
      expect(fixTimeZoneCase("Asia/Kolkata")).toBe("Asia/Kolkata");
      expect(fixTimeZoneCase("asia/kolkata")).toBe("asia/kolkata");
      // A Temporal that answers with another zone's name is not followed.
      vi.stubGlobal("Temporal", { ZonedDateTime: class { timeZoneId = "Asia/Calcutta"; } });
      expect(fixTimeZoneCase("Asia/Kolkata")).toBe("Asia/Kolkata");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a schedule that never opens (hours_never_open); exceptions alone may open it", () => {
    expect(reasons(OperatorHours.safeParse({ timeZone: "Europe/Rome", weekly: {} }))).toEqual(["weekly hours_never_open"]);
    expect(reasons(OperatorHours.safeParse({ timeZone: "Europe/Rome", weekly: { mon: [] }, exceptions: [{ date: "2026-12-24" }] }))).toEqual(["weekly hours_never_open"]);
    const special = { timeZone: "Europe/Rome", weekly: {}, exceptions: [{ date: "2026-12-24", ranges: [{ from: "09:00", to: "12:00" }] }] };
    expect(OperatorHours.safeParse(special).success).toBe(true);
    expect(OperatorHours.safeParse(week([{ from: "23:00", to: "24:00" }])).success).toBe(true);
  });

  it("names the path of each refusal in a schedule", () => {
    expect(reasons(OperatorHours.safeParse({ ...week([{ from: "9", to: "12:00" }]) }))).toEqual(["weekly.mon.0.from hours_time"]);
    expect(reasons(OperatorHours.safeParse({ ...week([{ from: "12:00", to: "09:00" }]) }))).toEqual(["weekly.mon.0.to hours_order"]);
    expect(reasons(OperatorHours.safeParse({ ...week(), timeZone: "+02:00" }))).toEqual(["timeZone time_zone"]);
    expect(reasons(OperatorHours.safeParse({ ...week(), timeZone: "Mars/Olympus" }))).toEqual(["timeZone time_zone"]);
    expect(OperatorHours.safeParse({ weekly: {} }).success).toBe(false);
    expect(reasons(OperatorHours.safeParse({ ...week(), exceptions: [{ date: "2026-12-25", ranges: [{ from: "10:00", to: "09:00" }] }] }))).toEqual(["exceptions.0.ranges.0.to hours_order"]);
  });

  it("refuses ranges of one day that overlap (hours_overlap); ranges that touch are fine", () => {
    expect(OperatorHours.safeParse(week([{ from: "09:00", to: "12:00" }, { from: "12:00", to: "14:00" }])).success).toBe(true);
    expect(OperatorHours.safeParse(week([{ from: "14:00", to: "18:00" }, { from: "09:00", to: "12:00" }])).success).toBe(true);
    expect(reasons(OperatorHours.safeParse(week([{ from: "09:00", to: "12:00" }, { from: "11:59", to: "14:00" }])))).toEqual(["weekly.mon.1 hours_overlap"]);
    expect(reasons(OperatorHours.safeParse(week([{ from: "09:00", to: "18:00" }, { from: "10:00", to: "11:00" }])))).toEqual(["weekly.mon.1 hours_overlap"]);
    expect(reasons(OperatorHours.safeParse(week([{ from: "09:00", to: "12:00" }, { from: "09:00", to: "12:00" }])))).toEqual(["weekly.mon.1 hours_overlap"]);
    expect(reasons(OperatorHours.safeParse({ ...week(), exceptions: [{ date: "2026-12-24", ranges: [{ from: "09:00", to: "12:00" }, { from: "08:00", to: "10:00" }] }] }))).toEqual(["exceptions.0.ranges.1 hours_overlap"]);
  });

  it("allows at most 4 ranges a day and 200 exceptions", () => {
    const ranges = (n: number) => Array.from({ length: n }, (_, i) => ({ from: `${String(i * 2).padStart(2, "0")}:00`, to: `${String(i * 2 + 1).padStart(2, "0")}:00` }));
    expect(OperatorHours.safeParse(week(ranges(4))).success).toBe(true);
    expect(OperatorHours.safeParse(week(ranges(5))).success).toBe(false);
    const days = (n: number) => Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10) }));
    expect(OperatorHours.safeParse({ ...week(), exceptions: days(200) }).success).toBe(true);
    expect(OperatorHours.safeParse({ ...week(), exceptions: days(201) }).success).toBe(false);
  });

  it("refuses a date that is not a day (hours_date); a yearly 29 February is one", () => {
    expect(isCalendarDate("2028-02-29")).toBe(true);
    expect(isCalendarDate("2027-02-29")).toBe(false);
    expect(isCalendarDate("2027-02-29", true)).toBe(true);
    expect(isCalendarDate("2027-02-30", true)).toBe(false);
    for (const bad of ["2026-13-01", "2026-04-31", "2026-00-10", "2026-1-01", "26-12-25", "2026-12-25T00:00", ""]) expect(isCalendarDate(bad, true), bad).toBe(false);
    const one = (e: object) => OperatorHours.safeParse({ ...week(), exceptions: [e] });
    expect(reasons(one({ date: "2027-02-29" }))).toEqual(["exceptions.0.date hours_date"]);
    expect(reasons(one({ date: "25/12/2026" }))).toEqual(["exceptions.0.date hours_date"]);
    expect(one({ date: "2027-02-29", yearly: true }).success).toBe(true);
    expect(one({ date: "2026-12-25", note: "  Christmas\n day " }).data?.exceptions[0]?.note).toBe("Christmas day");
    expect(one({ date: "2026-12-25", note: "x".repeat(101) }).success).toBe(false);
  });

  it("refuses the same day twice (hours_duplicate_date); an exact date and a yearly one on the same day are both kept", () => {
    const with_ = (exceptions: object[]) => OperatorHours.safeParse({ ...week(), exceptions });
    expect(reasons(with_([{ date: "2026-12-25" }, { date: "2026-12-26" }, { date: "2026-12-25" }]))).toEqual(["exceptions.2.date hours_duplicate_date"]);
    expect(reasons(with_([{ date: "2026-12-25", yearly: true }, { date: "2030-12-25", yearly: true }]))).toEqual(["exceptions.1.date hours_duplicate_date"]);
    expect(with_([{ date: "2026-12-25", yearly: true }, { date: "2026-12-25" }]).success).toBe(true);
    expect(with_([{ date: "2026-12-25" }, { date: "2027-12-25" }]).success).toBe(true);
  });

  it("reads and writes the whole schedule, or null for always open", () => {
    expect(OperatorHoursInput.parse({ hours: null })).toEqual({ hours: null });
    expect(OperatorHoursInput.safeParse({}).success).toBe(false);
    expect(OperatorHoursInput.parse({ hours: week() }).hours?.weekly.mon).toEqual([{ from: "09:00", to: "17:00" }]);
    expect(OperatorHoursView.parse({ hours: null, status: null })).toEqual({ hours: null, status: null });
    const status = { open: false, opensAt: "2026-12-14T08:00:00.000Z", closesAt: null };
    expect(OperatorHoursView.parse({ hours: week(), status }).status).toEqual(status);
    expect(OperatorHoursView.safeParse({ hours: null, status: { open: true } }).success).toBe(false);
  });

  it("marks a conversation whose request was recorded outside hours; absent before", () => {
    const conv = { id: "conv_1", assistantId: "ast_1", widgetId: "wgt_1", subjectId: "s", subjectKind: "anonymous", title: null, messageCount: 1, createdAt: "t", updatedAt: "t" };
    expect(AdminConversation.parse(conv)).not.toHaveProperty("handoffOutsideHours");
    expect(AdminConversation.parse({ ...conv, handoffOutsideHours: true }).handoffOutsideHours).toBe(true);
  });

  it("adds the hours to a handoff only when sent: without them the result is as before", () => {
    const before = { message: "Sent", url: null, requestedAt: "2026-12-11T10:00:00.000Z" };
    expect(HandoffResult.parse(before)).toEqual(before);
    expect(Object.keys(HandoffResult.parse(before))).toEqual(["message", "url", "requestedAt"]);
    const closed = { ...before, available: false, recorded: false, opensAt: "2026-12-14T08:00:00.000Z" };
    expect(HandoffResult.parse(closed)).toEqual(closed);
    expect(HandoffResult.parse({ ...before, available: true, recorded: true, opensAt: null }).opensAt).toBeNull();
    const event = (data: object) => RunEvent.parse({ seq: 1, runId: "run_1", ts: "t", type: "handoff.requested", data });
    expect(event({ message: "Sent", url: null }).data).toEqual({ message: "Sent", url: null });
    expect(event({ message: "Sent", url: null, recorded: true, available: false, opensAt: "2026-12-14T08:00:00.000Z" }).data).toMatchObject({ recorded: true, available: false });
    expect(RunEvent.safeParse({ seq: 1, runId: "run_1", ts: "t", type: "handoff.requested", data: { message: "Sent", url: null, recorded: "no" } }).success).toBe(false);
  });
});

describe("answer languages (1.0.47)", () => {
  it("defaults to the visitor's language, without the note", () => {
    expect(AnswerLanguages.parse({})).toEqual({ mode: "visitor", list: [], sourceNote: false });
    expect(DEFAULT_ANSWER_LANGUAGES).toEqual(AnswerLanguages.parse({}));
    expect(AnswerLanguages.parse({ mode: "list", list: ["it", "de", "sl"], sourceNote: true })).toEqual({ mode: "list", list: ["it", "de", "sl"], sourceNote: true });
    expect(AnswerLanguages.safeParse({ mode: "some" }).success).toBe(false);
  });

  it("refuses an empty list (languages_empty), a language twice (languages_duplicate), a locale (language_code) and more than 8", () => {
    expect(reasons(AnswerLanguages.safeParse({ mode: "list" }))).toEqual(["list languages_empty"]);
    expect(reasons(AnswerLanguages.safeParse({ mode: "list", list: [] }))).toEqual(["list languages_empty"]);
    expect(AnswerLanguages.safeParse({ mode: "visitor", list: [] }).success).toBe(true);
    expect(reasons(AnswerLanguages.safeParse({ mode: "list", list: ["it", "en", "it"] }))).toEqual(["list languages_duplicate"]);
    expect(reasons(AnswerLanguages.safeParse({ mode: "list", list: ["it", "it-IT"] }))).toEqual(["list.1 language_code"]);
    expect(reasons(AnswerLanguages.safeParse({ mode: "list", list: ["IT"] }))).toEqual(["list.0 language_code"]);
    const nine = ["it", "en", "de", "fr", "es", "pt", "zh", "ja", "sl"];
    expect(MAX_ANSWER_LANGUAGES).toBe(8);
    expect(AnswerLanguages.safeParse({ mode: "list", list: nine.slice(0, 8) }).success).toBe(true);
    expect(AnswerLanguages.safeParse({ mode: "list", list: nine }).success).toBe(false);
  });

  it("is part of a widget: a default on create, unchanged when a patch leaves it out, read as the visitor's from an older server", () => {
    expect(WidgetInput.parse({ assistantId: "ast_1", name: "W" }).answerLanguages).toEqual(DEFAULT_ANSWER_LANGUAGES);
    expect(WidgetPatch.parse({ name: "W" })).toEqual({ name: "W" });
    expect(WidgetPatch.parse({ answerLanguages: { mode: "list", list: ["it"] } }).answerLanguages).toEqual({ mode: "list", list: ["it"], sourceNote: false });
    expect(reasons(WidgetPatch.safeParse({ answerLanguages: { mode: "list", list: [] } }))).toEqual(["answerLanguages.list languages_empty"]);
    expect(Widget.shape.answerLanguages.parse(undefined)).toEqual(DEFAULT_ANSWER_LANGUAGES);
  });

  it("puts the list in the public config only when sent", () => {
    const config = { widgetId: "wgt_1", assistant: { name: "A", greeting: "Hi", suggestions: [], placeholder: null, disclaimer: null }, theme: {}, defaultLocale: null, features: { feedback: true, sources: true, history: true }, protocolVersion: "1" };
    const old = PublicWidgetConfig.parse(config);
    expect(old).not.toHaveProperty("answerLanguages");
    expect(old.assistant).not.toHaveProperty("address");
    expect(PublicWidgetConfig.parse({ ...config, answerLanguages: ["it", "en"] }).answerLanguages).toEqual(["it", "en"]);
    // The hours: the state with handoff, a text per language.
    const handoff = { enabled: true, url: null, label: null };
    expect(PublicWidgetConfig.parse({ ...config, handoff }).handoff).toEqual(handoff);
    const availability = { open: false, opensAt: "2026-12-14T08:00:00.000Z" };
    expect(PublicWidgetConfig.parse({ ...config, handoff: { ...handoff, availability } }).handoff?.availability).toEqual(availability);
    expect(PublicWidgetConfig.parse({ ...config, handoff: { ...handoff, availability: { open: true, closesAt: null } } }).handoff?.availability).toEqual({ open: true, closesAt: null });
    expect(PublicWidgetConfig.safeParse({ ...config, handoff: { ...handoff, availability: {} } }).success).toBe(false);
    const languages = { it: { name: "Italiano", availability: "Il team torna domani alle 9:00." }, en: { name: "English" } };
    expect(PublicWidgetConfig.parse({ ...config, languages }).languages).toEqual(languages);
  });
});

describe("form of address (1.0.47)", () => {
  it("is absent for each language's usual form, also in a style saved before it", () => {
    expect(AnswerStyle.parse({})).not.toHaveProperty("address");
    expect(AnswerStyle.parse({ address: "default" }).address).toBe("default");
    expect(AnswerStyle.parse({ tone: "formal" })).toEqual({ ...DEFAULT_STYLE, tone: "formal" });
    expect(DEFAULT_STYLE).toEqual(AnswerStyle.parse({}));
    expect(AnswerStyle.parse({ address: "formal" }).address).toBe("formal");
    expect(AnswerStyle.parse({ address: "informal" }).address).toBe("informal");
    expect(AnswerStyle.safeParse({ address: "polite" }).success).toBe(false);
  });

  it("keeps the saved form when an update leaves it out", () => {
    expect(AnswerStyleUpdate.parse({}).address).toBeUndefined();
    expect(AnswerStyleUpdate.parse({ address: "formal" }).address).toBe("formal");
    expect(AssistantPatch.parse({ style: { tone: "neutral" } }).style?.address).toBeUndefined();
  });

  it("is in the public config only when not the default", () => {
    const config = { widgetId: "wgt_1", assistant: { name: "A", greeting: "Hi", suggestions: [], placeholder: null, disclaimer: null, address: "formal" }, theme: {}, defaultLocale: null, features: { feedback: true, sources: true, history: true }, protocolVersion: "1" };
    expect(PublicWidgetConfig.parse(config).assistant.address).toBe("formal");
    expect(PublicWidgetConfig.safeParse({ ...config, assistant: { ...config.assistant, address: "default" } }).success).toBe(false);
  });

  it("lists in the defaults the languages whose built-in texts change with each form", () => {
    const defaults = { language: "it", languages: [], assistant: { greeting: "Ciao", disclaimer: "AI" }, selfTranslating: { refusal: [], handoff: [] } };
    expect(AdminDefaults.safeParse(defaults).success).toBe(false);
    expect(AdminDefaults.parse({ ...defaults, address: { formal: ["it"], informal: [] } }).address).toEqual({ formal: ["it"], informal: [] });
  });
});
