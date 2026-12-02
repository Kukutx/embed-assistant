/**
 * Texts the server itself writes into a conversation (offline extractive answers, refusals,
 * failures), in the language of the run, and short texts for the team (reply drafts). Texts an
 * admin stored on an assistant (guardrail messages, handoff message...) are used as written,
 * except the built-in defaults, which are replaced by the ones here.
 */
import { DEFAULT_HANDOFF_MESSAGE, DEFAULT_REFUSAL_MESSAGE, DEFAULT_SUPPORT_MESSAGE } from "@embed-assistant/protocol";

export const LANGUAGES = ["en", "it", "zh", "es", "fr", "de"] as const;
export type Language = (typeof LANGUAGES)[number];

/** Codes of run.failed events that carry a server-written message. */
export type FailureCode = "model_error" | "timeout" | "internal_error" | "executor_lost";

export interface Messages {
  extractiveIntro: string;
  extractiveNothing: string;
  refusal: string;
  failed: Record<FailureCode, string>;
  /** Defaults of assistant settings, used when the assistant keeps the English default. */
  handoff: string;
  guardrailRefusal: string;
  guardrailSupport: string;
  /** Reply drafts: the placeholder example the model is shown, and why no draft could be written. */
  draftPlaceholder: string;
  draftNeedsModel: string;
  draftNoVisitor: string;
  draftFailed: string;
}

const MESSAGES: Record<Language, Messages> = {
  en: {
    extractiveIntro: "Here is what I found in the documentation:",
    extractiveNothing:
      "I couldn't find anything about that in the documentation I have access to. Try rephrasing your question, or contact the support team.",
    refusal: "Sorry, I can't help with that request.",
    failed: {
      model_error: "The AI service is temporarily unavailable. Please try again in a moment.",
      timeout: "The answer took too long. Please try again.",
      internal_error: "Something went wrong while answering. Please try again.",
      executor_lost: "The answer was interrupted. Please try again.",
    },
    handoff: DEFAULT_HANDOFF_MESSAGE,
    guardrailRefusal: DEFAULT_REFUSAL_MESSAGE,
    guardrailSupport: DEFAULT_SUPPORT_MESSAGE,
    draftPlaceholder: "[check: delivery date]",
    draftNeedsModel: "Drafting needs a language model: connect one under AI models (or in the server configuration).",
    draftNoVisitor: "The visitor has not written anything yet.",
    draftFailed: "The model did not return a draft. Try again, or check the model under AI models.",
  },
  it: {
    extractiveIntro: "Ecco cosa ho trovato nelle fonti disponibili:",
    extractiveNothing:
      "Non ho trovato nulla su questo argomento nelle fonti che posso consultare. Prova a riformulare la domanda oppure rivolgiti all'ufficio competente.",
    refusal: "Mi dispiace, non posso aiutarti con questa richiesta.",
    failed: {
      model_error: "Il servizio di intelligenza artificiale non è al momento disponibile. Riprova tra poco.",
      timeout: "La risposta ha richiesto troppo tempo. Riprova.",
      internal_error: "Si è verificato un errore durante la risposta. Riprova.",
      executor_lost: "La risposta si è interrotta. Riprova.",
    },
    handoff: "Ho passato la conversazione al nostro team. Ti risponderemo il prima possibile.",
    guardrailRefusal: "Mi dispiace, non posso aiutarti con questa richiesta. Posso esserti utile in altro modo?",
    guardrailSupport:
      "Sembra che tu stia attraversando un momento difficile. Non devi affrontarlo senza aiuto: parlane con una persona di cui ti fidi oppure, se sei in pericolo, chiama il 112 o un servizio di ascolto.",
    draftPlaceholder: "[da verificare: data di consegna]",
    draftNeedsModel: "Per preparare una bozza serve un modello linguistico: collegane uno in Modelli di IA (o nella configurazione del server).",
    draftNoVisitor: "Il visitatore non ha ancora scritto nulla.",
    draftFailed: "Il modello non ha restituito una bozza. Riprova o controlla il modello in Modelli di IA.",
  },
  zh: {
    extractiveIntro: "以下是我在文档中找到的内容：",
    extractiveNothing: "在我能查阅的文档中没有找到相关内容。请换一种方式提问，或联系客服团队。",
    refusal: "抱歉，我无法协助处理这个请求。",
    failed: {
      model_error: "AI 服务暂时不可用，请稍后再试。",
      timeout: "回答用时过长，请重试。",
      internal_error: "回答时出现问题，请重试。",
      executor_lost: "回答已中断，请重试。",
    },
    handoff: "已将对话转给我们的团队，我们会尽快回复你。",
    guardrailRefusal: "抱歉，这个问题我无法协助。还有其他可以帮你的吗？",
    guardrailSupport: "你似乎正在经历一段艰难的时期。你不必独自面对：请联系你信任的人；如果你身处危险，请拨打当地的危机热线或急救电话。",
    draftPlaceholder: "[待核实：交付日期]",
    draftNeedsModel: "起草回复需要一个语言模型：请在“AI 模型”中连接一个（或在服务器配置中设置）。",
    draftNoVisitor: "访客还没有写任何内容。",
    draftFailed: "模型没有返回草稿。请重试，或在“AI 模型”中检查模型。",
  },
  es: {
    extractiveIntro: "Esto es lo que he encontrado en la documentación:",
    extractiveNothing:
      "No he encontrado nada sobre eso en la documentación a la que tengo acceso. Prueba a reformular la pregunta o contacta con el equipo de soporte.",
    refusal: "Lo siento, no puedo ayudarte con esa solicitud.",
    failed: {
      model_error: "El servicio de IA no está disponible en este momento. Inténtalo de nuevo en unos instantes.",
      timeout: "La respuesta ha tardado demasiado. Inténtalo de nuevo.",
      internal_error: "Algo ha fallado al responder. Inténtalo de nuevo.",
      executor_lost: "La respuesta se ha interrumpido. Inténtalo de nuevo.",
    },
    handoff: "He pasado la conversación a nuestro equipo. Te responderemos lo antes posible.",
    guardrailRefusal: "Lo siento, no puedo ayudarte con eso. ¿Puedo ayudarte en algo más?",
    guardrailSupport:
      "Parece que estás pasando por un momento difícil. No tienes que afrontarlo sin ayuda: habla con alguien de confianza o, si estás en peligro, llama a una línea de crisis o a los servicios de emergencia.",
    draftPlaceholder: "[comprobar: fecha de entrega]",
    draftNeedsModel: "Para redactar un borrador hace falta un modelo de lenguaje: conecta uno en Modelos de IA (o en la configuración del servidor).",
    draftNoVisitor: "El visitante aún no ha escrito nada.",
    draftFailed: "El modelo no ha devuelto un borrador. Inténtalo de nuevo o revisa el modelo en Modelos de IA.",
  },
  fr: {
    extractiveIntro: "Voici ce que j'ai trouvé dans la documentation :",
    extractiveNothing:
      "Je n'ai rien trouvé à ce sujet dans la documentation à laquelle j'ai accès. Essayez de reformuler votre question ou contactez l'équipe d'assistance.",
    refusal: "Désolé, je ne peux pas vous aider avec cette demande.",
    failed: {
      model_error: "Le service d'IA est momentanément indisponible. Veuillez réessayer dans un instant.",
      timeout: "La réponse a pris trop de temps. Veuillez réessayer.",
      internal_error: "Une erreur s'est produite pendant la réponse. Veuillez réessayer.",
      executor_lost: "La réponse a été interrompue. Veuillez réessayer.",
    },
    handoff: "J'ai transmis la conversation à notre équipe. Nous vous répondrons dès que possible.",
    guardrailRefusal: "Désolé, je ne peux pas vous aider sur ce point. Puis-je vous aider autrement ?",
    guardrailSupport:
      "Vous semblez traverser un moment difficile. Vous n'avez pas à y faire face sans aide : parlez-en à une personne de confiance ou, si vous êtes en danger, appelez une ligne d'écoute ou les services d'urgence.",
    draftPlaceholder: "[à vérifier : date de livraison]",
    draftNeedsModel: "Pour rédiger un brouillon, il faut un modèle de langage : connectez-en un dans Modèles d'IA (ou dans la configuration du serveur).",
    draftNoVisitor: "Le visiteur n'a encore rien écrit.",
    draftFailed: "Le modèle n'a pas renvoyé de brouillon. Réessayez ou vérifiez le modèle dans Modèles d'IA.",
  },
  de: {
    extractiveIntro: "Das habe ich in der Dokumentation gefunden:",
    extractiveNothing:
      "In der Dokumentation, auf die ich Zugriff habe, habe ich dazu nichts gefunden. Formulieren Sie die Frage bitte anders oder wenden Sie sich an das Support-Team.",
    refusal: "Entschuldigung, bei dieser Anfrage kann ich nicht helfen.",
    failed: {
      model_error: "Der KI-Dienst ist vorübergehend nicht erreichbar. Bitte versuchen Sie es gleich noch einmal.",
      timeout: "Die Antwort hat zu lange gedauert. Bitte versuchen Sie es noch einmal.",
      internal_error: "Beim Antworten ist ein Fehler aufgetreten. Bitte versuchen Sie es noch einmal.",
      executor_lost: "Die Antwort wurde unterbrochen. Bitte versuchen Sie es noch einmal.",
    },
    handoff: "Ich habe das Gespräch an unser Team weitergegeben. Wir melden uns so schnell wie möglich.",
    guardrailRefusal: "Entschuldigung, dabei kann ich nicht helfen. Kann ich Ihnen anders weiterhelfen?",
    guardrailSupport:
      "Es klingt, als gingen Sie gerade durch eine schwere Zeit. Sie müssen das nicht allein bewältigen: Sprechen Sie mit einer Person, der Sie vertrauen, oder wenden Sie sich an eine Krisenhotline oder den Notruf, wenn Sie in Gefahr sind.",
    draftPlaceholder: "[prüfen: Lieferdatum]",
    draftNeedsModel: "Für einen Entwurf wird ein Sprachmodell benötigt: Verbinden Sie eines unter KI-Modelle (oder in der Serverkonfiguration).",
    draftNoVisitor: "Der Besucher hat noch nichts geschrieben.",
    draftFailed: "Das Modell hat keinen Entwurf geliefert. Versuchen Sie es erneut oder prüfen Sie das Modell unter KI-Modelle.",
  },
};

const NAMES: Record<Language, string> = { en: "English", it: "Italian", zh: "Chinese", es: "Spanish", fr: "French", de: "German" };

/** The language's English name, for instructions to a model. */
export const languageName = (language: Language): string => NAMES[language];

/**
 * A stored assistant text, or this language's version when the assistant keeps the built-in
 * English default (stored as data when the assistant was created).
 */
export function localizedDefault(stored: string, language: string | null | undefined, key: "handoff" | "guardrailRefusal" | "guardrailSupport"): string {
  return stored.trim() === MESSAGES.en[key] ? messages(language)[key] : stored;
}

/** The first supported language of an Accept-Language header (by weight), or null. */
export function preferredLanguage(header: string | null | undefined): Language | null {
  const ranked = (header ?? "")
    .split(",")
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(";");
      const q = Number(params.find((p) => p.trim().startsWith("q="))?.trim().slice(2) ?? 1);
      return { tag: tag ?? "", q: Number.isFinite(q) ? q : 0, i };
    })
    .filter((x) => x.tag && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  for (const r of ranked) {
    const l = languageOf(r.tag);
    if (l) return l;
  }
  return null;
}

export function messages(language: string | null | undefined): Messages {
  return MESSAGES[languageOf(language) ?? "en"];
}

/** The supported language of a locale tag (`it-IT` -> `it`, `zh-Hans-CN` -> `zh`), or null. */
export function languageOf(locale: string | null | undefined): Language | null {
  const base = locale?.trim().toLowerCase().split(/[-_]/)[0];
  return (LANGUAGES as readonly string[]).includes(base ?? "") ? (base as Language) : null;
}

/** Short, frequent words that mark a language. Words shared by several languages count for each. */
const STOP_WORDS: Record<Exclude<Language, "zh">, Set<string>> = {
  en: new Set("the is are was how what why where when which who do does did can could should would i my me you your it this that to of and for with from not have has an".split(" ")),
  it: new Set("il lo la gli le di del della dei che è e un una uno per con non come cosa dove quando perché posso puoi sono mio mia miei nel nella al alla ho ha si qual quale quali ci mi ti anche".split(" ")),
  es: new Set("el los las la de del que es y un una para con no cómo qué dónde cuándo por porque puedo mi mis se está están son hay lo al tengo".split(" ")),
  fr: new Set("le les la de des du que est et un une pour avec ne pas comment quoi où quand pourquoi je mon ma mes vous puis sont il dans sur au aux est-ce".split(" ")),
  de: new Set("der die das den dem des und ist ein eine einen nicht wie was wo wann warum ich mein meine kann können für mit sind zu auf im es sie wir haben".split(" ")),
};

/** Characters that only one of these languages uses. */
const MARKS: [RegExp, Exclude<Language, "zh">][] = [
  [/[ñ¿¡]/, "es"],
  [/[ßäöü]/, "de"],
  [/[çœêâîôû]/, "fr"],
];

/**
 * The language a question is written in, when it is clear: Chinese characters, or more
 * stop words of one language than of any other. Short or mixed questions give null.
 */
export function detectLanguage(text: string): Language | null {
  // Kana or Hangul: Japanese or Korean, not Chinese.
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return null;
  if ((text.match(/\p{Script=Han}/gu) ?? []).length >= 2) return "zh";
  const lower = text.toLowerCase();
  const words = lower.match(/\p{L}+/gu) ?? [];
  const score = new Map<Language, number>();
  for (const w of words) {
    for (const [lang, set] of Object.entries(STOP_WORDS) as [Language, Set<string>][]) {
      if (set.has(w)) score.set(lang, (score.get(lang) ?? 0) + 1);
    }
  }
  for (const [re, lang] of MARKS) if (re.test(lower)) score.set(lang, (score.get(lang) ?? 0) + 2);
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
  const [first, second] = ranked;
  if (!first || (second && second[1] === first[1])) return null;
  return first[0];
}

/**
 * The language to answer in: the question's own language, then the page's locale, then the
 * session's or widget's default locale, then English.
 */
export function answerLanguage(question: string, ...locales: (string | null | undefined)[]): Language {
  return detectLanguage(question) ?? locales.map(languageOf).find((l) => l !== null) ?? "en";
}

/** The question's language for the model ("English"), only when the question itself shows it. */
export function statedLanguage(question: string): string | undefined {
  const language = detectLanguage(question);
  return language ? languageName(language) : undefined;
}
