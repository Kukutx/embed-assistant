/**
 * Texts of the button styles' file only (launcher-look.ts), so the loader every page loads does not carry them: what
 * a press on a suggested question in the hint does, read as the button's description. Typed by the codes of index.ts,
 * as launcher.ts: a language missing here, or one too many, fails the build. No DOM.
 */
import type { Locale } from "./index.js";

export const ASK_TEXTS = {
  en: "Sends the question to the virtual assistant",
  it: "Invia la domanda all'assistente virtuale",
  zh: "将问题发送给虚拟助手",
  es: "Envía la pregunta al asistente virtual",
  fr: "Envoie la question à l'assistant virtuel",
  de: "Sendet die Frage an den virtuellen Assistenten",
  ja: "質問をバーチャルアシスタントに送信します",
  pt: "Envia a pergunta ao assistente virtual",
} satisfies Record<Locale, string>;
