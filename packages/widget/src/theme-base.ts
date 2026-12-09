/**
 * Theme resolution shared by the loader and the app. Kept small: the loader ships it on every page.
 * The full theme (all preset tokens, readable link colours, variants) is applied by the app: see theme.ts.
 */
import { accessibleAccent, contrastText, luminance, toHex } from "./color.js";
import { DEFAULT_Z_INDEX, PRESET_BASE, presetName, type PresetName } from "./presets.js";

export interface ThemeState {
  preset: PresetName;
  /** "#rrggbb", after the preset's contrast fix. */
  accent: string;
  dark: boolean;
  /** Saved panel radius (px); applies to the default preset only, presets define their own shape. */
  radius?: number | undefined;
  /** Stacking of the button: embed option > saved theme > preset > DEFAULT_Z_INDEX. */
  zIndex: number;
  /**
   * Stacking of the open panel: embed option > saved theme > preset > DEFAULT_Z_INDEX_OPEN. Resolved by the chat UI only
   * (theme.ts resolveTheme): the loader never shows the panel.
   */
  zIndexOpen?: number | undefined;
  /** Distance (px) from the side and the bottom of the window: embed option > saved theme; absent = token default. */
  offsetX?: number | undefined;
  offsetY?: number | undefined;
  /** Floating button shape: embed option > saved theme; absent = the preset's. */
  launcherShape?: LauncherShape | undefined;
  /** The saved settings this state comes from (variant choices: theme.ts resolveVariants). */
  theme?: SavedTheme | undefined;
}

/** Theme settings saved for the widget (PublicWidgetConfig.theme); every field optional, null = not set. */
export interface SavedTheme {
  accentColor?: string;
  mode?: string;
  preset?: string;
  radius?: number;
  zIndex?: number | null;
  zIndexOpen?: number | null;
  offsetX?: number | null;
  offsetY?: number | null;
  feedbackStyle?: string;
  messageMeta?: string;
  sections?: boolean;
  launcherShape?: string;
}

export type LauncherShape = "circle" | "square";
const launcherShape = (v: unknown): LauncherShape | undefined => (v === "circle" || v === "square" ? v : undefined);

/** Embed options that affect the theme (data-* / MAiAConfig). */
export interface ThemeOptions {
  preset?: string | undefined;
  accentColor?: string | undefined;
  mode?: string | undefined;
  zIndex?: number | undefined;
  zIndexOpen?: number | undefined;
  offsetX?: number | undefined;
  offsetY?: number | undefined;
  launcherShape?: string | undefined;
  /** Element probed for the host brand colour, as "tag.class.class" (default ".btn.btn-primary"; "" = none). */
  accentProbe?: string | undefined;
}

/** The value when it is an integer from 0 to max, else undefined. */
export const intIn = (v: unknown, max: number): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;

export const MAX_Z = 2147483647;

/**
 * Accent precedence: explicit embed colour > host page brand colour ("auto", or a preset that asks for it)
 * > saved setting > default. Preset: embed option > saved setting > "default". Numbers: embed option > saved > preset.
 */
export function resolveTheme(options: ThemeOptions, saved: SavedTheme | undefined, prefersDark: boolean, fallbackAccent: string): ThemeState {
  const preset = presetName(options.preset ?? saved?.preset);
  const base = PRESET_BASE[preset];
  const explicit = toHex(options.accentColor);
  const wantsHost = options.accentColor === "auto" || (!explicit && base.accentFromHost);
  const accent = explicit ?? (wantsHost ? hostAccent(options.accentProbe) : undefined) ?? toHex(saved?.accentColor) ?? fallbackAccent;
  const mode = options.mode ?? saved?.mode ?? "auto";
  return {
    preset,
    accent: base.accessibleAccent ? accessibleAccent(accent) : accent,
    dark: mode === "dark" || (mode === "auto" && prefersDark),
    radius: saved?.radius,
    zIndex: intIn(options.zIndex, MAX_Z) ?? intIn(saved?.zIndex, MAX_Z) ?? base.zIndex ?? DEFAULT_Z_INDEX,
    offsetX: intIn(options.offsetX, 400) ?? intIn(saved?.offsetX, 400),
    offsetY: intIn(options.offsetY, 400) ?? intIn(saved?.offsetY, 400),
    launcherShape: launcherShape(options.launcherShape) ?? launcherShape(saved?.launcherShape),
    theme: saved,
  };
}

/** Host page custom properties that may hold the brand colour: ours first, then Bootstrap (Italia) and common names. */
const HOST_COLOR_VARS = ["--ga-brand", "--ea-brand", "--bs-primary", "--primary", "--color-primary", "--theme-primary"]; // alias until 1.0.48
const probed = new Map<string, string | undefined>();

/** A host colour usable as accent: not Bootstrap's stock blue ("not customised"), not near-white (a white theme-color). */
const brand = (value: string | null | undefined): string | undefined => {
  const hex = toHex(value);
  return hex && hex !== "#0d6efd" && luminance(hex) < 0.85 ? hex : undefined;
};

/**
 * Brand colour of the host page, the first found: --ga-brand, the CSS variables above, the background of a
 * probe element (".btn.btn-primary"), <meta name="theme-color">. Cheap to call again (the probe runs once).
 */
export function hostAccent(probe = ".btn.btn-primary"): string | undefined {
  try {
    const css = getComputedStyle(document.documentElement);
    for (const name of HOST_COLOR_VARS) {
      const hex = brand(css.getPropertyValue(name));
      if (hex) return hex;
    }
    return (probe ? probeColor(probe) : undefined) ?? brand(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content);
  } catch {
    return undefined; // no access to styles: keep the configured colour
  }
}

/** Background of a temporary element built from "tag.class.class": not rendered (display:none), removed at once. */
function probeColor(selector: string): string | undefined {
  if (probed.has(selector)) return probed.get(selector);
  const m = /^([a-z][a-z0-9-]*)?((?:\.[\w-]+)+)$/i.exec(selector.trim());
  if (m && !document.body) return undefined; // too early: try again on the next call
  let color: string | undefined;
  if (m) {
    const el = document.createElement(m[1] || "span");
    el.className = m[2]!.replace(/\./g, " ").trim();
    el.style.setProperty("display", "none", "important");
    document.body.appendChild(el);
    color = brand(getComputedStyle(el).backgroundColor);
    el.remove();
  }
  probed.set(selector, color);
  return color;
}

export const cssBlock = (selector: string, tokens: Record<string, string>): string =>
  `${selector}{${Object.entries(tokens)
    .map(([k, v]) => `${k}:${v}`)
    .join(";")}}`;

type NamedSheet = CSSStyleSheet & { gaName?: string };

/**
 * Nonce for the <style> fallback of setStyle (data-nonce, or the loader script's own nonce). Kept on the root,
 * not in this module, because the loader and the chat UI are separate bundles with their own module state.
 */
export function setStyleNonce(root: ShadowRoot, nonce: string | undefined): void {
  (root as ShadowRoot & { gaNonce?: string | undefined }).gaNonce = nonce;
}

/**
 * Alias until 1.0.48: a token a site sets under its old name still applies where it sets none under the new one.
 * Each token declared on :host takes its value from the old name first, and a fallback read where no :host
 * declaration exists yet (the launcher before the chat UI loads) tries the old name too.
 */
export function withOldTokens(css: string): string {
  css = css.replace(/(:host[^{}]*\{)([^{}]*)/g, (_, sel: string, body: string) => sel + body.replace(/(--ga-([\w-]+)):([^;]+)/g, "$1:var(--ea-$2,$3)")); // alias until 1.0.48
  let out = "";
  const open: boolean[] = [];
  for (let i = 0; i < css.length; i++) {
    const m = css[i] == "(" && css.slice(i - 3, i) == "var" ? /^\(--ga-([\w-]+),/.exec(css.slice(i, i + 64)) : null;
    if (css[i] == "(") open.push(!!m);
    if (m) {
      out += `${m[0]}var(--ea-${m[1]},`; // alias until 1.0.48
      i += m[0].length - 1;
    } else out += css[i] == ")" && open.pop() ? "))" : css[i];
  }
  return out;
}

/**
 * Writes (or replaces) the named stylesheet of the root. The sheet moves last, so the latest theme wins; `first`
 * puts it before all others instead (defaults that everything overrides). Constructed stylesheets are not subject
 * to a page's CSP (style-src); without them, a <style> carrying the nonce.
 */
export function setStyle(root: ShadowRoot, name: string, css: string, first = false): void {
  css = withOldTokens(css);
  if ("adoptedStyleSheets" in ShadowRoot.prototype && "replaceSync" in CSSStyleSheet.prototype) {
    // Found by name on the sheet itself: the other bundle may have created it.
    let sheet: NamedSheet | undefined = root.adoptedStyleSheets.find((s) => (s as NamedSheet).gaName === name);
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.gaName = name;
    }
    sheet.replaceSync(css);
    const others = root.adoptedStyleSheets.filter((s) => s !== sheet);
    root.adoptedStyleSheets = first ? [sheet, ...others] : [...others, sheet];
    return;
  }
  let style = root.querySelector<HTMLStyleElement>(`style[data-ga-${name}]`);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute(`data-ga-${name}`, "");
    const nonce = (root as ShadowRoot & { gaNonce?: string }).gaNonce;
    if (nonce) style.setAttribute("nonce", nonce);
  }
  style.textContent = css;
  if (first) root.prepend(style);
  else root.appendChild(style);
}

/**
 * Colour around the focus ring (--ga-focus-halo): white or near-black, whichever stands out from the ring.
 * Here the ring is the preset's focus colour or the accent; the full theme (theme.ts) redoes it for the chat UI's ring.
 */
export function focusHalo(state: ThemeState, dark: boolean): string {
  const base = PRESET_BASE[state.preset];
  return contrastText(toHex((dark && base.dark?.["--ga-focus"]) || base.tokens?.["--ga-focus"]) ?? state.accent);
}

/**
 * Tokens that come from the state rather than the preset: accent, the button's stacking, offsets, saved radius, launcher
 * shape, focus halo. The open panel's stacking (--ga-z-index-open) is the chat UI's: theme.ts themeCss.
 */
export function stateTokens(state: ThemeState): Record<string, string> {
  const t: Record<string, string> = {
    "--ga-accent": state.accent,
    "--ga-accent-text": contrastText(state.accent),
    "--ga-z-index": String(state.zIndex),
    "--ga-focus-halo": focusHalo(state, false),
  };
  if (state.preset === "default" && Number.isFinite(state.radius)) t["--ga-radius"] = `${state.radius}px`;
  if (state.offsetX !== undefined) t["--ga-offset-x"] = `${state.offsetX}px`;
  if (state.offsetY !== undefined) t["--ga-offset-y"] = `${state.offsetY}px`;
  // An explicit shape wins over the preset's launcher radii.
  if (state.launcherShape === "square") Object.assign(t, { "--ga-launcher-radius": "4px", "--ga-launcher-pill-radius": "4px" });
  if (state.launcherShape === "circle") Object.assign(t, { "--ga-launcher-radius": "50%", "--ga-launcher-pill-radius": "26px" });
  return t;
}

/** What the loader needs before the app exists: the preset's launcher tokens, the state tokens, the colour scheme. */
export function applyBaseTheme(root: ShadowRoot, state: ThemeState): void {
  const base = PRESET_BASE[state.preset];
  setStyle(
    root,
    "base-theme",
    cssBlock(":host", { ...base.tokens, ...stateTokens(state) }) +
      cssBlock(":host([data-ga-scheme=dark])", { ...base.dark, "--ga-focus-halo": focusHalo(state, true) }),
  );
  setHostAttr(root.host, "scheme", state.dark ? "dark" : "light");
}

/** A structural attribute on the host, data-ga-<name>; under its old name too, an alias until 1.0.48 (sites' CSS selects it). */
export function setHostAttr(host: Element, name: string, value: string): void {
  host.setAttribute(`data-ga-${name}`, value);
  host.setAttribute(`data-ea-${name}`, value); // alias until 1.0.48
}
