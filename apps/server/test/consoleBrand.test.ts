/**
 * Console accent colours: whatever colour an organization picks, text, outlines and charts in it stay readable
 * on every background of admin.css, light and dark. The backgrounds are read from admin.css itself.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

type Tokens = Record<string, string>;
let accentTokens: (hex: string) => { light: Tokens; dark: Tokens };
let brandCss: (hex: string) => string;
let contrast: (a: string, b: string) => number;
let THEME_COLORS: Record<"light" | "dark", Tokens>;

const ADMIN = join(import.meta.dirname, "..", "static", "admin");
const css = readFileSync(join(ADMIN, "admin.css"), "utf8");
const ACCENTS = ["#ffe600", "#a3e635", "#00ffff", "#ff69b4", "#e30613", "#2563eb", "#111111", "#000000", "#ffffff"];

beforeAll(async () => {
  // The console modules are plain browser modules: give them the little they read when loaded, in English.
  const g = globalThis as Record<string, unknown>;
  g.document ??= { documentElement: {} };
  Object.defineProperty(globalThis, "navigator", { value: { languages: ["en"], language: "en" }, configurable: true });
  // @ts-expect-error plain browser module without types
  ({ accentTokens, brandCss, contrast, THEME_COLORS } = await import("../static/admin/lib/brand.js"));
});

/** `--name:value` pairs of a declaration block; short hex colours made long. */
function vars(block: string): Tokens {
  const out: Tokens = {};
  for (const m of block.matchAll(/--([\w-]+)\s*:\s*([^;]+)/g)) {
    const v = m[2]!.trim().toLowerCase();
    out[m[1]!] = /^#[0-9a-f]{3}$/.test(v) ? `#${[...v.slice(1)].map((c) => c + c).join("")}` : v;
  }
  return out;
}
const block = (text: string, selector: RegExp) => {
  const m = selector.exec(text);
  if (!m) throw new Error(`no block ${selector}`);
  return vars(m[1]!);
};
/** The theme blocks of a stylesheet: light, dark picked in the menu, dark from the system. */
const themes = (text: string) => ({
  light: block(text, /(?:^|\n):root\{([^}]*)\}/),
  dark: block(text, /:root\[data-theme="dark"\]\{([^}]*)\}/),
  system: block(text, /:root:not\(\[data-theme="light"\]\)\{([^}]*)\}/),
});
const CSS = themes(css);

/** color-mix(in srgb, a w%, b), as browsers compute it. */
const mix = (a: string, b: string, w: number) => {
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [rgb(a), rgb(b)];
  return `#${x.map((v, i) => Math.round(v * w + y[i]! * (1 - w)).toString(16).padStart(2, "0")).join("")}`;
};
/** Share of a colour in a tinted notice, as admin.css writes it. */
const tint = (name: string) => Number(new RegExp(`\\.notice\\.${name}\\{[^}]*color-mix\\(in srgb,var\\(--(?:warn|danger)\\) (\\d+)%,var\\(--panel\\)\\)`).exec(css)?.[1]) / 100;

/** Every background of admin.css where accent-coloured text, outlines or charts appear. */
function backgrounds(theme: Tokens, active: string) {
  return {
    panel: theme.panel!, bg: theme.bg!, side: theme.side!, hover: theme.hover!, code: theme.code!, active,
    "warning notice": mix(theme.warn!, theme.panel!, tint("warn")),
    "error notice": mix(theme.danger!, theme.panel!, tint("error")),
  };
}
function expectReadable(ink: string, theme: Tokens, active: string, what: string) {
  for (const [name, bg] of Object.entries(backgrounds(theme, active))) {
    expect(contrast(ink, bg), `${what}: ${ink} on ${name} ${bg}`).toBeGreaterThanOrEqual(4.5);
  }
}

describe("console accent", () => {
  it("computes the tokens from the colours admin.css uses", () => {
    expect(tint("warn")).toBeGreaterThan(0);
    expect(tint("error")).toBeGreaterThan(0);
    for (const [theme, colors] of Object.entries(THEME_COLORS)) {
      const sheets = theme === "light" ? [CSS.light] : [CSS.dark, CSS.system];
      for (const sheet of sheets) for (const [k, v] of Object.entries(colors)) expect(sheet[k], `--${k} (${theme})`).toBe(v);
    }
  });

  it("gives links, focus outlines and charts a readable shade of any accent, light and dark", () => {
    for (const hex of ACCENTS) {
      // What the browser gets: the brand's CSS, read back.
      const out = themes(`\n${brandCss(hex)}`);
      for (const [name, theme] of [["light", CSS.light], ["dark", CSS.dark], ["system dark", CSS.system]] as const) {
        const t = name === "light" ? out.light : name === "dark" ? out.dark : out.system;
        expect(t["accent-ink"], `${hex} ${name}: --accent-ink`).toMatch(/^#[0-9a-f]{6}$/);
        expectReadable(t["accent-ink"]!, theme!, t.active!, `${hex} ${name}`);
        expect(contrast(t["accent"]!, t["accent-fg"]!), `${hex} ${name} button text`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t["active-fg"]!, t.active!), `${hex} ${name} selected item text`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("has a readable accent ink in the default theme", () => {
    for (const [name, theme] of Object.entries(CSS)) expectReadable(theme["accent-ink"]!, theme, theme.active!, `default ${name}`);
  });

  it("keeps an accent that is already readable", () => {
    expect(accentTokens("#111111").light["--accent-ink"]).toBe("#111111");
    expect(accentTokens("#1d4ed8").light["--accent-ink"]).toBe("#1d4ed8");
  });

  it("draws text, outlines, borders and charts in --accent-ink, not --accent", () => {
    expect(css).toMatch(/(?:^|\n|\})a\{color:var\(--accent-ink\)/);
    expect(css).toMatch(/:focus-visible\{outline:2px solid var\(--accent-ink\)/);
    // --accent only as a fill (a button, the logo mark), with its border in the same colour.
    const misuse: string[] = [];
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const decls = body!.split(";").map((d) => d.split(":")).map(([p, ...v]) => [p!.trim(), v.join(":").trim()] as const);
      const filled = decls.some(([p, v]) => /^background(-color)?$/.test(p) && v === "var(--accent)");
      for (const [p, v] of decls) {
        if (!/var\(--accent\)/.test(v) || /^background(-color)?$/.test(p) || (filled && /^border(-color)?$/.test(p))) continue;
        misuse.push(`${selector!.trim()} { ${p}: ${v} }`);
      }
    }
    expect(misuse).toEqual([]);
    // Inline styles in the console's scripts.
    const scripts = readdirSync(ADMIN, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".js"));
    for (const f of scripts) expect(readFileSync(join(ADMIN, f), "utf8"), f).not.toMatch(/var\(--accent\)/);
  });
});
