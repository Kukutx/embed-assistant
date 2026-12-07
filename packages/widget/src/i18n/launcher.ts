/**
 * The loader's own texts, before the chat UI and its texts are on the page: the button's name and the hint's close
 * label. Its keys are the languages the widget ships, the one list both bundles carry (the chat UI holds English
 * only). Typed by the codes of index.ts: a language missing here, or one too many, fails the build. No DOM.
 */
import type { Locale } from "./index.js";

export const LAUNCHER_TEXTS = {
  en: ["Virtual assistant", "Dismiss"],
  it: ["Assistente virtuale", "Chiudi"],
  zh: ["虚拟助手", "关闭"],
  es: ["Asistente virtual", "Cerrar"],
  fr: ["Assistant virtuel", "Fermer"],
  de: ["Virtueller Assistent", "Schließen"],
  ja: ["バーチャルアシスタント", "閉じる"],
  pt: ["Assistente virtual", "Fechar"],
} satisfies Record<Locale, [string, string]>;

/** True for a language the widget ships (own keys only: "constructor" is not one). */
export const ships = (code: string): boolean => Object.prototype.hasOwnProperty.call(LAUNCHER_TEXTS, code);
