/** Colour helpers for theming: parsing, WCAG contrast, readable variants. */

/** "#rgb", "#rrggbb", "rgb()/rgba()" (opaque) → "#rrggbb"; anything else → undefined. */
export function toHex(value: string | null | undefined): string | undefined {
  const v = value?.trim().toLowerCase() ?? "";
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) return "#" + [...v.slice(1)].map((c) => c + c).join("");
  const m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(v);
  if (!m || (m[4] !== undefined && parseFloat(m[4]) === 0)) return undefined;
  return "#" + [m[1], m[2], m[3]].map((n) => Math.min(255, Number(n)).toString(16).padStart(2, "0")).join("");
}

const channels = (hex: string): number[] => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** WCAG relative luminance (0 = black, 1 = white). */
export function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio between two "#rrggbb" colours (1–21). */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** White or near-black text, whichever contrasts more with the background. */
const lightOrDark = (hex: string) => (contrast(hex, "#ffffff") >= contrast(hex, "#111111") ? "#ffffff" : "#111111");

/**
 * Readable text colour on the given background: white or near-black, whichever contrasts more; pure black on
 * the mid tones where neither reaches 4.5:1 (WCAG AA), as it always does.
 */
export function contrastText(bg: string): string {
  const hex = toHex(bg);
  if (!hex) return "#ffffff";
  const text = lightOrDark(hex);
  return contrast(hex, text) < 4.5 ? "#000000" : text;
}

/**
 * The colour itself when white or near-black text reaches `min` on it, otherwise the first slightly darker
 * shade on which white text does. For backgrounds that carry text: header, launcher, the visitor's messages.
 */
export function accessibleAccent(color: string, min = 4.5): string {
  const hex = toHex(color);
  if (!hex || contrast(hex, lightOrDark(hex)) >= min) return color;
  for (let w = 0.98; w > 0; w -= 0.02) {
    const c = mix(hex, "#000000", w);
    if (contrast(c, "#ffffff") >= min) return c;
  }
  return "#000000";
}

/** Mixes two colours; weight is the share of the first (0–1). */
export function mix(a: string, b: string, weight: number): string {
  const cb = channels(b);
  return "#" + channels(a).map((c, i) => Math.round(c * weight + cb[i]! * (1 - weight)).toString(16).padStart(2, "0")).join("");
}

/**
 * The colour itself when it reaches `min` contrast on `bg`, otherwise the closest darker (light bg)
 * or lighter (dark bg) shade that does. Keeps the brand hue for links and borders.
 */
export function readableOn(color: string, bg: string, min = 4.5): string {
  const hex = toHex(color);
  const base = toHex(bg);
  if (!hex || !base) return color;
  const towards = luminance(base) > 0.5 ? "#000000" : "#ffffff";
  for (let w = 1; w >= 0; w -= 0.05) {
    const c = mix(hex, towards, w);
    if (contrast(c, base) >= min) return c;
  }
  return towards;
}
