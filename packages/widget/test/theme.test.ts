// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { accessibleAccent, contrast, contrastText, readableOn, toHex } from "../src/color.js";
import { PRESETS } from "../src/presets-full.js";
import { DEFAULT_Z_INDEX, DEFAULT_Z_INDEX_OPEN, PRESET_BASE, SYSTEM_FONT, presetName, type PresetName } from "../src/presets.js";
import { renderLauncher, resolveLook, safeImageUrl, shortLabel } from "../src/shared.js";
import { STYLES } from "../src/styles.js";
import { applyBaseTheme, hostAccent, resolveTheme, setStyle, setStyleNonce, stateTokens, type ThemeState } from "../src/theme-base.js";
import { applyTheme, resolveTheme as resolveChatTheme, resolveVariants, themeCss } from "../src/theme.js";
import { withoutOldTokens } from "./old-tokens.js";

const state = (s: Partial<ThemeState>): ThemeState => ({ preset: "default", accent: "#2563eb", dark: false, zIndex: DEFAULT_Z_INDEX, zIndexOpen: DEFAULT_Z_INDEX_OPEN, ...s });
const shadow = () => document.createElement("div").attachShadow({ mode: "open" });
/** The CSS of the root's stylesheets, by name, in cascade order. */
const sheets = (root: ShadowRoot) =>
  root.adoptedStyleSheets.map((s) => [(s as CSSStyleSheet & { gaName?: string }).gaName, [...s.cssRules].map((r) => withoutOldTokens(r.cssText)).join("")]);
/** Reads a token from the CSS text of a :host block. */
const token = (css: string, name: string, block = ":host{") => new RegExp(`${name}:([^;}]+)`).exec(css.slice(css.indexOf(block)))?.[1];
const HOST_BLOCKS = /:host(\(\[data-ga-scheme="?dark"?\]\))?\s*\{([^}]*)\}/g;
/** Custom properties after the cascade of the sheets' :host and dark :host rules, with var() resolved. */
function cascade(sheets: string[], dark: boolean): (name: string) => string {
  const vars: Record<string, string> = {};
  for (const css of sheets)
    for (const [, scheme, body] of css.matchAll(HOST_BLOCKS))
      if (!scheme || dark)
        for (const d of body!.split(";")) {
          const i = d.indexOf(":");
          if (d.trim().startsWith("--")) vars[d.slice(0, i).trim()] = d.slice(i + 1).trim();
        }
  const get = (v: string): string => v.replace(/var\((--[\w-]+)\)/g, (_, n: string) => get(vars[n] ?? ""));
  return (name) => get(vars[name] ?? "");
}

describe("colour helpers", () => {
  it("parses hex, short hex and opaque rgb", () => {
    expect(toHex("#ABC")).toBe("#aabbcc");
    expect(toHex(" #305631 ")).toBe("#305631");
    expect(toHex("rgb(48, 86, 49)")).toBe("#305631");
    expect(toHex("rgba(0,0,0,0)")).toBeUndefined();
    expect(toHex("red; background:url(x)")).toBeUndefined();
  });

  it("picks the text colour with the higher contrast", () => {
    expect(contrastText("#305631")).toBe("#ffffff");
    expect(contrastText("#ffe400")).toBe("#111111");
    // Mid-light accents used to get white text at 2.5:1.
    expect(contrastText("#10b981")).toBe("#111111");
    expect(contrastText("#28a745")).toBe("#111111");
  });

  it("keeps link colours readable without losing the brand hue", () => {
    for (const [accent, bg] of [["#ffcc00", "#ffffff"], ["#e11d48", "#ffffff"], ["#1e3a8a", "#17181b"]] as const) {
      expect(contrast(readableOn(accent, bg), bg)).toBeGreaterThanOrEqual(4.5);
    }
    expect(readableOn("#305631", "#ffffff")).toBe("#305631"); // already readable: unchanged
  });

  it("darkens an accent on which neither black nor white text reaches 4.5:1", () => {
    // #3a8a3f: white text 4.3:1, near-black 4.3:1.
    expect(Math.max(contrast("#3a8a3f", "#ffffff"), contrast("#3a8a3f", "#111111"))).toBeLessThan(4.5);
    const fixed = accessibleAccent("#3a8a3f");
    expect(contrast(fixed, contrastText(fixed))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(fixed, "#3a8a3f")).toBeLessThan(1.2); // a small step, same hue
    for (const ok of ["#305631", "#ffcc00", "#0066cc"]) expect(accessibleAccent(ok)).toBe(ok);
  });

  it("always finds text that reaches 4.5:1: pure black on the mid tones", () => {
    expect(contrastText("#3a8a3f")).toBe("#000000");
    expect(accessibleAccent("#3a8a3f")).not.toBe("#3a8a3f"); // the Institutional style still darkens it for white text
    const steps = [0, 51, 102, 119, 136, 153, 204, 255];
    for (const r of steps)
      for (const g of steps)
        for (const b of steps) {
          const c = `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
          expect(contrast(c, contrastText(c)), c).toBeGreaterThanOrEqual(4.5);
        }
  });
});

describe("presets", () => {
  it("accepts names and aliases, falls back to default", () => {
    expect(presetName("institutional")).toBe("institutional");
    expect(presetName("PA")).toBe("institutional");
    expect(presetName("unknown")).toBe("default");
    expect(presetName("toString")).toBe("default");
    expect(presetName(undefined)).toBe("default");
  });

  it("every full preset contains its launcher tokens (the loader and the app agree)", () => {
    for (const [name, base] of Object.entries(PRESET_BASE)) {
      const full = PRESETS[name as keyof typeof PRESETS];
      for (const [k, v] of Object.entries(base.tokens ?? {})) expect(full.tokens?.[k]).toBe(v);
      for (const [k, v] of Object.entries(base.dark ?? {})) expect(full.dark?.[k]).toBe(v);
      expect(full.zIndex).toBe(base.zIndex);
      expect(full.accessibleAccent).toBe(base.accessibleAccent);
    }
  });

  it("only sets tokens that styles.ts declares", () => {
    const declared = new Set([...STYLES.matchAll(/(--ga-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    for (const preset of Object.values(PRESETS)) {
      for (const k of [...Object.keys(preset.tokens ?? {}), ...Object.keys(preset.dark ?? {})]) expect(declared, k).toContain(k);
    }
  });

  it("institutional: text feedback, author and time, headings, z-index 1035, 16px title", () => {
    expect(PRESETS.institutional).toMatchObject({ feedback: "text", meta: "name-time", sections: true, zIndex: 1035 });
    expect(PRESETS.institutional.tokens?.["--ga-title-size"]).toBe("16px");
    expect(PRESET_BASE.institutional.tokens).toMatchObject({ "--ga-focus": "#c46a00", "--ga-launcher-pill-radius": "4px" });
  });
});

describe("styles", () => {
  it("every token used has a default (or is set by the theme)", () => {
    const declared = new Set([...STYLES.matchAll(/(--ga-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    // Written by the theme from the state (theme-base.ts stateTokens), always present.
    for (const k of Object.keys(stateTokens(state({ offsetX: 0, offsetY: 0 })))) declared.add(k);
    const used = new Set([...STYLES.matchAll(/var\((--ga-[a-z0-9-]+)/g)].map((m) => m[1]));
    const missing = [...used].filter((t) => !declared.has(t));
    expect(missing).toEqual([]);
  });

  it("institutional font: Titillium Web where the site has it, else the system font of the default (no Tahoma or Geneva)", () => {
    const font = PRESET_BASE.institutional.tokens!["--ga-font"]!;
    expect(font).not.toMatch(/Tahoma|Geneva/);
    expect(font).toBe(`"Titillium Web",${SYSTEM_FONT}`);
    expect(PRESETS.institutional.tokens!["--ga-font"]).toBe(font);
    expect(SYSTEM_FONT).toMatch(/^system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue","Noto Sans",.*"Microsoft YaHei",sans-serif$/);
    expect(STYLES).toContain(`--ga-font:${SYSTEM_FONT};`); // the default font
  });

  it("the AI tag on answers looks like the text around it: no box, same size and colour, a dot before it", () => {
    const rules = [...STYLES.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1]!.trim(), body: m[2]! }));
    // No box.
    expect(rules.filter((r) => r.sel.includes(".ga-ai") && /border|background|padding/.test(r.body)).map((r) => r.sel)).toEqual([]);
    // Size and colour set once for the whole line (.ga-meta likewise), never for the tag or the subtitle.
    const line = rules.find((r) => r.sel === ".ga-title-sub")!.body;
    expect(line).toContain("font-size:var(--ga-font-size-xs)");
    expect(line).toContain("color:var(--ga-muted)");
    // On a header in the brand colour, the header's text colour.
    expect(rules.find((r) => r.sel === ":host([data-ga-header=solid]) .ga-title-sub")?.body).toBe("color:inherit");
    // A long subtitle or name in a meta line is cut on one line, never wrapped.
    const cut = rules.find((r) => r.sel.split(",").includes(".ga-meta b") && r.body.includes("text-overflow:ellipsis"));
    expect(cut?.sel.split(",")).toContain(".ga-subtitle");
    expect(cut?.body).toContain("white-space:nowrap");
    expect(cut?.body).toContain("overflow:hidden");
    expect(rules.find((r) => r.sel === ".ga-meta")?.body).toContain("white-space:nowrap");
    // Names in meta lines in the line's own weight; a person's dot never squeezed by a long name.
    expect(rules.find((r) => r.sel === ".ga-meta b")?.body).toBe("font-weight:400");
    expect(rules.find((r) => r.sel === ".ga-author-dot")?.body).toContain("flex:none");
    const own = rules.filter((r) => /\.ga-(subtitle|ai)\b/.test(r.sel) && /(^|;)\s*(color|font-size|font-weight):/.test(r.body));
    expect(own.map((r) => r.sel)).toEqual([]);
    const dot = rules.find((r) => r.sel.endsWith("+.ga-ai>[title]::before"));
    expect(dot?.sel).toBe(".ga-meta b+.ga-ai>[title]::before"); // "Assistente · IA · 11:39"
    expect(dot?.body).toContain('content:"·"');
  });
});

describe("theme resolution", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("style");
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  it("explicit colour > host colour (auto / preset) > saved > default", () => {
    document.documentElement.style.setProperty("--bs-primary", "#305631");
    expect(resolveTheme({ accentColor: "#8a1538" }, { accentColor: "#111111" }, false, "#2563eb").accent).toBe("#8a1538");
    expect(resolveTheme({ accentColor: "auto" }, { accentColor: "#111111" }, false, "#2563eb").accent).toBe("#305631");
    expect(resolveTheme({ preset: "institutional" }, { accentColor: "#111111" }, false, "#2563eb").accent).toBe("#305631");
    expect(resolveTheme({}, { accentColor: "#111111" }, false, "#2563eb").accent).toBe("#111111");
    expect(resolveTheme({}, undefined, false, "#2563eb").accent).toBe("#2563eb");
  });

  it("host colour order: --ga-brand, CSS variables, a .btn-primary probe, theme-color", () => {
    document.head.innerHTML =
      '<meta name="theme-color" content="#8a1538"><style>.btn.btn-primary{background-color:#004d99}.brand-button{background-color:#7a1f5c}</style>';
    expect(hostAccent()).toBe("#004d99"); // probe before theme-color
    expect(hostAccent("")).toBe("#8a1538"); // probe off
    expect(hostAccent("button.brand-button")).toBe("#7a1f5c"); // own probe selector
    expect(document.body.children.length).toBe(0); // probe element removed
    document.documentElement.style.setProperty("--bs-primary", "#305631");
    expect(hostAccent()).toBe("#305631");
    document.documentElement.style.setProperty("--ga-brand", "#a61d24");
    expect(hostAccent()).toBe("#a61d24");
  });

  it("ignores Bootstrap's stock blue and near-white colours", () => {
    document.documentElement.style.setProperty("--bs-primary", "#0d6efd");
    document.head.innerHTML = '<meta name="theme-color" content="#ffffff">';
    expect(hostAccent("")).toBeUndefined();
    document.head.innerHTML = '<meta name="theme-color" content="#8a1538">';
    expect(hostAccent("")).toBe("#8a1538");
  });

  it("dark mode follows the setting and the system preference", () => {
    expect(resolveTheme({ mode: "dark" }, undefined, false, "#2563eb").dark).toBe(true);
    expect(resolveTheme({}, { mode: "auto" }, true, "#2563eb").dark).toBe(true);
    expect(resolveTheme({}, { mode: "light" }, true, "#2563eb").dark).toBe(false);
  });

  it("z-index: embed option > saved > preset > default, and 0 is a value", () => {
    expect(resolveTheme({ zIndex: 0 }, { zIndex: 500 }, false, "#2563eb").zIndex).toBe(0);
    expect(resolveTheme({}, { zIndex: 0 }, false, "#2563eb").zIndex).toBe(0);
    expect(resolveTheme({ preset: "institutional" }, { zIndex: null }, false, "#2563eb").zIndex).toBe(1035);
    expect(resolveTheme({ preset: "institutional", zIndex: 99 }, undefined, false, "#2563eb").zIndex).toBe(99);
    expect(resolveTheme({}, undefined, false, "#2563eb").zIndex).toBe(DEFAULT_Z_INDEX);
    expect(resolveTheme({ zIndex: -5 }, { zIndex: 1.5 }, false, "#2563eb").zIndex).toBe(DEFAULT_Z_INDEX);
  });

  it("open panel z-index: embed option > saved > preset > default, apart from the button's (chat UI only)", () => {
    const open = (o: Parameters<typeof resolveTheme>[0], saved?: Parameters<typeof resolveTheme>[1]) => resolveChatTheme(o, saved, false, "#2563eb").zIndexOpen;
    expect(open({ zIndexOpen: 0 }, { zIndexOpen: 500 })).toBe(0);
    expect(open({}, { zIndexOpen: 500 })).toBe(500);
    expect(open({}, { zIndexOpen: null })).toBe(DEFAULT_Z_INDEX_OPEN);
    expect(open({ zIndexOpen: -5 }, { zIndexOpen: 1.5 })).toBe(DEFAULT_Z_INDEX_OPEN);
    expect(open({ zIndexOpen: 2147483648 })).toBe(DEFAULT_Z_INDEX_OPEN);
    // Every built-in preset opens above accessibility and cookie widgets, also those that keep the button low.
    for (const preset of Object.keys(PRESET_BASE)) expect(open({ preset }), preset).toBe(DEFAULT_Z_INDEX_OPEN);
    const pa = resolveChatTheme({ preset: "institutional", zIndex: 10 }, { zIndex: 20 }, false, "#2563eb");
    expect([pa.zIndex, pa.zIndexOpen]).toEqual([10, DEFAULT_Z_INDEX_OPEN]);
    // The loader never shows the panel: its theme leaves the panel's stacking out.
    expect(resolveTheme({ zIndexOpen: 7 }, { zIndexOpen: 400 }, false, "#2563eb").zIndexOpen).toBeUndefined();
    // The default sits above the 2147483645 that such widgets use, within the CSS maximum.
    expect(DEFAULT_Z_INDEX_OPEN).toBeGreaterThan(2147483645);
    expect(DEFAULT_Z_INDEX_OPEN).toBeLessThanOrEqual(2147483647);
    // A preset value comes after the embed option and the saved one (the full presets: the loader never shows the panel).
    const base = PRESETS.minimal;
    base.zIndexOpen = 3000;
    try {
      expect(open({ preset: "minimal" })).toBe(3000);
      expect(open({ preset: "minimal" }, { zIndexOpen: 400 })).toBe(400);
      expect(open({ preset: "minimal", zIndexOpen: 7 }, { zIndexOpen: 400 })).toBe(7);
    } finally {
      delete base.zIndexOpen;
    }
  });

  it("the open panel stacks with its own token; the button, the hint and an inline chat keep the button's", () => {
    const s = resolveChatTheme({ zIndex: 1035, zIndexOpen: 5000 }, undefined, false, "#2563eb");
    expect(stateTokens(s)).toMatchObject({ "--ga-z-index": "1035" });
    expect(stateTokens(s)).not.toHaveProperty("--ga-z-index-open");
    expect(token(themeCss(s), "--ga-z-index-open")).toBe("5000");
    expect(token(themeCss(state({ zIndexOpen: undefined })), "--ga-z-index-open")).toBe(String(DEFAULT_Z_INDEX_OPEN));
    // The declarations of the rule that starts with the selector (a line or a "}" before it).
    const rule = (selector: string) => new RegExp(`(?:^|[}\\n])${selector.replace(/\./g, "\\.")}(?:,[^{]*)?\\{([^}]*)`).exec(STYLES)?.[1] ?? "";
    expect(rule(".ga-panel")).toContain("z-index:var(--ga-z-index-open)");
    expect(rule(".ga-panel.ga-inline")).toContain("z-index:var(--ga-z-index)");
    expect(token(STYLES, "--ga-z-index-open")).toBe(String(DEFAULT_Z_INDEX_OPEN));
  });

  it("offsets: embed option > saved, written as tokens only when set", () => {
    const s = resolveTheme({ offsetY: 96 }, { offsetX: 24, offsetY: 10 }, false, "#2563eb");
    expect([s.offsetX, s.offsetY]).toEqual([24, 96]);
    expect(stateTokens(s)).toMatchObject({ "--ga-offset-x": "24px", "--ga-offset-y": "96px", "--ga-z-index": String(DEFAULT_Z_INDEX) });
    expect(stateTokens(resolveTheme({}, { offsetX: null }, false, "#2563eb"))).not.toHaveProperty("--ga-offset-x");
    expect(resolveTheme({ offsetX: 401 }, undefined, false, "#2563eb").offsetX).toBeUndefined();
  });

  it("institutional fixes an accent that cannot carry text; the default preset keeps it", () => {
    const pa = resolveTheme({ preset: "institutional", accentColor: "#3a8a3f" }, undefined, false, "#2563eb").accent;
    expect(contrast(pa, contrastText(pa))).toBeGreaterThanOrEqual(4.5);
    expect(resolveTheme({ accentColor: "#3a8a3f" }, undefined, false, "#2563eb").accent).toBe("#3a8a3f");
  });

  it("links are readable on the backgrounds they are drawn on, boxed answers in dark mode included", () => {
    const css = themeCss(state({ preset: "institutional", accent: "#305631", dark: true }));
    const darkLink = token(css, "--ga-accent-link", ":host([data-ga-scheme=dark]){")!;
    expect(contrast(darkLink, "#25272c")).toBeGreaterThanOrEqual(4.5); // --ga-surface, the box of an answer
    expect(contrast(darkLink, "#17181b")).toBeGreaterThanOrEqual(4.5); // --ga-bg
    const lightLink = token(css, "--ga-accent-link")!;
    expect(contrast(lightLink, "#f5f6f7")).toBeGreaterThanOrEqual(4.5);
  });

  it("writes the theme last and sets the variant attributes on the host", () => {
    const root = shadow();
    setStyle(root, "styles", ":host{--ga-accent:#000}", true);
    applyBaseTheme(root, state({ preset: "institutional", accent: "#305631" }));
    applyTheme(root, state({ preset: "institutional", accent: "#305631" }));
    expect(sheets(root).map(([name]) => name)).toEqual(["styles", "base-theme", "theme"]);
    expect(sheets(root).at(-1)![1]).toContain("--ga-accent: #305631");
    const host = root.host;
    expect(host.getAttribute("data-ga-header")).toBe("solid");
    expect(host.getAttribute("data-ga-suggestions")).toBe("list");
    expect(host.getAttribute("data-ga-feedback")).toBe("text");
    expect(host.getAttribute("data-ga-meta")).toBe("name-time");
    expect(host.getAttribute("data-ga-sections")).toBe("true");
    expect(host.getAttribute("data-ga-scheme")).toBe("light");
  });

  it("variants: the saved theme's choice, else the preset's, else the default", () => {
    expect(resolveVariants(state({}))).toEqual({ header: "plain", suggestions: "cards", messages: "bubble", feedback: "icons", meta: "none", sections: false });
    expect(resolveVariants(state({ preset: "institutional" }))).toMatchObject({ header: "solid", feedback: "text", meta: "name-time", sections: true });
    const own = state({ preset: "institutional", theme: { feedbackStyle: "icons", messageMeta: "none", sections: false } });
    expect(resolveVariants(own)).toMatchObject({ feedback: "icons", meta: "none", sections: false });
    expect(resolveVariants(state({ theme: { feedbackStyle: "emoji" } })).feedback).toBe("icons");
  });

  it("applies the saved radius only with the default preset", () => {
    expect(themeCss(state({ radius: 0 }))).toContain("--ga-radius:0px");
    expect(themeCss(state({ preset: "institutional", radius: 0 }))).toContain("--ga-radius:4px");
    expect(themeCss(state({ preset: "institutional", radius: 0 }))).not.toContain("--ga-radius:0px");
  });

  it("focus halo stands out from the ring it surrounds: any accent, light and dark, before and after the chat loads", () => {
    const styles = [...STYLES.matchAll(HOST_BLOCKS)].map((m) => m[0]).join("");
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    const steps = [0, 0x33, 0x66, 0x99, 0xcc, 0xff];
    const grid = steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => `#${hex(r)}${hex(g)}${hex(b)}`)));
    for (const preset of Object.keys(PRESETS) as PresetName[])
      for (const accent of ["#ffe600", "#a3e635", "#00ffff", "#ffffff", "#111111", ...grid])
        for (const dark of [false, true]) {
          const s = state({ preset, accent, dark });
          // Chat loaded: styles.ts, then the theme. The ring is --ga-focus.
          const app = cascade([styles, themeCss(s)], dark);
          // Button only: the loader's ring is var(--ga-focus, var(--ga-accent)).
          const root = shadow();
          applyBaseTheme(root, s);
          const btn = cascade(sheets(root).map(([, css]) => css!), dark);
          const pairs = [[app("--ga-focus"), app("--ga-focus-halo")], [btn("--ga-focus") || btn("--ga-accent"), btn("--ga-focus-halo")]];
          // 3:1 is the floor for a focus indicator; the halo is picked like text, so it reaches 4.5:1.
          for (const [ring, halo] of pairs) expect(contrast(toHex(ring)!, toHex(halo)!), `${preset} ${accent} ${dark ? "dark" : "light"}`).toBeGreaterThanOrEqual(4.5);
        }
  });
});

describe("stylesheets without inline <style> (CSP)", () => {
  it("replaces a named sheet in place, moving it last (or first)", () => {
    const root = shadow();
    setStyle(root, "a", ".a{color:red}");
    setStyle(root, "b", ".b{color:red}");
    const a = root.adoptedStyleSheets[0];
    setStyle(root, "a", ".a{color:blue}");
    expect(root.adoptedStyleSheets).toHaveLength(2);
    expect(root.adoptedStyleSheets[1]).toBe(a); // same sheet object, now last
    expect(sheets(root)[1]![1]).toContain("blue");
    setStyle(root, "c", ".c{}", true);
    expect(sheets(root).map(([n]) => n)).toEqual(["c", "b", "a"]);
    expect(root.querySelector("style")).toBeNull();
  });

  it("falls back to <style> with the nonce where constructed sheets are missing", () => {
    const desc = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "adoptedStyleSheets")!;
    // @ts-expect-error simulate an older browser
    delete ShadowRoot.prototype.adoptedStyleSheets;
    try {
      const root = shadow();
      setStyleNonce(root, "n0nce");
      setStyle(root, "a", ".a{}");
      setStyle(root, "b", ".b{}");
      setStyle(root, "a", ".a{color:blue}");
      const styles = [...root.querySelectorAll("style")];
      expect(styles.map((s) => s.textContent)).toEqual([".b{}", ".a{color:blue}"]);
      expect(styles.every((s) => s.getAttribute("nonce") === "n0nce")).toBe(true);
    } finally {
      Object.defineProperty(ShadowRoot.prototype, "adoptedStyleSheets", desc);
    }
  });
});

describe("image icon", () => {
  const server = "http://192.168.1.20:8787";
  const logo = `${server}/v1/widgets/wgt_1/logo?v=abc`;

  it("accepts https, http on localhost and the widget's own server; nothing else", () => {
    expect(safeImageUrl("https://cdn.example.org/logo.png")).toBe("https://cdn.example.org/logo.png");
    expect(safeImageUrl("http://localhost:8787/v1/widgets/wgt_1/logo")).toBe("http://localhost:8787/v1/widgets/wgt_1/logo");
    expect(safeImageUrl(logo, server)).toBe(logo);
    // Third-party http stays refused, also when the widget's own server is on http.
    for (const bad of ["http://cdn.example.org/logo.png", "http://192.168.1.20:8787.evil.example/logo.png", "http://192.168.1.20:8788/logo.png", "javascript:alert(1)", "data:image/png;base64,AAAA", ""])
      expect(safeImageUrl(bad, server), bad).toBeNull();
    expect(safeImageUrl(logo)).toBeNull();
  });

  it("shows the organization logo from the config, and the built-in icon when it cannot be loaded", () => {
    const b = document.createElement("button");
    renderLauncher(b, resolveLook({ apiBase: server }, { icon: "help", iconUrl: logo }), false);
    const img = b.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(logo);
    expect(img.getAttribute("alt")).toBe(""); // the button has its own name
    img.dispatchEvent(new Event("error"));
    expect(b.querySelector("img")).toBeNull();
    expect(b.querySelector(".ga-look-icon svg")).not.toBeNull();
  });
});

describe("launcher", () => {
  it("cuts a long label at a word boundary", () => {
    expect(shortLabel("Hai bisogno di aiuto?")).toBe("Hai bisogno di aiuto?");
    const long = shortLabel("Chiedi all'assistente virtuale del Comune di Esempio");
    expect(long).toBe("Chiedi all'assistente virtuale del…");
    expect(long.length).toBeLessThanOrEqual(40);
    expect(shortLabel("x".repeat(60))).toBe(`${"x".repeat(39)}…`);
  });

  it("is a toggle with one name: aria-expanded changes, the name does not", () => {
    const b = document.createElement("button");
    b.setAttribute("data-ga-name", "Assistente virtuale");
    b.setAttribute("aria-label", "Chiudi la chat"); // what an older chat UI writes before rendering
    renderLauncher(b, { icon: "chat" }, true);
    expect([b.getAttribute("aria-label"), b.getAttribute("aria-expanded")]).toEqual(["Assistente virtuale", "true"]);
    renderLauncher(b, { icon: "chat" }, false);
    expect([b.getAttribute("aria-label"), b.getAttribute("aria-expanded")]).toEqual(["Assistente virtuale", "false"]);
    renderLauncher(b, { launcherLabel: "Serve aiuto?" }, true);
    expect(b.getAttribute("aria-label")).toBe("Serve aiuto?"); // a visible label is the name, open or closed
  });

  it("takes an explicit shape over the preset's: embed option, then saved setting", () => {
    const radius = (s: ThemeState) => stateTokens(s)["--ga-launcher-radius"];
    expect(radius(resolveTheme({ preset: "minimal", launcherShape: "square" }, undefined, false, "#2563eb"))).toBe("4px");
    expect(radius(resolveTheme({ launcherShape: "circle" }, { preset: "minimal", launcherShape: "square" }, false, "#2563eb"))).toBe("50%");
    expect(radius(resolveTheme({}, { launcherShape: "square" }, false, "#2563eb"))).toBe("4px");
    // Unset or unknown: the preset decides (no state token).
    expect(radius(resolveTheme({ preset: "institutional", launcherShape: "oval" }, undefined, false, "#2563eb"))).toBeUndefined();
  });
});
