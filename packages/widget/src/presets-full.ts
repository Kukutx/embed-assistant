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
      "--ea-radius-control": "var(--ea-radius-sm)",
      "--ea-font-size": "16px",
      "--ea-line-height": "1.5",
      "--ea-muted": "#5c6f82",
      "--ea-faint": "#5c6f82",
      "--ea-border": "#d9dadb",
      "--ea-surface": "#f5f6f7",
      "--ea-surface-2": "#f5f6f7",
      "--ea-shadow": "0 8px 30px rgba(0,0,0,.2)",
      // 16px: at 18px a long assistant name wraps when the header also shows its buttons.
      "--ea-title-size": "16px",
      "--ea-title-weight": "700",
      "--ea-heading-color": "var(--ea-accent-link)",
      "--ea-heading-weight": "700",
      "--ea-user-bg": "var(--ea-accent)",
      "--ea-user-fg": "var(--ea-accent-text)",
      "--ea-label-color": "var(--ea-accent-link)",
      "--ea-label-weight": "700",
      "--ea-disclaimer-align": "start",
    },
    dark: {
      ...PRESET_BASE.institutional.dark,
      "--ea-muted": "#a4a8b1",
      "--ea-faint": "#a4a8b1",
      "--ea-border": "#3a3d44",
      "--ea-surface": "#25272c",
      "--ea-surface-2": "#1e2024",
    },
  },

  /** Quiet, flat: small radii, hairline borders, no heavy shadows. */
  minimal: {
    ...PRESET_BASE.minimal,
    tokens: {
      ...PRESET_BASE.minimal.tokens,
      "--ea-radius": "6px",
      "--ea-radius-control": "var(--ea-radius-sm)",
      "--ea-shadow": "0 4px 16px rgba(0,0,0,.08)",
      "--ea-title-weight": "500",
      "--ea-heading-weight": "500",
    },
  },

  /** Friendly consumer look: large radii, soft shadow, bubbles in the brand colour. */
  rounded: {
    ...PRESET_BASE.rounded,
    tokens: {
      ...PRESET_BASE.rounded.tokens,
      "--ea-radius": "24px",
      "--ea-shadow": "0 18px 60px rgba(16,24,40,.22)",
      "--ea-user-bg": "var(--ea-accent)",
      "--ea-user-fg": "var(--ea-accent-text)",
    },
  },
};
