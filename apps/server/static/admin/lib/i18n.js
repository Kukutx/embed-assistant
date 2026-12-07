// ------------------------------------------------------------------ language
// English is written in the code; i18n/<lang>.json maps each English text to its translation.
// Missing entries fall back to English, so a partial translation never breaks the console.
export const LANGS = { en: "English", it: "Italiano", zh: "中文" };
const LANG_KEY = "embed-assistant-admin-lang";
/** The installation's language as /auth/brand last said it, so a later visit does not wait for it. */
const INSTALL_KEY = "embed-assistant-admin-install-lang";
/** A console language for a language tag (`it-IT` → `it`), or null when the console has none. */
const consoleLanguage = (tag) => {
  const base = String(tag ?? "").toLowerCase().split(/[-_]/)[0];
  return Object.hasOwn(LANGS, base) ? base : null;
};
const stored = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

let brandRequest = null;
/** GET /auth/brand (the sign-in page's look and the installation's language); the installation's language is remembered. */
const requestBrand = () =>
  fetch("/auth/brand", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    .then((b) => {
      if (typeof b?.language === "string") {
        try { localStorage.setItem(INSTALL_KEY, b.language); } catch {}
      }
      return b;
    });
/** The sign-in page's brand: the request made at load for the language when there was one, else a new one. */
export function readSignInBrand() {
  const early = brandRequest;
  brandRequest = null;
  return early ?? requestBrand();
}

/** How long a first visit waits for the installation's language before the console starts in English. */
const BRAND_WAIT_MS = 3000;

/** Saved choice, then the browser's languages, then the installation's language, then English. */
export const LANG = await (async () => {
  const saved = consoleLanguage(stored(LANG_KEY));
  if (saved) return saved;
  for (const l of navigator.languages ?? [navigator.language]) {
    const own = consoleLanguage(l);
    if (own) return own;
  }
  // Remembered from the last visit, so only a first visit waits for the server.
  const known = stored(INSTALL_KEY);
  if (known) return consoleLanguage(known) ?? "en";
  brandRequest = requestBrand();
  // Bounded, so a stalled request never leaves the page blank: English then (the language is remembered when it comes).
  const brand = await Promise.race([brandRequest, new Promise((r) => setTimeout(r, BRAND_WAIT_MS, null))]);
  return consoleLanguage(brand?.language) ?? "en";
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
