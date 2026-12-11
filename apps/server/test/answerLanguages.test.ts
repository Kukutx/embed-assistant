/**
 * The language of an answer (1.0.47): the visitor's, exactly as before, or only a widget's listed languages; and the
 * check of a list against the widget's main language.
 */
import type { AnswerLanguages } from "@m-ai-a/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { answerLanguagesProblem, chooseLanguage, englishName } from "../src/i18n/answerLanguages.js";
import { answerLanguage, setDefaultLanguage, statedLanguage, visitorLanguage } from "../src/i18n/messages.js";

const list = (...codes: string[]): AnswerLanguages => ({ mode: "list", list: codes, sourceNote: false });

/** Questions in the languages the detector tells, close ones and ones too short to tell. */
const CORPUS = [
  "Quali sono gli orari dell'anagrafe?",
  "Tari a rate o in unica soluzione?",
  "Ce ne sono ancora posti?",
  "Vorrei parlare con un operatore",
  "no grazie",
  "Una domanda",
  "Mi hijo necesita transporte escolar",
  "Necesito hablar con una persona",
  "¿Dónde está el ayuntamiento?",
  "Como posso pagar a taxa do lixo?",
  "Preciso de renovar o meu cartão de cidadão",
  "Copilul meu merge la scoala",
  "Bună ziua, cum îmi înscriu copilul la cantina școlii?",
  "Unde e primaria",
  "e gratuit?",
  "factura la gaz e prea mare",
  "Wie kann ich die Müllgebühr bezahlen?",
  "Bonjour, où est la mairie ?",
  "As a resident here, do I pay?",
  "Dzień dobry, gdzie mogę zapłacić podatek?",
  "我看不懂意大利语，可以和工作人员说话吗？",
  "市役所",
  "Как оплатить налог?",
  "Saya perlu surat keterangan domisili",
  "info@example.com",
  "ok",
  "Pizza",
  "",
];
const PAGES = ["it-IT", "en", "es-ES", "pt-BR", "de-DE", "ro", "zh-CN", undefined];
const SESSIONS = [undefined, "it", "de-DE", "pt-BR"];
const WIDGETS = [undefined, "it", "en", "fr"];
const EARLIER = [[], ["Hola, quiero hablar con alguien"], ["ok"], ["Vorrei parlare con un operatore", "Wo ist das Bürgeramt?"]];

/** No policy, or visitor mode (a list or the note change nothing there). */
const VISITOR_POLICIES: (AnswerLanguages | null | undefined)[] = [null, undefined, { mode: "visitor", list: [], sourceNote: false }, { mode: "visitor", list: ["de"], sourceNote: true }];

afterEach(() => setDefaultLanguage("en"));

describe("visitor mode", () => {
  it("chooses exactly as before 1.0.47, with the locales in the order page, session, widget", () => {
    let compared = 0;
    for (const question of CORPUS)
      for (const page of PAGES)
        for (const session of SESSIONS)
          for (const widget of WIDGETS)
            for (const earlier of EARLIER) {
              const newestFirst = [question, ...earlier];
              const locales = [page, session, widget];
              const visitor = visitorLanguage(newestFirst, ...locales);
              const before = { language: answerLanguage(question, ...locales), conversation: visitor.language, found: visitor.found, stated: statedLanguage(question, ...locales) };
              const where = { page, session, widget };
              for (const policy of VISITOR_POLICIES) {
                const c = chooseLanguage(policy, newestFirst, where);
                expect({ language: c.language, conversation: c.conversation, found: c.found, stated: c.stated }, `${question} | ${earlier.join(" | ")} | ${page} ${session} ${widget}`).toEqual(before);
                expect(c.outside).toBe(false);
                compared++;
              }
            }
    expect(compared).toBeGreaterThan(10_000);
  }, 180_000);

  it("keeps a caller's choice when given what it passed before (the executor: the session's locale, else the widget's)", () => {
    // The executor read the question with the page's locale and `job.locale` (the session's, else the widget's).
    const jobLocale = "pt-BR";
    const latest = ["ok", "Hola, quiero hablar con alguien"];
    const c = chooseLanguage(null, latest, { page: "it-IT", session: jobLocale });
    expect(c.language).toBe(answerLanguage("ok", "it-IT", jobLocale));
    expect(c.found).toBe(visitorLanguage(latest, "it-IT", jobLocale).found);
    expect(c.stated).toBe(statedLanguage("ok", "it-IT", jobLocale));
  });

  it("gives the conversation's language as the handoff and the draft read it today: the newest message that shows one", () => {
    const german = ["ok", "Wie kann ich die Müllgebühr bezahlen?"];
    expect(chooseLanguage(null, german, { page: "it-IT" })).toMatchObject({ language: "it", conversation: "de", found: "de" });
    expect(chooseLanguage(null, ["ok", "Bonjour, où est la mairie ?"], { page: "it-IT" })).toMatchObject({ language: "it", conversation: "fr", found: "fr" });
    expect(chooseLanguage(null, ["?", "Necesito hablar con una persona"], { page: "it-IT" })).toMatchObject({ conversation: "it", found: null });
  });

  it("names the question's language as the answer's code when it shows one, else the server texts' language", () => {
    expect(chooseLanguage(null, ["Copilul meu merge la scoala"], { page: "it-IT" })).toMatchObject({ language: "it", code: "ro", name: "Romanian", stated: "Romanian" });
    expect(chooseLanguage(null, ["Wie kann ich die Müllgebühr bezahlen?"], { page: "it-IT" })).toMatchObject({ language: "de", code: "de", name: "German", stated: "German" });
    expect(chooseLanguage(null, ["ok"], { page: "it-IT" })).toMatchObject({ language: "it", code: "it", name: "Italian", stated: undefined });
    expect(chooseLanguage(null, [])).toMatchObject({ language: "en", code: "en", found: null, stated: undefined, outside: false });
  });
});

describe("list mode", () => {
  it("answers in a listed language the question is written in", () => {
    expect(chooseLanguage(list("it", "de"), ["Wie kann ich die Müllgebühr bezahlen?"], { page: "it-IT" })).toEqual({ language: "de", conversation: "de", code: "de", name: "German", found: "de", stated: "German", outside: false });
    expect(chooseLanguage(list("it", "es"), ["Mi hijo necesita transporte escolar"], { page: "it-IT" })).toMatchObject({ code: "es", outside: false });
    expect(chooseLanguage(list("it", "pt"), ["Como posso pagar a taxa do lixo?"], { page: "it-IT" })).toMatchObject({ code: "pt", outside: false });
    // Romanian has no server texts: those come in DEFAULT_LANGUAGE (en here).
    expect(chooseLanguage(list("it", "ro"), ["Copilul meu merge la scoala"], { page: "it-IT" })).toMatchObject({ language: "en", code: "ro", name: "Romanian", found: "ro", stated: "Romanian", outside: false });
    expect(chooseLanguage(list("de", "it"), ["Vorrei parlare con un operatore"], { page: "de-DE", session: "de" })).toMatchObject({ code: "it", outside: false });
  });

  it("when unsure and nothing else tells, takes the page's language if listed, else the session's, else the first, and gives no note", () => {
    // Words of no language the detector knows, or of languages not listed.
    for (const question of ["ok", "Pizza", "Kde je obecný úrad a kedy je otvorený?", "市役所", ""]) {
      expect(chooseLanguage(list("it", "de", "en"), [question], { page: "de-AT", session: "en", widget: "it" }), question).toMatchObject({ code: "de", outside: false });
      expect(chooseLanguage(list("it", "de", "en"), [question], { page: "fr-FR", session: "en-GB", widget: "it" }), question).toMatchObject({ code: "en", outside: false });
      expect(chooseLanguage(list("it", "de", "en"), [question], { page: "fr-FR", session: "fr", widget: "de" }), question).toMatchObject({ code: "it", outside: false });
      expect(chooseLanguage(list("it", "de"), [question]), question).toEqual({ language: "it", conversation: "it", code: "it", name: "Italian", found: "it", stated: "Italian", outside: false });
    }
  });

  it("when unsure, keeps the language of the visitor's newest earlier message in a listed language", () => {
    const german = "Wie kann ich die Müllgebühr bezahlen?";
    for (const question of ["Und online?", "Wo genau?", "danke", "ok", "Pizza", "?"])
      expect(chooseLanguage(list("it", "de"), [question, german], { page: "it-IT", session: "it" }), question).toMatchObject({ language: "de", conversation: "de", code: "de", stated: "German", outside: false });
    // The newest listed one decides; one in a language not listed is passed over.
    expect(chooseLanguage(list("it", "de"), ["ok", "Quali sono gli orari dell'anagrafe?", german], { page: "de-DE" })).toMatchObject({ code: "it" });
    expect(chooseLanguage(list("it", "de"), ["ok", "Bonjour, où est la mairie ?", german], { page: "it-IT" })).toMatchObject({ code: "de", outside: false });
    // A question that shows its language is not overruled by earlier ones.
    expect(chooseLanguage(list("it", "de"), ["Quali sono gli orari dell'anagrafe?", german])).toMatchObject({ code: "it" });
  });

  it("when unsure, takes a listed language the question could be in: the page's or the session's first, else in the list's order", () => {
    for (const question of ["市役所", "税金", "垃圾税"]) {
      expect(chooseLanguage(list("it", "zh"), [question], { page: "it-IT" }), question).toMatchObject({ code: "zh", stated: "Chinese", outside: false });
      expect(chooseLanguage(list("it", "ja"), [question], { page: "it-IT" }), question).toMatchObject({ code: "ja", outside: false });
      expect(chooseLanguage(list("it"), [question], { page: "it-IT" }), question).toMatchObject({ code: "it", outside: false });
    }
    expect(chooseLanguage(list("it", "es", "pt", "ro"), ["Obrigado"], { page: "it-IT" })).toMatchObject({ code: "pt", outside: false });
    expect(chooseLanguage(list("it", "es", "pt", "ro"), ["Gracias"], { page: "it-IT" })).toMatchObject({ code: "es", outside: false });
    expect(chooseLanguage(list("it", "de", "en"), ["grazie"], { page: "de-AT", session: "de" })).toMatchObject({ code: "it", outside: false });
    // Romanian, Italian, Spanish or Portuguese: the page's, else the session's, else the list's first of them.
    const close = "e gratuit?";
    expect(chooseLanguage(list("it", "es", "pt", "ro"), [close], { page: "ro-RO", session: "es" })).toMatchObject({ code: "ro" });
    expect(chooseLanguage(list("it", "es", "pt", "ro"), [close], { page: "fr-FR", session: "es" })).toMatchObject({ code: "es" });
    expect(chooseLanguage(list("de", "pt", "es", "ro"), [close], { page: "fr-FR" })).toMatchObject({ code: "pt" });
  });

  it("when clearly in another language, takes the page's language if listed, else the first, and says it is outside the list", () => {
    const german = "Wie kann ich die Müllgebühr bezahlen?";
    expect(chooseLanguage(list("it", "en"), [german], { page: "en-GB", session: "it" })).toMatchObject({ code: "en", outside: true });
    expect(chooseLanguage(list("it", "en"), [german], { page: "fr-FR", session: "en" })).toEqual({ language: "it", conversation: "it", code: "it", name: "Italian", found: "it", stated: "Italian", outside: true });
    expect(chooseLanguage(list("it", "en"), [german])).toMatchObject({ code: "it", outside: true });
    expect(chooseLanguage(list("it"), ["我看不懂意大利语，可以和工作人员说话吗？"], { page: "it-IT" })).toMatchObject({ code: "it", outside: true });
  });

  it("does not take a question in Romanian, Spanish or Portuguese for Italian", () => {
    for (const question of [
      "Copilul meu merge la scoala",
      "Bună ziua, cum îmi înscriu copilul la cantina școlii?",
      "Unde e primaria",
      "Cum pot plăti impozitul pe casă?",
      "Mi hijo necesita transporte escolar",
      "Necesito hablar con una persona",
      "Como posso pagar a taxa do lixo?",
      "Preciso de renovar o meu cartão de cidadão",
    ])
      for (const page of ["it-IT", "it", undefined]) expect(chooseLanguage(list("it"), [question], { page, session: "it" }), `${question} on ${page}`).toMatchObject({ code: "it", outside: true });
  });

  it("never says an Italian question is outside an Italian list, on any page", () => {
    for (const question of ["Quali sono gli orari dell'anagrafe?", "Tari a rate o in unica soluzione?", "Ce ne sono ancora posti?", "Vorrei parlare con un operatore", "no grazie", "Una domanda", "Pago a mano o online?", "o la CIE"])
      for (const page of PAGES) expect(chooseLanguage(list("it"), [question], { page }), `${question} on ${page}`).toMatchObject({ code: "it", outside: false });
  });

  it("reads the question's language from its words, not from the page", () => {
    // On an Italian page these are too close to Italian to tell; their words alone tell.
    expect(chooseLanguage(null, ["Unde e primaria"], { page: "it-IT" })).toMatchObject({ code: "it", stated: undefined });
    expect(chooseLanguage(list("it", "ro"), ["Unde e primaria"], { page: "it-IT" })).toMatchObject({ code: "ro", outside: false });
    expect(chooseLanguage(list("it", "es"), ["Necesito hablar con una persona"], { page: "it-IT" })).toMatchObject({ code: "es", outside: false });
    // A German page does not make an Italian question German.
    expect(chooseLanguage(list("de", "it"), ["Dove si trova il comune?"], { page: "de-DE" })).toMatchObject({ code: "it", outside: false });
  });

  it("says a question is outside the list only by its own words", () => {
    expect(chooseLanguage(list("it"), ["ok", "Wie kann ich die Müllgebühr bezahlen?"], { page: "it-IT" })).toMatchObject({ code: "it", outside: false });
    expect(chooseLanguage(list("it", "de"), ["Bonjour, où est la mairie ?", "Wie kann ich die Müllgebühr bezahlen?"], { page: "it-IT" })).toMatchObject({ code: "it", outside: true });
  });

  it("gives a language without server texts its name, and the server's texts in the default language", () => {
    setDefaultLanguage("it");
    expect(chooseLanguage(list("sl", "it"), ["ok"])).toEqual({ language: "it", conversation: "it", code: "sl", name: "Slovenian", found: "sl", stated: "Slovenian", outside: false });
    expect(chooseLanguage(list("ro"), ["ok"])).toMatchObject({ language: "it", code: "ro", name: "Romanian" });
    setDefaultLanguage("de");
    expect(chooseLanguage(list("sl"), ["ok"]).language).toBe("de");
    expect(englishName("sl")).toBe("Slovenian");
    expect(englishName("it")).toBe("Italian");
    expect(englishName("tl")).toBe("Tagalog (Filipino)");
    expect(englishName("qq")).toBe("qq");
  });

  it("answers as the visitor's when a stored list is empty", () => {
    const c = chooseLanguage({ mode: "list", list: [], sourceNote: false }, ["Wie kann ich die Müllgebühr bezahlen?"], { page: "it-IT" });
    expect(c).toEqual(chooseLanguage(null, ["Wie kann ich die Müllgebühr bezahlen?"], { page: "it-IT" }));
  });
});

describe("answerLanguagesProblem", () => {
  const visitor: AnswerLanguages = { mode: "visitor", list: [], sourceNote: true };

  it("needs the widget's main language first in the list", () => {
    const problem = { path: "answerLanguages.list", message: "start the list with the widget's main language (it), or change it", code: "custom", reason: "languages_default" };
    expect(answerLanguagesProblem({ answerLanguages: list("de", "en"), defaultLocale: "it" }, "en")).toEqual(problem);
    expect(answerLanguagesProblem({ answerLanguages: list("de", "it"), defaultLocale: "it" }, "en")).toEqual(problem);
    expect(answerLanguagesProblem({ answerLanguages: list("it", "de"), defaultLocale: "it" }, "en")).toBeNull();
    // A regional tag saved by an older release reads as its language.
    expect(answerLanguagesProblem({ answerLanguages: list("pt"), defaultLocale: "pt-BR" }, "en")).toBeNull();
  });

  it("reads an automatic widget language as the installation's", () => {
    expect(answerLanguagesProblem({ answerLanguages: list("it"), defaultLocale: null }, "it")).toBeNull();
    expect(answerLanguagesProblem({ answerLanguages: list("it"), defaultLocale: null }, "de")?.reason).toBe("languages_default");
    expect(answerLanguagesProblem({ answerLanguages: list("it", "de"), defaultLocale: null }, "de")?.reason).toBe("languages_default");
    expect(answerLanguagesProblem({ answerLanguages: list("de", "it"), defaultLocale: null }, "de")).toBeNull();
  });

  it("has nothing to check in visitor mode", () => {
    expect(answerLanguagesProblem({ answerLanguages: visitor, defaultLocale: "it" }, "en")).toBeNull();
    expect(answerLanguagesProblem({ answerLanguages: { ...visitor, list: ["de"] }, defaultLocale: "it" }, "en")).toBeNull();
  });
});
