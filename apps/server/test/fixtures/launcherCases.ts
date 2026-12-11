/**
 * Widgets with a styled button and hint but none of the button settings of 1.0.47 (launcherStyle, launcherSize,
 * teaserMode, teaserOnHover, iconUrlAnimated), as created through the admin API. Their public configs before those
 * settings (a2bcff7) are in launcher-before.json, written from these widgets on that code.
 */
export const LAUNCHER_CASES: Record<string, Record<string, unknown>> = {
  "label and hint": { defaultLocale: "it", theme: { accentColor: "#305631", launcherLabel: "Chiedi a noi", teaser: "Domande sui servizi?", teaserDelay: 0 } },
  "institutional, square, logo, left": {
    theme: { preset: "institutional", accentColor: "#0066cc", position: "bottom-left", launcherShape: "square", icon: "help", iconUrl: "https://www.example.org/logo.png", teaser: "Hai domande?", offsetX: 32, offsetY: 96, zIndex: 1200 },
  },
  "dark, texts per language": { defaultLocale: "it", theme: { accentColor: "#ffcc00", mode: "dark", launcherLabel: "Aiuto", teaser: "Ciao!" }, texts: { en: { launcherLabel: "Help", teaser: "Hello!" } } },
};
