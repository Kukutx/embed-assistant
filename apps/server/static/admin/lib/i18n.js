// ------------------------------------------------------------------ language
// English is written in the code; i18n/<lang>.json maps each English text to its translation.
// Missing entries fall back to English, so a partial translation never breaks the console.
export const LANGS = { en: "English", it: "Italiano", zh: "中文" };
const LANG_KEY = "embed-assistant-admin-lang";
export const LANG = (() => {
  let saved = null;
  try { saved = localStorage.getItem(LANG_KEY); } catch {}
  if (saved && LANGS[saved]) return saved;
  for (const l of navigator.languages ?? [navigator.language]) {
    const base = String(l).toLowerCase().split("-")[0];
    if (LANGS[base]) return base;
  }
  return "en";
})();
const CATALOG = LANG === "en" ? {} : await fetch(`./i18n/${LANG}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
document.documentElement.lang = LANG;
/** Translate an English UI text; {0}, {1}… are replaced by the arguments. */
export function tx(text, ...args) {
  const out = CATALOG[text] ?? text;
  return args.length ? out.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? "")) : out;
}
const PLURALS = new Intl.PluralRules(LANG);
/** The singular or the plural text for a count, by the plural rules of the console language. */
export const plural = (count, one, other) => (PLURALS.select(Number(count)) === "one" ? one : other);
export function setLang(lang) {
  try { localStorage.setItem(LANG_KEY, lang); } catch {}
  location.reload();
}
