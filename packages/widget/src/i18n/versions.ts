/** The visitor texts of the public config in one language (its `texts` versions, 1.0.43). Pure. */
import type { PublicTextVersion, PublicWidgetConfig } from "@embed-assistant/protocol";

/** Version fields that stand for a field of the saved theme of the same name. */
const THEME = ["subtitle", "intro", "notice", "noticeUrl", "links", "suggestionsTitle", "linksTitle", "launcherLabel", "teaser", "privacyUrl"] as const;

/**
 * The config with its texts in `lang`: the main texts for the main language or a language without a version; else
 * each field of the version, or the main field without one. Suggestions only from the version (a question in another
 * language brings an answer in that language); links replaced as a whole.
 */
export function localized(cfg: PublicWidgetConfig, lang: string): PublicWidgetConfig {
  const own = !!cfg.texts && Object.prototype.hasOwnProperty.call(cfg.texts, lang);
  const v: PublicTextVersion | undefined = lang === cfg.mainLocale || !own ? undefined : cfg.texts![lang];
  if (!v) return cfg;
  const theme = { ...cfg.theme };
  for (const k of THEME) if (v[k] !== undefined) Object.assign(theme, { [k]: v[k] });
  const a = cfg.assistant;
  return {
    ...cfg,
    assistant: {
      name: v.name ?? a.name,
      greeting: v.greeting ?? a.greeting,
      placeholder: v.placeholder ?? a.placeholder,
      disclaimer: v.disclaimer ?? a.disclaimer,
      suggestions: v.suggestions ?? [],
      ...(v.suggestionsQuotesReady ? { suggestionsQuotesReady: v.suggestionsQuotesReady } : {}),
    },
    theme,
    signInMessage: v.signInMessage ?? cfg.signInMessage,
    signInUrl: v.signInUrl ?? cfg.signInUrl,
    ...(cfg.handoff ? { handoff: { ...cfg.handoff, label: v.handoffLabel ?? cfg.handoff.label } } : {}),
  };
}
