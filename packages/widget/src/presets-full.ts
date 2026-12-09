/** Complete presets (all tokens and variants), used by the chat UI only. See presets.ts. */
import { PRESET_BASE, type Preset, type PresetName } from "./presets.js";

export const PRESETS: Record<PresetName, Preset> = {
  default: {},

  /** Public administration / Bootstrap Italia: flat header in the brand colour, 4px radii, list rows. */
  institutional: {
    ...PRESET_BASE.institutional,
    header: "solid",
    suggestions: "list",
    messages: "boxed",
    feedback: "text",
    meta: "name-time",
    sections: true,
    tokens: {
      ...PRESET_BASE.institutional.tokens,
      "--ga-radius-control": "var(--ga-radius-sm)",
      "--ga-font-size": "16px",
      "--ga-line-height": "1.5",
      "--ga-muted": "#5c6f82",
      "--ga-faint": "#5c6f82",
      "--ga-border": "#d9dadb",
      "--ga-surface": "#f5f6f7",
      "--ga-surface-2": "#f5f6f7",
      "--ga-shadow": "0 8px 30px rgba(0,0,0,.2)",
      // 16px: at 18px a long assistant name wraps when the header also shows its buttons.
      "--ga-title-size": "16px",
      "--ga-title-weight": "700",
      "--ga-heading-color": "var(--ga-accent-link)",
      "--ga-heading-weight": "700",
      "--ga-user-bg": "var(--ga-accent)",
      "--ga-user-fg": "var(--ga-accent-text)",
      "--ga-label-color": "var(--ga-accent-link)",
      "--ga-label-weight": "700",
      "--ga-disclaimer-align": "start",
    },
    dark: {
      ...PRESET_BASE.institutional.dark,
      "--ga-muted": "#a4a8b1",
      "--ga-faint": "#a4a8b1",
      "--ga-border": "#3a3d44",
      "--ga-surface": "#25272c",
      "--ga-surface-2": "#1e2024",
    },
  },

  /** Quiet, flat: small radii, hairline borders, no heavy shadows. */
  minimal: {
    ...PRESET_BASE.minimal,
    tokens: {
      ...PRESET_BASE.minimal.tokens,
      "--ga-radius": "6px",
      "--ga-radius-control": "var(--ga-radius-sm)",
      "--ga-shadow": "0 4px 16px rgba(0,0,0,.08)",
      "--ga-title-weight": "500",
      "--ga-heading-weight": "500",
    },
  },

  /** Friendly consumer look: large radii, soft shadow, bubbles in the brand colour. */
  rounded: {
    ...PRESET_BASE.rounded,
    tokens: {
      ...PRESET_BASE.rounded.tokens,
      "--ga-radius": "24px",
      "--ga-shadow": "0 18px 60px rgba(16,24,40,.22)",
      "--ga-user-bg": "var(--ga-accent)",
      "--ga-user-fg": "var(--ga-accent-text)",
    },
  },
};
