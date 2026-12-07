/**
 * Language detection (the model's "Answer in X" hint and the server's own texts), the built-in
 * texts stored by older servers and consoles, and the base answering rules that do not depend on one site.
 */
import { DEFAULT_HANDOFF_MESSAGE } from "@embed-assistant/protocol";
import { describe, expect, it } from "vitest";
import {
  LANGUAGES,
  answerLanguage,
  handoffMessage,
  latestLanguage,
  localizedDefault,
  messages,
  statedLanguage,
  storedText,
  textLanguage,
  visitorLanguage,
} from "../src/i18n/messages.js";
import { buildSystemPrompt } from "../src/runs/prompt.js";
import { handoffToolDef } from "../src/runs/tools.js";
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

  it("without a version in that language, gives the main message as before", () => {
    const some = { en: versions.en };
    // A text the admin wrote: as written; the built-in text: in the visitor's language.
    expect(message(own, some, [zh], "it")).toBe(own);
    expect(message(DEFAULT_HANDOFF_MESSAGE, some, [zh], "it")).toBe(messages("zh").handoff);
    expect(message(own, undefined, [zh], "it")).toBe(own);
    expect(message(own, {}, [zh], "it")).toBe(own);
    // A language without server texts and no version: the built-in text in the page's language, as before.
    expect(message(DEFAULT_HANDOFF_MESSAGE, some, [ru], "it-IT")).toBe(messages("it").handoff);
    // Portuguese has server texts (1.0.44): the built-in text in Portuguese.
    expect(message(DEFAULT_HANDOFF_MESSAGE, some, [pt], "it-IT")).toBe(messages("pt").handoff);
    // A blank version (stored outside the API) counts as none.
    expect(message(own, { zh: "  " }, [zh], "it")).toBe(own);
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
