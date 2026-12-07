/**
 * Whether an assistant's own notice tells visitors that the answers come from AI (the readiness item
 * ai_disclosure). The words are data, by language (the widget's languages): a language or a term is one more
 * entry. A notice without them may still say so in other words: an admin then confirms it.
 */

/**
 * Full terms for artificial intelligence and for AI assistants. Latin-script phrases match as whole words in any
 * case (any spacing between their words); Chinese and Japanese ones anywhere in the text.
 */
export const AI_TERMS: Readonly<Record<string, readonly string[]>> = {
  en: ["artificial intelligence", "virtual assistant", "virtual assistants", "chatbot", "chatbots", "chat bot", "language model", "language models"],
  it: ["intelligenza artificiale", "intelligenze artificiali", "assistente virtuale", "assistenti virtuali", "chatbot", "chat bot", "modello linguistico", "modelli linguistici"],
  es: ["inteligencia artificial", "asistente virtual", "asistentes virtuales", "chatbot", "chatbots", "chat bot", "modelo de lenguaje", "modelos de lenguaje"],
  fr: ["intelligence artificielle", "assistant virtuel", "assistante virtuelle", "assistants virtuels", "agent conversationnel", "chatbot", "chatbots", "chat bot", "modèle de langage", "modèles de langage"],
  de: ["künstliche intelligenz", "künstlicher intelligenz", "künstlichen intelligenz", "virtueller assistent", "virtuelle assistentin", "virtuellen assistenten", "chatbot", "chatbots", "sprachmodell", "sprachmodelle"],
  pt: ["inteligência artificial", "assistente virtual", "assistentes virtuais", "chatbot", "chatbots", "modelo de linguagem", "modelos de linguagem"],
  zh: ["人工智能", "人工智慧", "智能助手", "虚拟助手", "聊天机器人", "智能客服", "语言模型", "大模型"],
  ja: ["人工知能", "チャットボット", "バーチャルアシスタント", "言語モデル"],
};

/**
 * Short forms that count only as a word of their own written in capitals: "AI", never the Italian preposition
 * "ai"; nor among words in capitals, where capitals say nothing: a text written all in capitals ("RIVOLGERSI AI
 * SERVIZI"), or a heading in capitals inside one that is not ("AVVISO AI CITTADINI: le risposte..."), told by a
 * word of four capitals or more next to it. An acronym next to it is no heading: "l'IA GPT-4", "Our AI API".
 */
export const AI_SHORT_FORMS: readonly string[] = ["AI", "IA", "KI"];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Not next to another Latin letter or a digit (a Chinese or Japanese character may touch it: "AI助手"). */
const EDGE_BEFORE = "(?<![\\p{Script=Latin}\\p{N}])";
const EDGE_AFTER = "(?![\\p{Script=Latin}\\p{N}])";
const phrase = (t: string) => (/\p{Script=Latin}/u.test(t) ? `${EDGE_BEFORE}${escape(t).replace(/ /g, "\\s+")}${EDGE_AFTER}` : escape(t));
const TERMS = new RegExp(Object.values(AI_TERMS).flat().map(phrase).join("|"), "iu");
const SHORT = new RegExp(`${EDGE_BEFORE}(?:${AI_SHORT_FORMS.map(escape).join("|")})${EDGE_AFTER}`, "gu");

/** A word of a heading in capitals: four capital letters or more (an acronym such as API or GPT is shorter). */
const HEADING_WORD = /^\p{Lu}{4,}$/u;
/**
 * Written in capitals: its letters that have case are all capitals and most of its letters. Chinese and Japanese
 * have no case: a name in capitals among them ("由 AI GPT-4 生成") is no text in capitals.
 */
function inCapitals(text: string): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const cased = text.match(/[\p{Lu}\p{Ll}\p{Lt}]/gu)?.length ?? 0;
  return cased * 2 > letters && !/\p{Ll}/u.test(text);
}
/** The words right before and after a position, with only spaces between (none across punctuation or lines). */
const WORD_BEFORE = /([\p{Script=Latin}\p{N}]+)[^\S\n]+$/u;
const WORD_AFTER = /^[^\S\n]+([\p{Script=Latin}\p{N}]+)/u;

/** True when the text says it comes from AI or an AI assistant, by AI_TERMS or AI_SHORT_FORMS. */
export function saysAi(text: string): boolean {
  // Full-width letters (ＡＩ) and other compatibility forms read as the plain ones.
  const t = text.normalize("NFKC");
  if (TERMS.test(t)) return true;
  const rest = t.replace(SHORT, " ");
  if (rest === t) return false;
  // The rest of the text is in capitals too: the short form may be any word ("AI" for "ai").
  if (inCapitals(rest)) return false;
  // Next to a word of a heading in capitals it is part of that heading, where it may be any word too.
  return [...t.matchAll(SHORT)].some((m) => {
    const before = WORD_BEFORE.exec(t.slice(0, m.index))?.[1];
    const after = WORD_AFTER.exec(t.slice(m.index + m[0].length))?.[1];
    return ![before, after].some((w) => w !== undefined && HEADING_WORD.test(w));
  });
}
