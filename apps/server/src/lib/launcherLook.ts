import type { PublicWidgetConfig } from "@m-ai-a/protocol";

type Theme = PublicWidgetConfig["theme"];

/** The button settings of 1.0.47, which a separate file of the widget draws. */
const KEYS = ["launcherStyle", "launcherSize", "teaserMode", "teaserOnHover", "iconUrlAnimated"] as const;

/** The texts of a language besides the main one, as far as the button and its hint use them. */
type Version = { launcherLabel?: string | null; teaser?: string | null };

const some = (s: string | null | undefined) => !!s?.trim();

/**
 * The button settings of 1.0.47 as visitors get them. A value that changes nothing is left out of the public theme,
 * so a widget saved with it serves the config it served before: the size 56, the hint once, a moving image without a
 * still one (or none); the round style without a button text in any language, and the pill with one in every
 * language (each is what the button is anyway); the hint on hover without a hint message in any language, and the
 * rotating hint without a suggested question to show (`asks`: in any language, for this widget's visitors and the
 * answers given now), which shows the hint message alone, once, as before. While the widget is paused (`pause`) no
 * hint shows, so the hint's settings change nothing; hidden, no button shows either, so none does. `look` is set when
 * one is left: the loader then fetches the file that draws them, and reads nothing else to decide (the loader every
 * page loads stays small).
 */
export function launcherLookOf(
  theme: Theme,
  texts: Record<string, Version> = {},
  asks = true,
  pause: "notice" | "hide" | null = null,
): { theme: Theme; look: boolean } {
  if (!KEYS.some((k) => k in theme)) return { theme, look: false };
  const t: Theme = { ...theme };
  if (pause) {
    delete t.teaserMode;
    delete t.teaserOnHover;
  }
  if (pause == "hide") for (const k of KEYS) delete t[k];
  const versions = Object.values(texts);
  // A version without its own text shows the main one.
  const labels = [theme.launcherLabel, ...versions.map((v) => (v.launcherLabel === undefined ? theme.launcherLabel : v.launcherLabel))];
  const greets = [theme.teaser, ...versions.map((v) => v.teaser)].some(some);
  if (t.launcherSize === 56) delete t.launcherSize;
  if (t.teaserMode === "once" || (t.teaserMode === "rotate" && !asks)) delete t.teaserMode;
  if (t.teaserOnHover !== true || !greets) delete t.teaserOnHover;
  if (!t.iconUrlAnimated || !t.iconUrl) delete t.iconUrlAnimated;
  if ((t.launcherStyle === "icon" && !labels.some(some)) || (t.launcherStyle === "pill" && labels.every(some))) delete t.launcherStyle;
  return { theme: t, look: KEYS.some((k) => k in t) };
}
