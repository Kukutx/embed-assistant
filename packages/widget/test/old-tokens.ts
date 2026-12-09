/**
 * Stylesheet text without the old-name fallbacks that setStyle adds (theme-base.ts, withOldTokens): each
 * var(--ea-x, v) becomes v (alias until 1.0.48), so tests read the values the widget itself chose.
 */
export function withoutOldTokens(css: string): string {
  let out = "";
  const open: boolean[] = [];
  for (let i = 0; i < css.length; i++) {
    const m = css[i] === "(" && css.slice(i - 3, i) === "var" ? /^\(--ea-[\w-]+, ?/.exec(css.slice(i, i + 64)) : null; // alias until 1.0.48
    if (css[i] === "(") open.push(!!m);
    if (m) {
      out = out.slice(0, -3);
      i += m[0].length - 1;
    } else if (!(css[i] === ")" && open.pop())) out += css[i];
  }
  return out;
}
