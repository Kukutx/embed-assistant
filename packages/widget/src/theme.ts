/**
 * Full theme for the chat UI: preset tokens, readable link colours, layout variants. App only.
 *
 * Contract: attributes on the host element [data-embed-assistant], for CSS and for debugging in DevTools.
 *   lang                  language of the button and hint (set by the loader; the panel sets its own)
 *   data-ea-scheme        light | dark
 *   data-ea-header        plain | solid          header in the brand colour
 *   data-ea-suggestions   cards | list           suggested questions as cards or as rows
 *   data-ea-messages      bubble | boxed         answers in a bubble, or in a box with a coloured rule
 *   data-ea-feedback      icons | text           answer feedback as icons or as text buttons
 *   data-ea-meta          none | name-time       author and time over each message
 *   data-ea-sections      true | false           headings on the start screen
 * Variants come from the saved theme when it sets them (feedbackStyle, messageMeta, sections), else from the
 * preset: resolveVariants. Tokens are :host rules in two stylesheets written with setStyle: "base-theme" (loader,
 * theme-base.ts) and "theme" (here, written last); --ea-z-index, --ea-z-index-open (in "theme" only: the loader never shows the
 * panel) and --ea-offset-x/-y come from the state, and --ea-focus-halo from the colour the focus ring uses. Host page rules
 * on [data-embed-assistant] override any token.
 */
import { contrastText, readableOn, toHex } from "./color.js";
import { DEFAULT_Z_INDEX_OPEN, PRESET_BASE } from "./presets.js";
import { PRESETS } from "./presets-full.js";
import { MAX_Z, cssBlock, intIn, resolveTheme as resolveBaseTheme, setStyle, stateTokens, type SavedTheme, type ThemeOptions, type ThemeState } from "./theme-base.js";

export { hostAccent, setStyle, type SavedTheme, type ThemeState } from "./theme-base.js";

/**
 * The theme of the chat UI: the loader's (theme-base.ts resolveTheme) and the open panel's stacking, which the loader
 * leaves out: embed option > saved theme > preset > DEFAULT_Z_INDEX_OPEN.
 */
export function resolveTheme(options: ThemeOptions, saved: SavedTheme | undefined, prefersDark: boolean, fallbackAccent: string): ThemeState {
  const state = resolveBaseTheme(options, saved, prefersDark, fallbackAccent);
  state.zIndexOpen = intIn(options.zIndexOpen, MAX_Z) ?? intIn(saved?.zIndexOpen, MAX_Z) ?? PRESET_BASE[state.preset].zIndexOpen ?? DEFAULT_Z_INDEX_OPEN;
  return state;
}

export interface Variants {
  header: "plain" | "solid";
  suggestions: "cards" | "list";
  messages: "bubble" | "boxed";
  feedback: "icons" | "text";
  meta: "none" | "name-time";
  sections: boolean;
}

/** Layout variants: the saved theme's choice when it has one, else the preset's, else the default. */
export function resolveVariants(state: ThemeState): Variants {
  const p = PRESETS[state.preset];
  const t = state.theme;
  return {
    header: p.header ?? "plain",
    suggestions: p.suggestions ?? "cards",
    messages: p.messages ?? "bubble",
    feedback: t?.feedbackStyle === "icons" || t?.feedbackStyle === "text" ? t.feedbackStyle : (p.feedback ?? "icons"),
    meta: t?.messageMeta === "none" || t?.messageMeta === "name-time" ? t.messageMeta : (p.meta ?? "none"),
    sections: typeof t?.sections === "boolean" ? t.sections : (p.sections ?? false),
  };
}

/** Defaults of styles.ts for the backgrounds links are drawn on: the panel, and the box of boxed answers. */
const LIGHT = ["#ffffff", "#f3f4f6"];
const DARK = ["#17181b", "#25272c"];

/** The accent as text: same hue, readable (WCAG AA, 4.5:1) on each background a link can be drawn on. */
function linkColor(accent: string, tokens: Record<string, string> | undefined, defaults: string[]): string {
  const backgrounds = [tokens?.["--ea-bg"] ?? defaults[0]!, tokens?.["--ea-surface"] ?? defaults[1]!];
  return backgrounds.reduce((color, bg) => (toHex(bg) ? readableOn(color, bg) : color), accent);
}

/** Colour around the focus ring: against the preset's focus colour, else the link colour the ring takes in styles.ts. */
const ringHalo = (focus: string | undefined, link: string) => contrastText(toHex(focus) ?? link);

/** The theme as CSS: :host rules that override the defaults in styles.ts. */
export function themeCss(state: ThemeState): string {
  const preset = PRESETS[state.preset];
  const focus = preset.tokens?.["--ea-focus"];
  const light = linkColor(state.accent, preset.tokens, LIGHT);
  const dark = linkColor(state.accent, preset.dark, DARK);
  return (
    cssBlock(":host", {
      ...preset.tokens,
      ...stateTokens(state),
      "--ea-z-index-open": String(state.zIndexOpen ?? DEFAULT_Z_INDEX_OPEN),
      "--ea-accent-link": light,
      "--ea-focus-halo": ringHalo(focus, light),
    }) +
    cssBlock(":host([data-ea-scheme=dark])", {
      ...preset.dark,
      "--ea-focus-halo": ringHalo(preset.dark?.["--ea-focus"] ?? focus, dark),
      "--ea-accent-link": dark,
    })
  );
}

/** Writes the full theme (last, so it wins) and the variant attributes on the host. Returns the variants. */
export function applyTheme(root: ShadowRoot, state: ThemeState): Variants {
  setStyle(root, "theme", themeCss(state));
  const host = root.host as HTMLElement;
  const variants = resolveVariants(state);
  host.setAttribute("data-ea-scheme", state.dark ? "dark" : "light");
  for (const [k, v] of Object.entries(variants)) host.setAttribute(`data-ea-${k}`, String(v));
  return variants;
}
