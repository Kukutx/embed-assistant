/**
 * Language detection (the model's "Answer in X" hint and the server's own texts), the built-in
 * texts stored by older servers and consoles, and the base answering rules that do not depend on one site.
 */
import { DEFAULT_HANDOFF_MESSAGE } from "@m-ai-a/protocol";
import { describe, expect, it } from "vitest";
import {
  LANGUAGES,
  answerLanguage,
  handoffForeign,
  handoffMessage,
  handoffShown,
  latestLanguage,
  localizedDefault,
  messages,
  statedLanguage,
  storedText,
  textLanguage,
  visitorLanguage,
} from "../src/i18n/messages.js";
import { buildSystemPrompt } from "../src/runs/prompt.js";
import { handoffResult, handoffToolDef } from "../src/runs/tools.js";
import { templateTexts } from "../src/templates/assistants.js";

/** Page, session or widget locales a question may arrive with (none included). */
const LOCALES = ["it-IT", "en", "es-ES", "pt-PT", "fr-FR", "de-DE", "ro", undefined];
const detect = (text: string, locale: string | undefined) => (locale ? textLanguage(text, locale) : textLanguage(text));

describe("language of the question", () => {
  it("does not take Italian with a, e, o, i, 'ce ne' or 'ad es.' for Portuguese, English, French or Spanish", () => {
    const italian = [
      "Tari a rate o in unica soluzione?",
      "Servizio a domicilio o in sede",
      "Pago a mano o online?",
      "Bonus a famiglie con figli a carico",
      "Iscrizione a scuola e mensa",
      "Trasporto scolastico a pagamento o gratuito?",
      "Orari a Natale e Capodanno",
      "scaricare i moduli",
      "tutti i servizi online",
      "elenco i documenti necessari",
      "pagare i tributi a rate",
      "Ce ne sono ancora posti?",
      "Ce ne sono ancora posti disponibili?",
      "ad es. la TARI",
      "Info su la TARI",
      "o la CIE",
      "Una domanda",
      "no grazie",
    ];
    for (const text of italian) for (const locale of LOCALES) expect([null, "it"], `${text} on ${locale}`).toContain(detect(text, locale));
    // Not just unsure: clear Italian is recognized on any page.
    for (const text of ["Tari a rate o in unica soluzione?", "scaricare i moduli", "Ce ne sono ancora posti?", "pagare i tributi a rate"]) {
      for (const locale of LOCALES) expect(detect(text, locale), `${text} on ${locale}`).toBe("it");
    }
  });

  it("recognizes other languages on an Italian page instead of taking them for Italian", () => {
    const cases: [string, string][] = [
      ["Mi hijo necesita transporte escolar", "es"],
      ["Cuanto cuesta la mensa escolar", "es"],
      ["J'ai perdu ma carte d'identité", "fr"],
      ["Il faut payer la TARI ?", "fr"],
      ["le bus 12 passe le dimanche ?", "fr"],
      ["Copilul meu merge la scoala", "ro"],
      ["Bună ziua, cum îmi înscriu copilul la cantina școlii?", "ro"],
      ["Si te bej kerkesen per rezidence", "sq"],
      ["ku e gjej formularin", "sq"],
      ["di ako maka-login", "tl"],
      ["Magandang umaga po, paano ako mag-renew ng ID?", "tl"],
      ["Dzień dobry, gdzie mogę zapłacić podatek?", "pl"],
      ["As a resident here, do I pay?", "en"],
    ];
    for (const [text, language] of cases) {
      expect(textLanguage(text, "it-IT"), text).toBe(language);
      expect(textLanguage(text, "it-IT", "it"), text).toBe(language);
    }
    expect(statedLanguage("Copilul meu merge la scoala", "it-IT")).toBe("Romanian");
    // Server texts: the question's language when the server has texts for it, else the page's.
    expect(answerLanguage("Mi hijo necesita transporte escolar", "it-IT")).toBe("es");
    expect(answerLanguage("Copilul meu merge la scoala", "it-IT")).toBe("it");
  });

  it("takes a conversation's language from the newest visitor message that shows one", () => {
    const zh = "我看不懂意大利语，可以和工作人员说话吗？";
    // Newest first: a visitor who switched to Chinese gets Chinese, although most of what they wrote is Italian.
    expect(latestLanguage([zh, "Vorrei parlare con un operatore", "Quali sono gli orari dell'anagrafe?"], "it")).toBe("zh");
    // A short reply shows no language: the message before it decides.
    expect(latestLanguage(["ok", "Hola, quiero hablar con alguien"], "it")).toBe("es");
    // None shows one: all of them together, else the locale.
    expect(latestLanguage(["ok", "grazie"], "it-IT")).toBe("it");
    expect(latestLanguage([], "de")).toBe("de");
  });

  it("says nothing when a text is too short or shared to tell, and never lets the page decide", () => {
    for (const text of ["una casa", "no", "OK", "Pizza", "Wi-Fi", "e gratuit?", "factura la gaz e prea mare", "Unde e primaria"]) {
      expect(textLanguage(text, "it-IT"), text).toBeNull();
      expect(statedLanguage(text, "it-IT", "it"), text).toBeUndefined();
    }
    // Server texts still need a language: the page, session or widget locale.
    expect(answerLanguage("una casa", "es-ES")).toBe("es");
    expect(answerLanguage("Pizza", "it-IT")).toBe("it");
    expect(answerLanguage("Pizza")).toBe("en");
  });

  it("says nothing for languages it has no row for, instead of a close one", () => {
    for (const text of ["Saya perlu surat keterangan domisili", "Kaip galiu sumokėti mokestį?", "Com puc pagar la taxa d'escombraries?", "Vergini necə ödəyə bilərəm?"]) {
      for (const locale of LOCALES) expect([null, "ca"], `${text} on ${locale}`).toContain(detect(text, locale));
    }
    // Czech and Slovak share words with Polish.
    for (const text of ["mam otazku", "Potrebujem radu", "jak se máte", "Kde je obecný úrad a kedy je otvorený?"]) {
      for (const locale of LOCALES) expect(detect(text, locale), `${text} on ${locale}`).toBeNull();
    }
  });

  it("needs two strong words in a message of one or two words, since one may be a loanword", () => {
    for (const text of ["persona giuridica", "pagina personale", "pedido perdido", "doctor disponible", "Tidak apa", "Kind regards", "Herzlichen Dank", "smart working"]) {
      for (const locale of LOCALES) expect(detect(text, locale), `${text} on ${locale}`).toBeNull();
    }
    expect(answerLanguage("Grazie", "it-IT")).toBe("it");
    // Two words that both belong to the language are enough.
    expect(textLanguage("buongiorno, grazie")).toBe("it");
    expect(textLanguage("muchas gracias", "it-IT")).toBe("es");
  });

  it("says nothing for three words when one belongs to another language", () => {
    for (const text of ["open day scuola", "help desk anagrafe"]) {
      for (const locale of LOCALES) expect(detect(text, locale), `${text} on ${locale}`).toBeNull();
    }
    expect(textLanguage("scaricare i moduli", "en")).toBe("it");
  });

  it("tells Turkish from Romanian: only ș and ț (comma below) are Romanian's own", () => {
    for (const text of ["Şu işe başvurmak istiyorum", "Eşim şu an evde, o gelebilir mi?", "Teşekkürler, iyi işler", "Vergiyi nasıl ödeyebilirim?"]) {
      for (const locale of [...LOCALES, "ro-RO"]) expect([null, "tr"], `${text} on ${locale}`).toContain(detect(text, locale));
      expect(textLanguage(text, "it-IT", "ro"), text).toBe("tr");
    }
    expect(statedLanguage("Şehirde ücretsiz otobüs var mı?", "it-IT")).toBe("Turkish");
    // Romanian typed with cedillas (older keyboards) is still Romanian.
    expect(textLanguage("Ştiţi unde e primăria?", "it-IT")).toBe("ro");
    expect(textLanguage("Aş vrea să plătesc taxa de gunoi", "tr")).toBe("ro");
  });

  it("needs the language to account for the text, not one word of it", () => {
    // Pinyin, Hausa: a word or two that a listed language also has.
    for (const text of ["wo xiang wen yi xia zenme jiao fei", "Ina zan biya haraji?", "ni hao wo yao ban shenfenzheng"]) {
      for (const locale of LOCALES) expect(detect(text, locale), `${text} on ${locale}`).toBeNull();
    }
  });

  it("says nothing when letters no listed language uses outnumber the strong evidence", () => {
    // Slovak: "nie" and "ale" are also Polish.
    for (const locale of LOCALES) expect(detect("Ešte nie, ale čoskoro", locale), String(locale)).toBeNull();
    expect(textLanguage("Moja żona chce zmienić adres")).toBe("pl");
  });

  it("stays fast on long texts without spaces, reading only the beginning", () => {
    const long = ["a".repeat(50_000), "a.".repeat(25_000), "a-b.".repeat(12_500), "!".repeat(50_000), "a/".repeat(25_000), "x@".repeat(25_000)];
    const started = performance.now();
    for (const text of long) {
      textLanguage(text, "it");
      answerLanguage(text, "it");
    }
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(textLanguage("Vorrei sapere come pagare la tassa dei rifiuti. ".repeat(50) + "How can I pay the waste tax? ".repeat(2_000))).toBe("it");
  });

  it("recognizes scripts used by one language", () => {
    expect(statedLanguage("আমি কীভাবে কর দিতে পারি?")).toBe("Bengali");
    expect(statedLanguage("ਮੈਂ ਟੈਕਸ ਕਿਵੇਂ ਭਰਾਂ?")).toBe("Punjabi");
    expect(statedLanguage("මට බද්ද ගෙවන්නේ කෙසේද?")).toBe("Sinhala");
    expect(statedLanguage("நான் வரி எப்படி செலுத்துவது?")).toBe("Tamil");
    expect(textLanguage("Де можна здати старі батарейки? Дякую", "it-IT")).toBe("uk");
    expect(textLanguage("我上周搬到这里，需要办什么手续？", "it-IT")).toBe("zh");
    // Han characters alone may be Japanese.
    expect(textLanguage("市役所")).toBeNull();
    // A Chinese term inside an Italian question.
    expect(textLanguage("Usate l'intelligenza artificiale (人工智能) per rispondere?", "it-IT")).toBe("it");
  });

  it("ignores e-mail and web addresses", () => {
    expect(textLanguage("Il modulo è su https://www.example.org/the-new-form, dove lo invio?", "en")).toBe("it");
    expect([null, "it"]).toContain(textLanguage("Scrivete a ufficio.tributi@example.com o visitate www.example.org", "en"));
    expect(textLanguage("info@example.com")).toBeNull();
  });
});

describe("built-in texts stored by older servers and consoles", () => {
  /** Wordings released servers and consoles stored as the default. */
  const handoffs = [
    DEFAULT_HANDOFF_MESSAGE,
    "I've passed this conversation to our team. Someone will get back to you as soon as possible.",
    "I've passed this conversation to our team.",
    "Ho inoltrato la tua richiesta a un operatore. Ti risponderemo il prima possibile.",
    "Ho inoltrato la tua richiesta a un operatore.",
    "Ho passato la conversazione al nostro team. Ti risponderemo il prima possibile.",
    "Ho passato questa conversazione al nostro team. Qualcuno ti risponderà il prima possibile.",
    "Ho passato questa conversazione al nostro team.",
    "已将你的请求转给人工客服，我们会尽快回复你。",
    "已将你的请求转给工作人员，我们会尽快回复你。",
    "我已把你的请求转给工作人员，我们会尽快回复你。",
    "我已把你的请求转给工作人员。",
    "我已经把这段对话转给我们的团队，会尽快有人回复你。",
    "我已经把这段对话转给我们的团队。",
    "He pasado la conversación a nuestro equipo. Te responderemos lo antes posible.",
    "J'ai transmis la conversation à notre équipe. Nous vous répondrons dès que possible.",
    "Ich habe das Gespräch an unser Team weitergegeben. Wir melden uns so schnell wie möglich.",
  ];
  const refusals = [
    "Mi dispiace, non posso aiutarti con questo. Posso aiutarti in altro modo?",
    "Mi dispiace, su questo non posso aiutarti. Posso esserti utile in altro modo?",
    "抱歉，这个我帮不上忙。还有其他可以帮你的吗？",
  ];

  it("shows each visitor the default in their language, and stores it in English", () => {
    for (const text of handoffs) {
      for (const l of LANGUAGES) expect(localizedDefault(text, l, "handoff"), `${text} for ${l}`).toBe(messages(l).handoff);
      expect(localizedDefault(` ${text}\n`, "it", "handoff")).toBe(messages("it").handoff);
      expect(storedText(text, "handoff"), text).toBe(messages("en").handoff);
    }
    for (const text of refusals) {
      for (const l of LANGUAGES) expect(localizedDefault(text, l, "guardrailRefusal"), `${text} for ${l}`).toBe(messages(l).guardrailRefusal);
      expect(storedText(text, "guardrailRefusal"), text).toBe(messages("en").guardrailRefusal);
    }
    // An earlier built-in wording that a template also uses: the template's text, still per language.
    const shared = "已将对话转给我们的团队，我们会尽快回复你。";
    expect(localizedDefault(shared, "it", "handoff")).not.toBe(shared);
    expect(localizedDefault(shared, "zh", "handoff")).toBe(shared);
  });

  it("keeps the old English default recognized, and every default says a person will reply", () => {
    expect(localizedDefault("I've passed this conversation to our team. Someone will get back to you as soon as possible.", "en", "handoff")).toBe(messages("en").handoff);
    expect(messages("it").handoff).toMatch(/operatore/);
    expect(messages("es").handoff).toMatch(/agente/);
    expect(messages("fr").handoff).toMatch(/conseiller/);
    expect(messages("de").handoff).toMatch(/Mitarbeiter/);
  });

  it("keeps a text the admin wrote as written", () => {
    for (const text of ["Ho inoltrato la tua richiesta a un operatore. Ti richiameremo domani.", "Un testo scritto dal Comune.", "I've passed this conversation to our team!"]) {
      expect(localizedDefault(text, "zh", "handoff")).toBe(text);
      expect(storedText(text, "handoff")).toBe(text);
    }
  });
});

describe("the handoff message in the visitor's language", () => {
  const zh = "我看不懂意大利语，可以和工作人员说话吗？";
  const pt = "Quero falar com uma pessoa, por favor";
  const ru = "Я хочу поговорить с человеком, пожалуйста";
  const own = "Abbiamo inoltrato la richiesta all'Ufficio Relazioni con il Pubblico.";
  const versions = { zh: "已转给市民服务办公室，我们会尽快回复你。", pt: "Encaminhámos o pedido para o gabinete de atendimento.", en: "We passed your request to the public relations office." };
  const message = (main: string, messages: Record<string, string> | undefined, newestFirst: string[], ...locales: (string | undefined)[]) =>
    handoffMessage({ handoff: { message: main, messages } }, visitorLanguage(newestFirst, ...locales));

  it("gives the version in the language the visitor's newest message shows", () => {
    expect(message(own, versions, [zh, "Vorrei parlare con un operatore"], "it")).toBe(versions.zh);
    // Also a language the server has no texts of its own for.
    expect(message(own, versions, [pt], "it-IT")).toBe(versions.pt);
    expect(message(own, { ...versions, ru: "Мы передали ваш запрос." }, [ru], "it-IT")).toBe("Мы передали ваш запрос.");
    expect(message(DEFAULT_HANDOFF_MESSAGE, versions, [pt], "it-IT")).toBe(versions.pt);
    // A short reply shows none: the message before it decides.
    expect(message(own, versions, ["ok", zh], "it")).toBe(versions.zh);
    // The language of all the messages together, when none shows one by itself.
    expect(visitorLanguage(["ok", "grazie"], "it-IT").found).toBe("it");
  });

  /** The admin's text as written, after the line in `language` that says the team's message follows as written (1.0.46). */
  const kept = (language: Parameters<typeof messages>[0], text: string) => `${messages(language).handoffOriginal}\n${text}`;

  it("without a version in that language, keeps the admin's text after one line the visitor can read (1.0.46)", () => {
    const some = { en: versions.en };
    // A text the admin wrote in Italian, to a Chinese visitor: a line in Chinese, then the text as written.
    expect(message(own, some, [zh], "it")).toBe(kept("zh", own));
    expect(message(own, undefined, [zh], "it")).toBe(kept("zh", own));
    expect(message(own, {}, [zh], "it")).toBe(kept("zh", own));
    // The built-in text: in theirs, as before.
    expect(message(DEFAULT_HANDOFF_MESSAGE, some, [zh], "it")).toBe(messages("zh").handoff);
    // A language without server texts and no version: the built-in text in the page's language, as before.
    expect(message(DEFAULT_HANDOFF_MESSAGE, some, [ru], "it-IT")).toBe(messages("it").handoff);
    // ... and a text the admin wrote, as written (the model says it in their language, see handoffForeign).
    expect(message(own, some, [ru], "it-IT")).toBe(own);
    // Portuguese has server texts (1.0.43).
    expect(message(DEFAULT_HANDOFF_MESSAGE, some, [pt], "it-IT")).toBe(messages("pt").handoff);
    expect(message(own, some, [pt], "it-IT")).toBe(kept("pt", own));
    // A blank version (stored outside the API) counts as none.
    expect(message(own, { zh: "  " }, [zh], "it")).toBe(kept("zh", own));
    // The line promises nothing: no reply, time or channel, in any language.
    for (const l of LANGUAGES) expect(messages(l).handoffOriginal, l).not.toBe(messages(l).handoff);
    expect(messages("en").handoffOriginal).not.toMatch(/reply|soon|possible|hour|day|e-?mail|phone/i);
  });

  it("gives the confirmation in parts, each with its language when known, the line apart (1.0.46)", () => {
    const shown = (main: string, mainLanguage: string | null, own: Record<string, string>, said: string[]) =>
      handoffShown({ handoff: { message: main, messages: own }, main_language: mainLanguage }, visitorLanguage(said, "it-IT"));
    const lead = { text: messages("zh").handoffOriginal, lang: "zh" };
    // An Italian text to a Chinese visitor: the line in Chinese, then the text in Italian; the message is both.
    expect(shown(own, "it", {}, [zh])).toEqual({ message: kept("zh", own), lang: "it", lead });
    // Its language from its own words first: an English text on an Italian assistant.
    expect(shown(versions.en, "it", {}, [zh])).toEqual({ message: kept("zh", versions.en), lang: "en", lead });
    // As written to an Italian visitor, the admin's version in theirs, the built-in text in theirs: one part.
    expect(shown(own, "it", {}, ["Vorrei parlare con un operatore"])).toEqual({ message: own, lang: "it" });
    expect(shown(own, "it", versions, [zh])).toEqual({ message: versions.zh, lang: "zh" });
    expect(shown(own, "it", versions, [pt])).toEqual({ message: versions.pt, lang: "pt" });
    expect(shown(DEFAULT_HANDOFF_MESSAGE, "it", {}, [zh])).toEqual({ message: messages("zh").handoff, lang: "zh" });
    expect(shown("   ", "it", {}, [zh])).toEqual({ message: messages("zh").handoff, lang: "zh" });
    // A language without server texts: as written, in its own language.
    expect(shown(own, "it", {}, [ru])).toEqual({ message: own, lang: "it" });
    // Nothing tells the text's language: none claimed.
    expect(shown("06 1234567", null, {}, [zh])).toEqual({ message: "06 1234567" });
    // The same message as handoffMessage gives.
    for (const said of [[zh], [ru], ["ok"], ["Vorrei parlare con un operatore"]])
      expect(shown(own, "it", {}, said).message).toBe(message(own, {}, said, "it-IT"));
  });

  it("keeps the admin's wording, which may say what to do, and adds the line only for visitors of another language: it, en, zh (1.0.46)", () => {
    const it = "Non rispondiamo in chat: compila il modulo al link qui sotto, oppure chiama lo 06 1234567 dalle 9 alle 13.";
    const en = "We do not answer in the chat: fill in the form at the link below, or call 06 1234567 from 9 to 13.";
    const zhText = "我们不在聊天中回复：请填写下面链接中的表格，或在9点至13点拨打06 1234567。";
    const ask = { it: "Vorrei parlare con un operatore, per favore", en: "I would like to talk to a person, please", zh: "我看不懂意大利语，可以和工作人员说话吗？" };
    const of = (main: string, mainLanguage: string | null, said: string) =>
      handoffMessage({ handoff: { message: main, messages: {} }, main_language: mainLanguage }, visitorLanguage([said], "it-IT"));
    // In Italian: as written for an Italian visitor; for English and Chinese visitors, their line, then the text unchanged.
    expect(of(it, "it", ask.it)).toBe(it);
    expect(of(it, "it", ask.en)).toBe(kept("en", it));
    expect(of(it, "it", ask.zh)).toBe(kept("zh", it));
    // In English: as written for an English visitor, after the line in Italian or Chinese for the others.
    expect(of(en, "en", ask.en)).toBe(en);
    expect(of(en, "en", ask.it)).toBe(kept("it", en));
    expect(of(en, "en", ask.zh)).toBe(kept("zh", en));
    // In Chinese: as written for a Chinese visitor.
    expect(of(zhText, "zh", ask.zh)).toBe(zhText);
    expect(of(zhText, "zh", ask.it)).toBe(kept("it", zhText));
    // The visitor's language unsure: as written.
    expect(of(it, "it", "ok")).toBe(it);
  });

  it("a blank main text gives the built-in confirmation in the visitor's language, never the line before nothing (1.0.46)", () => {
    const blank = (said: string[], mainLanguage: string | null = "it") => {
      const a = { handoff: { message: "   ", messages: {} }, main_language: mainLanguage };
      const visitor = visitorLanguage(said, "it-IT");
      const text = handoffMessage(a, visitor);
      return { text, foreign: handoffForeign(a, visitor, text) };
    };
    expect(blank(["Vorrei parlare con un operatore"])).toEqual({ text: messages("it").handoff, foreign: false });
    expect(blank(["I would like to talk to a person, please"])).toEqual({ text: messages("en").handoff, foreign: false });
    expect(blank([zh])).toEqual({ text: messages("zh").handoff, foreign: false });
    expect(blank([zh], null)).toEqual({ text: messages("zh").handoff, foreign: false });
    expect(blank([])).toEqual({ text: messages("it").handoff, foreign: false });
    // A language without server texts: the page's, and the model says it in theirs.
    expect(blank([ru])).toEqual({ text: messages("it").handoff, foreign: true });
    for (const l of LANGUAGES) expect(blank([zh]).text).not.toContain(messages(l).handoffOriginal);
  });

  it("reads the main text's language from its own words first, then from the main texts' language (1.0.46)", () => {
    const words = "Una persona dell'Ufficio relazioni con il pubblico le risponderà qui.";
    const of = (main: string, mainLanguage: string | null, said: string) =>
      handoffMessage({ handoff: { message: main, messages: {} }, main_language: mainLanguage }, visitorLanguage([said], "it-IT"));
    const english = "I would like to talk to a person, please";
    const italian = "Vorrei parlare con un operatore, per favore";
    // Italian words, main texts named English (a mistake): the words decide.
    expect(of(words, "en", english)).toBe(kept("en", words));
    expect(of(words, "en", italian)).toBe(words);
    expect(of(words, null, english)).toBe(kept("en", words));
    // Too short to tell: the main texts' language decides; none named: as written.
    expect(of("OK!", "it", english)).toBe(kept("en", "OK!"));
    expect(of("OK!", "en", english)).toBe("OK!");
    expect(of("OK!", null, english)).toBe("OK!");
  });

  it("the button and the model's handoff give a visitor the same text, also after a reply that shows no language (1.0.46)", () => {
    // The button reads the last messages; the model's run, the question's language for its own texts ("ok": the page's).
    const button = visitorLanguage(["ok", zh], "it-IT");
    const run = { language: answerLanguage("ok", "it-IT"), found: visitorLanguage(["ok", zh], "it-IT").found };
    expect(run).toEqual({ language: "it", found: "zh" });
    for (const main of [DEFAULT_HANDOFF_MESSAGE, own]) {
      const a = { handoff: { message: main, messages: {} }, main_language: "it" };
      expect(handoffMessage(a, run), main).toBe(handoffMessage(a, button));
      expect(handoffForeign(a, run, handoffMessage(a, run)), main).toBe(false);
    }
    expect(handoffMessage({ handoff: { message: DEFAULT_HANDOFF_MESSAGE, messages: {} } }, run)).toBe(messages("zh").handoff);
  });

  it("tells the model to speak only when the text the visitor sees is in a language the server has none of (1.0.46)", () => {
    const assistant = { handoff: { message: own, messages: { zh: versions.zh } }, main_language: "it" };
    const shown = (said: string[]) => {
      const visitor = visitorLanguage(said, "it-IT");
      const text = handoffMessage(assistant, visitor);
      return { text, foreign: handoffForeign(assistant, visitor, text) };
    };
    // Russian: no server texts, no version: the Italian text, and the model says only that the team was notified.
    expect(shown([ru])).toEqual({ text: own, foreign: true });
    const told = handoffResult(own, null, statedLanguage(ru, "it-IT"), true);
    expect(told).toMatch(
      /It is in another language than the user's: tell them once, in one short sentence in Russian, the language of their question, only that the team has been notified\. Add nothing it does not say \(no reply, time or channel of your own\), do not translate the rest of it\. If the user asked only for a person, write nothing more than that sentence\./,
    );
    expect(told).not.toMatch(/will reply/);
    // The default tool text is unchanged.
    expect(handoffResult(own, null, "Italian")).toBe(
      `The team has been notified. The user already sees this confirmation in the chat: "${own}". Do not repeat, paraphrase or translate it. If the user asked only for a person, write nothing more. If they also asked something else, answer only that, in Italian, the language of their question.`,
    );
    // Their version, the line in theirs, an Italian visitor, or a language nothing shows: nothing to add.
    expect(shown([zh])).toEqual({ text: versions.zh, foreign: false });
    expect(shown(["I would like to talk to a person, please"])).toEqual({ text: kept("en", own), foreign: false });
    expect(shown(["Vorrei parlare con un operatore"])).toEqual({ text: own, foreign: false });
    expect(shown(["ok"])).toEqual({ text: own, foreign: false });
    // The built-in text stored as the main message reaches a Russian visitor in the page's language: told in Russian too.
    const builtIn = { handoff: { message: DEFAULT_HANDOFF_MESSAGE, messages: {} }, main_language: null };
    const visitor = visitorLanguage([ru], "it-IT");
    expect(handoffMessage(builtIn, visitor)).toBe(messages("it").handoff);
    expect(handoffForeign(builtIn, visitor, messages("it").handoff)).toBe(true);
    // In a language with server texts it is already theirs.
    const chinese = visitorLanguage([zh], "it-IT");
    expect(handoffForeign(builtIn, chinese, handoffMessage(builtIn, chinese))).toBe(false);
  });

  it("takes the page's language only when the messages could be in it or have no words, a region counting as its language", () => {
    // Nothing written yet (the handoff button), or nothing but digits or an address: the locales, in order.
    expect(message(own, versions, [], "zh-CN", "it")).toBe(versions.zh);
    expect(message(own, versions, ["12345"], "pt-BR", "it")).toBe(versions.pt);
    expect(message(own, versions, ["mario.rossi@example.com"], "zh-Hans-CN")).toBe(versions.zh);
    // Short words the detection reads as possibly the page's language.
    expect(message(own, { it: "Testo in italiano." }, ["sì"], "it")).toBe("Testo in italiano.");
    expect(message(own, versions, ["好的"], "zh-CN", "it")).toBe(versions.zh);
    // "好的" could be Chinese or Japanese, not Italian: no version, although the page is Italian.
    expect(message(own, { it: "Testo in italiano." }, ["好的"], "it")).toBe(own);
  });

  it("never picks a version for a language nothing showed", () => {
    // Nothing to go by: the server's own texts fall back to English, a version in English is not taken.
    expect(visitorLanguage([]).found).toBeNull();
    expect(visitorLanguage([], undefined).language).toBe("en");
    expect(message(own, versions, [])).toBe(own);
    // A word that shows no language is not the page's: "ok" on a Portuguese page.
    expect(message(own, versions, ["ok"], "pt-BR")).toBe(own);
    // Russian on an Italian page: the server's texts are Italian, but an Italian version is not Russian.
    expect(visitorLanguage([ru], "it-IT")).toEqual({ language: "it", found: "ru" });
    expect(message(own, { it: "Testo in italiano." }, [ru], "it-IT")).toBe(own);
    expect(visitorLanguage([pt], "it-IT")).toEqual({ language: "pt", found: "pt" });
    // Languages the detection does not tell (Indonesian, Hindi, Amharic): not the page's.
    const local = { it: "Testo in italiano.", zh: versions.zh };
    expect(message(own, local, ["Saya mau bicara dengan petugas"], "it")).toBe(own);
    expect(message(own, local, ["मैं किसी व्यक्ति से बात करना चाहता हूँ"], "it")).toBe(own);
    expect(message(own, local, ["ሰው ማናገር እፈልጋለሁ"], "zh-CN")).toBe(own);
    // A locale that is no language code is skipped for the next one.
    expect(message(own, versions, [], "constructor")).toBe(own);
    expect(message(own, versions, [], "constructor", "zh-CN")).toBe(versions.zh);
    // A language that is not one of the stored object's own keys.
    for (const found of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect(handoffMessage({ handoff: { message: own, messages: versions } }, { language: "it", found })).toBe(own);
  });

  it("keeps the server's own texts in the language they had before", () => {
    const inputs: [string[], (string | undefined)[], string][] = [
      [[zh, "Vorrei parlare con un operatore"], ["it"], "zh"],
      [["ok", "Hola, quiero hablar con alguien"], ["it"], "es"],
      [[ru], ["it-IT"], "it"],
      [[pt], ["it-IT"], "pt"],
      [["好的"], ["it"], "it"],
      [[], ["de"], "de"],
      [["Pizza"], [], "en"],
      [["ok"], ["pt-BR", "it"], "pt"],
      [["ok"], ["ru-RU", "it"], "it"],
      [["Saya mau bicara dengan petugas"], ["fr"], "fr"],
    ];
    for (const [texts, locales, language] of inputs) {
      expect(visitorLanguage(texts, ...locales).language, texts.join(" | ")).toBe(language);
      expect(latestLanguage(texts, ...locales), texts.join(" | ")).toBe(language);
    }
  });
});

describe("base answering rules", () => {
  const base = { assistantName: "Assistant", instructions: "", groundedOnly: true };
  const tools = { search: true, handoff: true, actions: true };

  it("never treats placeholders of masked data as data, and points to the official channel", () => {
    const system = buildSystemPrompt({ ...base, tools, masked: true });
    expect(system).toContain("[email]");
    expect(system).toMatch(/never use it as data[^.]*tool arguments/i);
    expect(system).toMatch(/cannot be shared in this chat[^.]*official form or channel/);
    expect(system).toMatch(/Never promise to contact the user through a hidden/);
    expect(system).not.toMatch(/as if it had been given/);
    expect(buildSystemPrompt({ ...base, tools })).not.toContain("[email]");
  });

  it("hands over at once on a request for a person, offers it for an office, answers questions about an office", () => {
    const system = buildSystemPrompt({ ...base, tools: { search: true, handoff: true, actions: false } });
    expect(system).toMatch(/explicitly asks to talk to or write to a person[^.]*call handoff_to_human right away/);
    // Asking for an office is not refused: its contacts, and the offer of a person.
    expect(system).toMatch(/ask to talk to or write to an office or service, give its official contacts[^.]*offer to pass the request to a person/);
    expect(system).toMatch(/after an offer only if the user accepts/);
    expect(system).toMatch(/question about an office[^.]*is not a request for a person: answer it/);
    expect(buildSystemPrompt(base)).not.toContain("handoff_to_human");
  });

  it("asks for links with descriptive text, the main action alone on its line (shown as a button)", () => {
    const system = buildSystemPrompt(base);
    expect(system).toMatch(/link as Markdown with short text, in the language of your answer.*never a bare address and never text like "click here"/);
    expect(system).toMatch(/one main action.*alone on a line of its own/);
    // A short example with the line break: the link on the line after the sentence, inside the same rule.
    expect(system).toContain("for example:\n  You can book here:\n  [Book an appointment](https://…)\n- ");
  });

  it("gives the hand-off tool the same rule as the prompt: offer first unless a person was asked for", () => {
    expect(handoffToolDef.description).toMatch(/right away when the user explicitly asks for a person/);
    expect(handoffToolDef.description).toMatch(/offer it first and use it only if they accept/);
    expect(handoffToolDef.description).not.toMatch(/Use it when[^.]*or when you cannot solve/);
  });

  it("answers in the question's language with a rule that names no site or language", () => {
    const system = buildSystemPrompt(base);
    expect(system).toContain("same language as the user's latest message");
    expect(system).not.toMatch(/Italian|Romanian|Comune/);
    expect(system).toContain("Do not take back");
    expect(system).toContain("conditions or limits");
  });
});

describe("earlier template wordings", () => {
  // Handoff texts of the customer-support, IT helpdesk and HR templates in 1.0.28–1.0.40.
  const OLD = [
    "Ho passato la conversazione al servizio clienti. Ti risponderemo il prima possibile.",
    "Ho passato la richiesta al team IT. Ti risponderanno il prima possibile.",
    "Ho passato la richiesta all'ufficio del personale. Ti risponderanno il prima possibile.",
  ];
  it("give each visitor the template's current text", () => {
    for (const old of OLD) {
      const group = templateTexts().groups.find((g) => g.key === "handoff" && g.earlier.includes(old));
      expect(group, old).toBeDefined();
      for (const l of ["en", "it", "zh"] as const) expect(localizedDefault(old, l, "handoff")).toBe(group!.own[l] ?? messages(l).handoff);
      expect(localizedDefault(old, "it", "handoff")).not.toBe(old);
    }
  });
});
