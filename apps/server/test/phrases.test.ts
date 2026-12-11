/** The 1.0.47 texts with values of the moment (operator hours, answer languages), in every server language. */
import { describe, expect, it } from "vitest";
import { LANGUAGES } from "../src/i18n/languages/index.js";
import { messages } from "../src/i18n/messages.js";
import { answersOnlyInText, availableUntilText, languageNameIn, officialInText, whenKind, whenText } from "../src/i18n/phrases.js";

const TZ = "Europe/Rome";
/** Friday 11 December 2026, 16:00 in Rome. */
const NOW = new Date("2026-12-11T15:00:00Z");
/** Openings: later today, tomorrow, a week day, a date, the first of a month, and a time said in the singular (1:30). */
const AT = {
  today: "2026-12-11T16:00:00Z",
  tomorrow: "2026-12-12T08:00:00Z",
  weekday: "2026-12-14T08:00:00Z",
  date: "2026-12-21T08:30:00Z",
  first: "2027-01-01T08:00:00Z",
  one: "2026-12-12T00:30:00Z",
} as const;
type Case = keyof typeof AT;

/** nextAvailable and handoffRecorded as each language says them, per opening. */
const SENTENCES: Record<string, { at: Record<Case, string>; from: Record<Case, string> }> = {
  en: {
    at: {
      today: "The team is back today at 17:00.",
      tomorrow: "The team is back tomorrow at 9:00.",
      weekday: "The team is back on Monday at 9:00.",
      date: "The team is back on Monday 21 December at 9:30.",
      first: "The team is back on Friday 1 January at 9:00.",
      one: "The team is back tomorrow at 1:30.",
    },
    from: {
      today: "I've passed your request to the team. Nobody is available right now: someone will reply here from 17:00 today.",
      tomorrow: "I've passed your request to the team. Nobody is available right now: someone will reply here from tomorrow at 9:00.",
      weekday: "I've passed your request to the team. Nobody is available right now: someone will reply here from Monday at 9:00.",
      date: "I've passed your request to the team. Nobody is available right now: someone will reply here from Monday 21 December at 9:30.",
      first: "I've passed your request to the team. Nobody is available right now: someone will reply here from Friday 1 January at 9:00.",
      one: "I've passed your request to the team. Nobody is available right now: someone will reply here from tomorrow at 1:30.",
    },
  },
  it: {
    at: {
      today: "Il team torna oggi alle 17:00.",
      tomorrow: "Il team torna domani alle 9:00.",
      weekday: "Il team torna lunedì alle 9:00.",
      date: "Il team torna lunedì 21 dicembre alle 9:30.",
      first: "Il team torna venerdì 1 gennaio alle 9:00.",
      one: "Il team torna domani all'1:30.",
    },
    from: {
      today: "Ho inoltrato la tua richiesta al team. Al momento non c'è nessuno disponibile: ti risponderanno qui a partire dalle 17:00 di oggi.",
      tomorrow: "Ho inoltrato la tua richiesta al team. Al momento non c'è nessuno disponibile: ti risponderanno qui a partire da domani alle 9:00.",
      weekday: "Ho inoltrato la tua richiesta al team. Al momento non c'è nessuno disponibile: ti risponderanno qui a partire da lunedì alle 9:00.",
      date: "Ho inoltrato la tua richiesta al team. Al momento non c'è nessuno disponibile: ti risponderanno qui a partire da lunedì 21 dicembre alle 9:30.",
      first: "Ho inoltrato la tua richiesta al team. Al momento non c'è nessuno disponibile: ti risponderanno qui a partire da venerdì 1 gennaio alle 9:00.",
      one: "Ho inoltrato la tua richiesta al team. Al momento non c'è nessuno disponibile: ti risponderanno qui a partire da domani all'1:30.",
    },
  },
  zh: {
    at: {
      today: "工作人员将于今天17:00回来。",
      tomorrow: "工作人员将于明天9:00回来。",
      weekday: "工作人员将于星期一9:00回来。",
      date: "工作人员将于12月21日（星期一）9:30回来。",
      first: "工作人员将于1月1日（星期五）9:00回来。",
      one: "工作人员将于明天1:30回来。",
    },
    from: {
      today: "已将你的请求转给工作人员。目前没有人在线，工作人员将于今天17:00起在这里回复你。",
      tomorrow: "已将你的请求转给工作人员。目前没有人在线，工作人员将于明天9:00起在这里回复你。",
      weekday: "已将你的请求转给工作人员。目前没有人在线，工作人员将于星期一9:00起在这里回复你。",
      date: "已将你的请求转给工作人员。目前没有人在线，工作人员将于12月21日（星期一）9:30起在这里回复你。",
      first: "已将你的请求转给工作人员。目前没有人在线，工作人员将于1月1日（星期五）9:00起在这里回复你。",
      one: "已将你的请求转给工作人员。目前没有人在线，工作人员将于明天1:30起在这里回复你。",
    },
  },
  es: {
    at: {
      today: "El equipo vuelve hoy a las 17:00.",
      tomorrow: "El equipo vuelve mañana a las 9:00.",
      weekday: "El equipo vuelve el lunes a las 9:00.",
      date: "El equipo vuelve el lunes 21 de diciembre a las 9:30.",
      first: "El equipo vuelve el viernes 1 de enero a las 9:00.",
      one: "El equipo vuelve mañana a la 1:30.",
    },
    from: {
      today: "He pasado tu solicitud al equipo. Ahora mismo no hay nadie disponible: te responderán aquí a partir de las 17:00 de hoy.",
      tomorrow: "He pasado tu solicitud al equipo. Ahora mismo no hay nadie disponible: te responderán aquí a partir de mañana a las 9:00.",
      weekday: "He pasado tu solicitud al equipo. Ahora mismo no hay nadie disponible: te responderán aquí a partir del lunes a las 9:00.",
      date: "He pasado tu solicitud al equipo. Ahora mismo no hay nadie disponible: te responderán aquí a partir del lunes 21 de diciembre a las 9:30.",
      first: "He pasado tu solicitud al equipo. Ahora mismo no hay nadie disponible: te responderán aquí a partir del viernes 1 de enero a las 9:00.",
      one: "He pasado tu solicitud al equipo. Ahora mismo no hay nadie disponible: te responderán aquí a partir de mañana a la 1:30.",
    },
  },
  fr: {
    at: {
      today: "L'équipe est de retour aujourd'hui à 17:00.",
      tomorrow: "L'équipe est de retour demain à 9:00.",
      weekday: "L'équipe est de retour lundi à 9:00.",
      date: "L'équipe est de retour le lundi 21 décembre à 9:30.",
      first: "L'équipe est de retour le vendredi 1er janvier à 9:00.",
      one: "L'équipe est de retour demain à 1:30.",
    },
    from: {
      today: "J'ai transmis votre demande à l'équipe. Personne n'est disponible pour le moment : quelqu'un vous répondra ici à partir de 17:00 aujourd'hui.",
      tomorrow: "J'ai transmis votre demande à l'équipe. Personne n'est disponible pour le moment : quelqu'un vous répondra ici à partir de demain à 9:00.",
      weekday: "J'ai transmis votre demande à l'équipe. Personne n'est disponible pour le moment : quelqu'un vous répondra ici à partir de lundi à 9:00.",
      date: "J'ai transmis votre demande à l'équipe. Personne n'est disponible pour le moment : quelqu'un vous répondra ici à partir du lundi 21 décembre à 9:30.",
      first: "J'ai transmis votre demande à l'équipe. Personne n'est disponible pour le moment : quelqu'un vous répondra ici à partir du vendredi 1er janvier à 9:00.",
      one: "J'ai transmis votre demande à l'équipe. Personne n'est disponible pour le moment : quelqu'un vous répondra ici à partir de demain à 1:30.",
    },
  },
  de: {
    at: {
      today: "Das Team ist heute um 17:00 Uhr wieder da.",
      tomorrow: "Das Team ist morgen um 9:00 Uhr wieder da.",
      weekday: "Das Team ist am Montag um 9:00 Uhr wieder da.",
      date: "Das Team ist am Montag, 21. Dezember, um 9:30 Uhr wieder da.",
      first: "Das Team ist am Freitag, 1. Januar, um 9:00 Uhr wieder da.",
      one: "Das Team ist morgen um 1:30 Uhr wieder da.",
    },
    from: {
      today: "Ich habe Ihre Anfrage an das Team weitergeleitet. Im Moment ist niemand erreichbar: Sie erhalten hier ab 17:00 Uhr eine Antwort.",
      tomorrow: "Ich habe Ihre Anfrage an das Team weitergeleitet. Im Moment ist niemand erreichbar: Sie erhalten hier ab morgen um 9:00 Uhr eine Antwort.",
      weekday: "Ich habe Ihre Anfrage an das Team weitergeleitet. Im Moment ist niemand erreichbar: Sie erhalten hier ab Montag um 9:00 Uhr eine Antwort.",
      date: "Ich habe Ihre Anfrage an das Team weitergeleitet. Im Moment ist niemand erreichbar: Sie erhalten hier ab Montag, 21. Dezember, um 9:30 Uhr eine Antwort.",
      first: "Ich habe Ihre Anfrage an das Team weitergeleitet. Im Moment ist niemand erreichbar: Sie erhalten hier ab Freitag, 1. Januar, um 9:00 Uhr eine Antwort.",
      one: "Ich habe Ihre Anfrage an das Team weitergeleitet. Im Moment ist niemand erreichbar: Sie erhalten hier ab morgen um 1:30 Uhr eine Antwort.",
    },
  },
  ja: {
    at: {
      today: "担当者は本日17:00に対応を再開します。",
      tomorrow: "担当者は明日9:00に対応を再開します。",
      weekday: "担当者は月曜日9:00に対応を再開します。",
      date: "担当者は12月21日（月曜日）9:30に対応を再開します。",
      first: "担当者は1月1日（金曜日）9:00に対応を再開します。",
      one: "担当者は明日1:30に対応を再開します。",
    },
    from: {
      today: "お問い合わせを担当者に引き継ぎました。現在対応できる担当者がいないため、本日17:00以降にこちらで返信いたします。",
      tomorrow: "お問い合わせを担当者に引き継ぎました。現在対応できる担当者がいないため、明日9:00以降にこちらで返信いたします。",
      weekday: "お問い合わせを担当者に引き継ぎました。現在対応できる担当者がいないため、月曜日9:00以降にこちらで返信いたします。",
      date: "お問い合わせを担当者に引き継ぎました。現在対応できる担当者がいないため、12月21日（月曜日）9:30以降にこちらで返信いたします。",
      first: "お問い合わせを担当者に引き継ぎました。現在対応できる担当者がいないため、1月1日（金曜日）9:00以降にこちらで返信いたします。",
      one: "お問い合わせを担当者に引き継ぎました。現在対応できる担当者がいないため、明日1:30以降にこちらで返信いたします。",
    },
  },
  pt: {
    at: {
      today: "A equipe volta hoje às 17:00.",
      tomorrow: "A equipe volta amanhã às 9:00.",
      weekday: "A equipe volta segunda-feira às 9:00.",
      date: "A equipe volta segunda-feira, 21 de dezembro, às 9:30.",
      first: "A equipe volta sexta-feira, 1º de janeiro, às 9:00.",
      one: "A equipe volta amanhã à 1:30.",
    },
    from: {
      today: "Encaminhei sua solicitação à equipe. No momento, não há ninguém disponível: alguém vai responder aqui a partir das 17:00 de hoje.",
      tomorrow: "Encaminhei sua solicitação à equipe. No momento, não há ninguém disponível: alguém vai responder aqui a partir de amanhã às 9:00.",
      weekday: "Encaminhei sua solicitação à equipe. No momento, não há ninguém disponível: alguém vai responder aqui a partir de segunda-feira às 9:00.",
      date: "Encaminhei sua solicitação à equipe. No momento, não há ninguém disponível: alguém vai responder aqui a partir de segunda-feira, 21 de dezembro, às 9:30.",
      first: "Encaminhei sua solicitação à equipe. No momento, não há ninguém disponível: alguém vai responder aqui a partir de sexta-feira, 1º de janeiro, às 9:00.",
      one: "Encaminhei sua solicitação à equipe. No momento, não há ninguém disponível: alguém vai responder aqui a partir de amanhã à 1:30.",
    },
  },
};

/** availableUntil at 18:00 and at 1:30; answersOnlyIn for it+en and it+de+en; officialIn for Italian. */
const OTHERS: Record<string, { until: [string, string]; only: [string, string]; official: string }> = {
  en: { until: ["Someone from the team is available until 18:00.", "Someone from the team is available until 1:30."], only: ["I answer only in Italian and English.", "I answer only in Italian, German and English."], official: "Official text in Italian: [1] [2]" },
  it: { until: ["Una persona del team è disponibile fino alle 18:00.", "Una persona del team è disponibile fino all'1:30."], only: ["Rispondo solo in italiano e inglese.", "Rispondo solo in italiano, tedesco e inglese."], official: "Testo ufficiale in italiano: [1] [2]" },
  zh: { until: ["工作人员在线至18:00。", "工作人员在线至1:30。"], only: ["我只用意大利语和英语回答。", "我只用意大利语、德语和英语回答。"], official: "[1] [2]的官方原文为意大利语。" },
  es: { until: ["Hay alguien del equipo disponible hasta las 18:00.", "Hay alguien del equipo disponible hasta la 1:30."], only: ["Solo respondo en italiano e inglés.", "Solo respondo en italiano, alemán e inglés."], official: "Texto oficial en italiano: [1] [2]" },
  fr: { until: ["Quelqu'un de l'équipe est disponible jusqu'à 18:00.", "Quelqu'un de l'équipe est disponible jusqu'à 1:30."], only: ["Je réponds uniquement en italien et en anglais.", "Je réponds uniquement en italien, en allemand et en anglais."], official: "Texte officiel en italien : [1] [2]" },
  de: { until: ["Jemand aus dem Team ist bis 18:00 Uhr erreichbar.", "Jemand aus dem Team ist bis 1:30 Uhr erreichbar."], only: ["Ich antworte nur auf Italienisch und Englisch.", "Ich antworte nur auf Italienisch, Deutsch und Englisch."], official: "Offizieller Text auf Italienisch: [1] [2]" },
  ja: { until: ["担当者は18:00まで対応しています。", "担当者は1:30まで対応しています。"], only: ["イタリア語、英語でのみ回答します。", "イタリア語、ドイツ語、英語でのみ回答します。"], official: "イタリア語の正式な文面：[1] [2]" },
  pt: { until: ["Há alguém da equipe disponível até as 18:00.", "Há alguém da equipe disponível até a 1:30."], only: ["Respondo apenas em italiano e inglês.", "Respondo apenas em italiano, alemão e inglês."], official: "Texto oficial em italiano: [1] [2]" },
};

describe("when the team is back, in each language's grammar", () => {
  it("covers every server language", () => {
    expect(Object.keys(SENTENCES).sort()).toEqual([...LANGUAGES].sort());
  });

  for (const language of LANGUAGES)
    it(`${language}: today, tomorrow, a week day and a date, as "back at" and "replies from"`, () => {
      const m = messages(language);
      for (const c of Object.keys(AT) as Case[]) {
        const at = new Date(AT[c]);
        expect(m.nextAvailable.replace("{when}", whenText(language, at, NOW, TZ, "at")), `${language} ${c}`).toBe(SENTENCES[language]!.at[c]);
        expect(m.handoffRecorded.replace("{when}", whenText(language, at, NOW, TZ, "from")), `${language} ${c}`).toBe(SENTENCES[language]!.from[c]);
      }
    });

  it("chooses the kind by the days in the time zone: today, tomorrow, 2 to 6 days a week day, else a date", () => {
    const rome = (iso: string) => new Date(iso);
    // 23:30 and 0:30 in Rome are two days; 22:30 and 23:30 in UTC are one.
    expect(whenKind(rome("2026-12-11T23:30:00Z"), rome("2026-12-11T22:30:00Z"), TZ)).toBe("tomorrow");
    expect(whenKind(rome("2026-12-11T23:30:00Z"), rome("2026-12-11T22:30:00Z"), "UTC")).toBe("today");
    expect(whenKind(new Date(AT.weekday), NOW, TZ)).toBe("weekday");
    expect(whenKind(new Date("2026-12-17T08:00:00Z"), NOW, TZ)).toBe("weekday");
    expect(whenKind(new Date("2026-12-18T08:00:00Z"), NOW, TZ)).toBe("date");
    expect(whenKind(new Date("2026-12-10T08:00:00Z"), NOW, TZ)).toBe("date");
    // Across the change to summer time the days still count as days.
    expect(whenKind(new Date("2027-03-29T07:00:00Z"), new Date("2027-03-27T10:00:00Z"), TZ)).toBe("weekday");
    expect(whenKind(new Date("2027-03-28T07:00:00Z"), new Date("2027-03-27T10:00:00Z"), TZ)).toBe("tomorrow");
  });

  it("writes the time in the organization's time zone", () => {
    expect(whenText("it", new Date(AT.tomorrow), NOW, "America/New_York", "at")).toBe("domani alle 3:00");
    expect(whenText("en", new Date(AT.tomorrow), NOW, "UTC", "at")).toBe("tomorrow at 8:00");
  });

  it("uses the installation's language for a language without texts", () => {
    expect(whenText("sl", new Date(AT.tomorrow), NOW, TZ, "at")).toBe(whenText("en", new Date(AT.tomorrow), NOW, TZ, "at"));
  });
});

describe("other texts with values", () => {
  for (const language of LANGUAGES)
    it(`${language}: until when, the languages answered in, the official text's language`, () => {
      const o = OTHERS[language]!;
      expect([availableUntilText(language, new Date("2026-12-11T17:00:00Z"), TZ), availableUntilText(language, new Date(AT.one), TZ)]).toEqual(o.until);
      expect([answersOnlyInText(language, ["it", "en"]), answersOnlyInText(language, ["it", "de", "en"])]).toEqual(o.only);
      expect(officialInText(language, "it", "[1] [2]")).toBe(o.official);
    });

  it("names a language in another, else gives its code", () => {
    expect(languageNameIn("it", "sl")).toBe("sloveno");
    expect(languageNameIn("de", "ro")).toBe("Rumänisch");
    expect(languageNameIn("it", "not a code")).toBe("not a code");
  });
});
