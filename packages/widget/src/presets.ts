/**
 * Design presets: named bundles of design tokens (see the :host block in styles.ts) and structural variants.
 * A preset is data only. Add one by adding an entry here; every token not listed keeps its default.
 * Order of precedence: defaults < preset < theme settings (accent…) < host page CSS on [data-m-ai-a].
 */
export type PresetName = "default" | "institutional" | "minimal" | "rounded";

export interface Preset {
  /** Token values for light mode. */
  tokens?: Record<string, string>;
  /** Token values that differ in dark mode. */
  dark?: Record<string, string>;
  header?: "plain" | "solid";
  suggestions?: "cards" | "list";
  messages?: "bubble" | "boxed";
  /** Answer feedback as icons (default) or text buttons. */
  feedback?: "icons" | "text";
  /** Author and time over each message. */
  meta?: "none" | "name-time";
  /** Headings on the start screen. */
  sections?: boolean;
  /** z-index of the button, when the generic default (very high) is wrong for the sites it targets. */
  zIndex?: number;
  /** z-index of the open panel; absent = DEFAULT_Z_INDEX_OPEN. */
  zIndexOpen?: number;
  /** Without an explicit accent colour, read the brand colour from the host page. */
  accentFromHost?: boolean;
  /** Darken the accent until its text reaches 4.5:1 (WCAG AA), e.g. for a header in the brand colour. */
  accessibleAccent?: boolean;
}

/** z-index without a preset value: above almost anything a page has. */
export const DEFAULT_Z_INDEX = 2147483000;
/**
 * z-index of the open panel without a set value: above accessibility and cookie widgets (often at 2147483645).
 * One below the maximum: a full-page filter at this level, added later in the page, still covers the chat.
 */
export const DEFAULT_Z_INDEX_OPEN = 2147483646;

/**
 * The part of each preset the loader needs before the chat UI is downloaded: host brand colour, contrast,
 * stacking and the tokens of the button and the hint. Kept separate so the loader does not ship the full presets.
 */
/** Each platform's own interface font, then CJK fonts: the default font, and the fallback of every preset's font. */
export const SYSTEM_FONT = 'system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue","Noto Sans","PingFang SC","Hiragino Sans","Microsoft YaHei",sans-serif';

export const PRESET_BASE: Record<PresetName, Pick<Preset, "accentFromHost" | "accessibleAccent" | "zIndex" | "zIndexOpen" | "tokens" | "dark">> = {
  default: {},
  institutional: {
    accentFromHost: true,
    accessibleAccent: true,
    // Bootstrap Italia: above sticky (1020) and fixed (1030) bars, below offcanvas (1040), modals (1050) and cookie banners.
    zIndex: 1035,
    tokens: {
      // Titillium Web where the site loads it (Bootstrap Italia), else the system font (Tahoma looked oversized).
      "--ga-font": `"Titillium Web",${SYSTEM_FONT}`,
      "--ga-radius": "4px",
      "--ga-fg": "#1a1a1a",
      "--ga-focus": "#c46a00",
      "--ga-launcher-border": "2px solid #fff",
      "--ga-launcher-pill-radius": "4px",
      "--ga-launcher-shadow": "0 2px 12px rgba(0,0,0,.25)",
    },
    dark: {
      "--ga-fg": "#ececee",
      "--ga-focus": "#ffb24d",
    },
  },
  minimal: {
    tokens: {
      "--ga-launcher-radius": "10px",
      "--ga-launcher-pill-radius": "10px",
      "--ga-launcher-shadow": "0 2px 8px rgba(0,0,0,.12)",
    },
  },
  rounded: {},
};

/** Accepts preset names and legacy aliases; unknown values fall back to "default". */
export function presetName(value: string | null | undefined): PresetName {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "pa" || v === "istituzionale") return "institutional";
  return Object.prototype.hasOwnProperty.call(PRESET_BASE, v) ? (v as PresetName) : "default";
}
