import type { PublicWidgetConfig } from "@m-ai-a/protocol";

type Theme = PublicWidgetConfig["theme"];

/** The button settings of 1.0.47, which a separate file of the widget draws. */
const KEYS = ["launcherStyle", "launcherSize", "teaserMode", "teaserOnHover", "iconUrlAnimated"] as const;

/**
 * The button settings of 1.0.47 as visitors get them. A value that changes nothing is left out of the public theme:
 * the size 56, the hint once, no hint on hover, a moving image without a still one (or none), and the round style
 * without a button text in any language (round is then what the button is anyway). So a widget saved with them
 * serves the config it served before. `look` is set when one is left: the loader then fetches the file that draws
 * them, and reads nothing else to decide (the loader every page loads stays small).
 */
export function launcherLookOf(theme: Theme, texts: Record<string, { launcherLabel?: string | null }> = {}): { theme: Theme; look: boolean } {
  if (!KEYS.some((k) => k in theme)) return { theme, look: false };
  const t: Theme = { ...theme };
  const labelled = [theme.launcherLabel, ...Object.values(texts).map((v) => v.launcherLabel)].some((l) => !!l?.trim());
  if (t.launcherSize === 56) delete t.launcherSize;
  if (t.teaserMode === "once") delete t.teaserMode;
  if (t.teaserOnHover !== true) delete t.teaserOnHover;
  if (!t.iconUrlAnimated || !t.iconUrl) delete t.iconUrlAnimated;
  if (t.launcherStyle === "icon" && !labelled) delete t.launcherStyle;
  return { theme: t, look: KEYS.some((k) => k in t) };
}
