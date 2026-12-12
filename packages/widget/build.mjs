// Builds dist/loader.js (tiny, embed this) and dist/assistant.<hash>.js (lazy-loaded UI).
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const pkg = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));

// CSS in /* css */ template literals ships without comments and line breaks (the source keeps them).
// A break is dropped next to { } ; , where CSS never needs it, else it becomes a space.
const compactCss = (css) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, "\n")
    .replace(/\s*\n\s*/g, (m, i, s) => (/[{};,]/.test(s[i - 1] ?? "") || /[{}]/.test(s[i + m.length] ?? "") ? "" : " "))
    .trim();
const css = {
  name: "compact-css",
  setup(b) {
    b.onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, async ({ path }) => {
      const src = await readFile(path, "utf8");
      if (!src.includes("/* css */ `")) return undefined;
      // Plain ${name} values are kept as they are; templates with other ${} or escapes are left whole.
      return { contents: src.replace(/\/\* css \*\/ `((?:[^`$\\]|\$\{\w+\})*)`/g, (_, t) => "`" + compactCss(t) + "`"), loader: "ts" };
    });
  },
};
const common = { bundle: true, minify: true, format: "iife", target: ["es2020", "chrome90", "firefox90", "safari15"], legalComments: "none", write: false, plugins: [css] };

await rm("dist", { recursive: true, force: true });
await mkdir("dist", { recursive: true });

const app = await build({ ...common, entryPoints: ["src/app.ts"], define: { __VERSION__: JSON.stringify(pkg.version) } });
const appCode = app.outputFiles[0].contents;
const hash = createHash("sha256").update(appCode).digest("hex").slice(0, 10);
const appFile = `assistant.${hash}.js`;
await writeFile(`dist/${appFile}`, appCode);
await writeFile("dist/assistant.js", appCode);

// The button styles and moving hints of 1.0.47 (launcher-look.ts): fetched by the loader only for the widgets that use
// them, so the default button's weight does not grow.
const lookChunk = await build({ ...common, entryPoints: ["src/launcher-look.ts"] });
const lookCode = lookChunk.outputFiles[0].contents;
const lookFile = `launcher.${createHash("sha256").update(lookCode).digest("hex").slice(0, 10)}.js`;
await writeFile(`dist/${lookFile}`, lookCode);

// The loader keeps `?.` as written. For chrome90 esbuild rewrites every `a?.b` as `a == null ? void 0 : a.b` (126 B gzip
// here, paid on every page view), only because V8 8.0-9.0 (Chrome 80-90) mishandle spread arguments in a call inside an
// optional chain, `a?.(...b)` or `a?.b(...c)` (crbug.com/v8/11558; Babel's bugfix-v8-spread-parameters-in-optional-chaining
// rewrites just those). The loader has no such call: a check below, on the file as shipped, keeps it so. Every other `?.`
// and `??` runs natively in all the targets.
const loader = await build({
  ...common,
  entryPoints: ["src/loader.ts"],
  supported: { "optional-chain": true },
  define: { __VERSION__: JSON.stringify(pkg.version), __APP_FILE__: JSON.stringify(appFile), __LOOK_FILE__: JSON.stringify(lookFile) },
});
await writeFile("dist/loader.js", loader.outputFiles[0].contents);

// The Markdown renderer as a module, so the admin console shows answers the way the widget does.
const markdown = await build({ ...common, format: "esm", entryPoints: ["src/markdown.ts"] });
await writeFile("dist/markdown.js", markdown.outputFiles[0].contents);
// The built-in icons and the text colour on the accent, so the console's preview draws the button as the widget does.
const look = await build({ ...common, format: "esm", entryPoints: ["src/shared.ts"] });
await writeFile("dist/look.js", look.outputFiles[0].contents);
await writeFile("dist/manifest.json", JSON.stringify({ version: pkg.version, loader: "loader.js", app: appFile, launcher: lookFile }, null, 2));

// The interface texts of each language but English (which the chat UI holds): dist/i18n/<code>.json, fetched only for
// the language in use (src/i18n/load.ts). UTF-8 JSON: fetch reads it as UTF-8 whatever the charset, so letters stay unescaped.
const i18n = await build({ ...common, format: "esm", entryPoints: ["src/i18n/index.ts"] });
const { STRINGS } = await import(`data:text/javascript;base64,${Buffer.from(i18n.outputFiles[0].contents).toString("base64")}`);
await mkdir("dist/i18n", { recursive: true });
const langFiles = Object.entries(STRINGS)
  .filter(([code]) => code !== "en")
  .map(([code, t]) => [`i18n/${code}.json`, Buffer.from(JSON.stringify(t))]);
for (const [name, body] of langFiles) await writeFile(`dist/${name}`, body);
// One language in the chat UI: the texts of every language in it mean that index.ts was imported there.
if (app.outputFiles[0].text.match(/\bcloseChat:/g)?.length !== 1) {
  console.error("widget: the chat UI holds the texts of more than one language (import i18n/en.ts, not i18n/index.ts)");
  process.exit(1);
}
// What only the open chat needs stays in the chat UI: the button's close cross (shared.ts CLOSE_ICON, by its value), the
// open panel's stacking (theme.ts resolveTheme) and its print rule (styles.ts).
const { CLOSE_ICON } = await import(`data:text/javascript;base64,${Buffer.from(look.outputFiles[0].contents).toString("base64")}`);
for (const [what, text] of [["the close cross (CLOSE_ICON)", CLOSE_ICON], ["the open panel's stacking (--ga-z-index-open)", "--ga-z-index-open"], ["the panel's rules (.ga-panel)", ".ga-panel"]]) {
  if (!text || loader.outputFiles[0].text.includes(text)) {
    console.error(`widget: loader.js holds ${what}, which only the open chat needs: keep it in the chat UI`);
    process.exit(1);
  }
}
// What only the button styles and moving hints of 1.0.47 need stays in their own file (launcher-look.ts), checked by
// their class names on both files, so a renamed class cannot pass unseen.
for (const text of ["ga-l-capsule", "ga-line", "ga-lines"]) {
  if (!lookChunk.outputFiles[0].text.includes(text) || loader.outputFiles[0].text.includes(text)) {
    console.error(`widget: loader.js holds the button styles' "${text}", or ${lookFile} lacks it: keep them in launcher-look.ts`);
    process.exit(1);
  }
}
// No call with spread arguments inside an optional chain in the loader as shipped (Chrome 80-90, see the loader's build).
// ESLint's parser finds them; it is tried on such calls first, so a check that finds nothing cannot pass unseen.
const { Linter } = await import("eslint");
const spreadInChain = (code) =>
  new Linter().verify(code, [
    {
      languageOptions: { ecmaVersion: "latest", sourceType: "script" },
      rules: { "no-restricted-syntax": ["error", { selector: "ChainExpression CallExpression > SpreadElement", message: "spread argument in an optional chain" }] },
    },
  ]);
const spreadFound = spreadInChain(loader.outputFiles[0].text);
if (spreadInChain("a?.(...b); c?.d(...e); f?.g.h(...i); j?.k(l)?.m(...n); o(...p); q?.(r);").length !== 4 || spreadFound.length) {
  console.error(`widget: loader.js has a call with spread arguments inside an optional chain, or the check failed: ${spreadFound.map((m) => `${m.line}:${m.column} ${m.message}`).join("; ") || "the check found none in its sample"}`);
  process.exit(1);
}

// Type declarations for sites written in TypeScript: served as /widget/m-ai-a.d.ts.
// Built from the public types in shared.ts so they cannot drift from the code.
const shared = await readFile(new URL("./src/shared.ts", import.meta.url), "utf8");
// \r?\n: a Windows checkout has CRLF line endings, and a "}\r" line would never end the type below.
const sharedLines = shared.split(/\r?\n/);
const pick = (name) => {
  const at = sharedLines.findIndex((l) => new RegExp(`^export (interface|type) ${name}\\b`).test(l));
  if (at < 0) throw new Error(`build: type ${name} not found in shared.ts`);
  let from = at;
  while (from > 0 && /^\s*(\/\*\*|\*)/.test(sharedLines[from - 1])) from--; // its doc comment
  let to = at;
  if (sharedLines[at].startsWith("export interface")) while (sharedLines[to] !== "}") to++;
  else while (!sharedLines[to].trimEnd().endsWith(";")) to++;
  return sharedLines.slice(from, to + 1).join("\n").replace(/^export /m, "");
};
const PUBLIC = ["PageContextInput", "UserTokenProvider", "EventName", "ToolRegistration", "Listener", "SearchResult", "MAiAApi"];
await writeFile(
  "dist/m-ai-a.d.ts",
  `// m-ai-a widget ${pkg.version}: types of window.MAiA and window.MAiAConfig.
// Add this file to your project (or reference it) to type the global API.
export {};
declare global {
${PUBLIC.map(pick).join("\n").replace(/^(?=.)/gm, "  ")}
  /** Options for loading the widget without data-* attributes (set before loader.js runs). */
  interface MAiAConfig {
    widgetId: string;
    apiBase?: string;
    locale?: string;
    position?: "bottom-right" | "bottom-left";
    /** "#rrggbb", or "auto" to use the host page brand colour (--ga-brand, --bs-primary, .btn-primary, meta theme-color). */
    accentColor?: string;
    /** Element read for the host brand colour, "tag.class.class" (default ".btn.btn-primary"; "" = none). */
    accentProbe?: string;
    mode?: "light" | "dark" | "auto";
    /** Design preset: "default", "institutional", "minimal" or "rounded" (docs/theming.md). */
    preset?: "default" | "institutional" | "minimal" | "rounded";
    icon?: "chat" | "help" | "support" | "sparkle";
    iconUrl?: string;
    launcherLabel?: string;
    teaser?: string;
    teaserDelay?: number;
    launcher?: boolean;
    open?: boolean;
    pageContext?: boolean;
    /** false leaves the answer text out of the "message" event. */
    messageContent?: boolean;
    /** Stacking order of the button (0 to 2147483647); default: the widget setting, then the preset. */
    zIndex?: number;
    /** Stacking order of the open panel (0 to 2147483647); default: the widget setting, then above accessibility and cookie widgets. */
    zIndexOpen?: number;
    /** Distance in px (0 to 400) of the button and panel from the side and the bottom of the window. */
    offsetX?: number;
    offsetY?: number;
    /** Floating button shape; default: the widget setting, then the preset (round). */
    launcherShape?: "circle" | "square";
    /** "session" keeps the conversation only until the tab is closed (shared computers); default: the widget setting. */
    storage?: "local" | "session";
    /** Nonce for the widget's <style> elements on pages whose CSP needs one (default: the loader script's nonce). */
    nonce?: string;
    target?: string;
    /** Your own wording for any of the widget's texts, by key (e.g. for a language it does not ship). */
    strings?: Record<string, string>;
  }
  type EmbedAssistantApi = MAiAApi; // the old name, an alias until 1.0.48
  type EmbedAssistantConfig = MAiAConfig; // the old name, an alias until 1.0.48
  interface Window {
    MAiA?: MAiAApi;
    MAiAConfig?: MAiAConfig;
    EmbedAssistant?: MAiAApi; // the old name, an alias until 1.0.48
    EmbedAssistantConfig?: MAiAConfig; // the old name, an alias until 1.0.48
  }
}
`,
);

// ASCII only: a CDN may serve the chunks without a charset on a page in another encoding (write \u escapes in regexes).
for (const [name, out] of [["loader.js", loader], [appFile, app], [lookFile, lookChunk], ["markdown.js", markdown], ["look.js", look]]) {
  const at = out.outputFiles[0].text.search(/[\u0080-￿]/);
  if (at >= 0) {
    console.error(`widget: ${name} has a non-ASCII character at ${at}: ${JSON.stringify(out.outputFiles[0].text.slice(at - 30, at + 10))}`);
    process.exit(1);
  }
}

const kb = (b) => `${(b.length / 1024).toFixed(1)} KB`;
console.log(`widget ${pkg.version}: loader.js ${kb(loader.outputFiles[0].contents)}, ${appFile} ${kb(appCode)}, ${lookFile} ${kb(lookCode)}, ${langFiles.map(([n, b]) => `${n} ${kb(b)}`).join(", ")}`);

// Size budget: catches a runtime import that drags a library (e.g. zod from the protocol package) into the bundle.
// The loader runs on every page view, so it also has a gzip budget (what visitors actually download).
// 18 KB raw / 7.5 KB gzip (was 14 / 6, measured 17.2 / 7.2 in 1.0.41): the launcher styles are design tokens with
// fallbacks and the loader resolves the theme before the chat UI exists (preset, host brand colour with one probe,
// contrast fix, stacking, offsets, focus halo). The rest is hardening for hostile pages: constructed stylesheets
// (no inline <style>, so a strict CSP works), DOM-clobbering checks, the command queue, launcher texts in 8 languages.
// 18.3 / 7.6 KB in 1.0.42 (measured 18,714 / 7,708 B): one language order shared with the chat UI, the warning for a second
// tag, and starting the chat UI on the next page while a request for a person is open (its unread badge). The system
// font stack (one constant for every preset) is paid for by shipping the launcher CSS compact as well.
// 18.5 / 7.7 KB (2026-12-03, 1.0.43; measured 18,851 / 7,790 B with zlib, 137 / 22 B more): the open panel's own stacking
// level (data-z-index-open, saved setting, preset, default), resolved with the button's. The loader's copy of the panel
// z-index rule is gone: styles.ts sets it.
// App 189.2 KB (was 164; measured 159.9 before and 189.1 after the 1.0.42 fixes): lazy-loaded on hover or open. The 1.0.42
// fixes add following an answer again after a reload, the queue for a question asked meanwhile, upload reasons, the
// unread badge, handoff notices kept across reloads, the fixed AI tag, and 17 texts in 8 languages (non-ASCII is written
// as \u escapes, so Chinese and Japanese texts take 6 bytes a character). Shipping the CSS compact (compactCss) saves 2.1 KB; three texts no code used were removed.
// The last 0.2 KB: page tools taken over by another page once the one that asked is gone (Web Locks), refused users
// kept apart, and the short wait for identify() on pages that kept a signed-in user's state.
// 190.2 KB (measured 190.0): shared computers and several tabs. identify() during a session request, one wait shared
// by every caller, nothing kept loaded before the visitor is known, page tools started once across tabs and pages in
// the back/forward cache, and the unread badge after a network error.
// 190.5 KB (measured 195,069 B, 516 B more): one record per run and per page tool call, kept forward only and swept
// after an hour (tabs writing at once undid each other's), the same user identified again keeps the chat, pages in
// the back/forward cache wait for their own tools and stop waiting for a run's lock (a question being sent goes on),
// and a refused lock counts as none (the page that asked runs its tools). The AI tag as plain text, in the line under every
// answer, fits in the same room.
// 191.5 KB (measured 196,027 B, 958 B more): readable links. A bare address shows its host and path, without its
// parameters (also when read aloud), and a link alone in its paragraph shows as a button.
// 192.2 KB (2026-12-03, 1.0.43; measured 196,812 B, 738 B more): a source number never starts a line (the end of the word
// before it, the numbers after it and their punctuation kept together), names cut with "…" shown whole on hover, and the
// AI notice marked with the language of its texts.
// 192.8 KB (2026-12-03, 1.0.43; measured 197,385 B, 573 B more): a person taking over shows at once while the chat is
// open, also without a request (the conversation followed while the visitor looks at it, picked up where it stopped).
// 193.2 KB (2026-12-03, 1.0.43; measured 197,774 B, 389 B more): review fixes. Nothing followed once the widget is
// removed, a conversation whose load failed followed once used, and the word kept with a source number made of letters,
// digits and punctuation only, cut only between characters (never inside an emoji, a flag or a joined letter), with four
// numbers at most together.
// 193.4 KB (2026-12-03, 1.0.43; measured 197,969 B, 195 B more): the open panel's own stacking level, with its token.
// 193.8 KB (2026-12-04, 1.0.43; measured 198,399 B, 430 B more): one link after a closing colon ("Book here: [Book](…) [1]")
// shows as a button too, on a line of its own, with its source numbers beside it; no link inside a list item does.
// 200 KB (2026-12-04, 1.0.43; measured 204,467 B, 6,068 B more): the acknowledgement of the privacy notice before the
// first question, with its texts in the eight languages of the widget (1.75 KB; non-Latin letters as \u escapes).
// 170 KB (2026-12-07, 1.0.43; measured 162,920 B, 41,821 B less than the 204,741 B before), lowered so the saving is
// not used up unseen: the chat UI holds English only; the other seven languages are files of their own
// (dist/i18n/<code>.json, 4.9-6.6 KB, 2.3-2.9 KB gzip), fetched for the language in use. Where the language files are
// written, a check fails the build if the texts of more languages come back into the chat UI.
// Loader 19.0 / 7.9 KB (2026-12-07, 1.0.43; measured 19,342 / 8,045 B, 491 / 255 B more than 18,851 / 7,790): the
// language choice shared with the chat UI (the button's label and teaser follow the visitor's language), the language
// file fetched beside the chat UI so it opens in that language, and a 3-second limit on that fetch.
// Loader 20.0 / 8.3 KB (2026-12-09, 1.0.45; measured 20,198 / 8,468 B, 1,028 / 411 B more than 19,170 / 8,057 after the
// rename): the old names the widget still reads until 1.0.48 (scripts/rename/INVENTORY.md, aliases 1 to 6). Lower it
// again when they go.
// Loader, same budgets (2026-12-09, 1.0.45; measured 19,351 / 8,256 B, 872 / 229 B less than 20,223 / 8,485 with the pause): room
// for the next widget changes. 95 B gzip: what only the open chat needs left for the chat UI (the button's close cross, the
// panel's stacking and print rule); the rest runs before the first open. 126 B: `?.` kept as written (the loader's build).
// The loader names the chat UI's file by its content hash: those 10 hex characters cost 4-8 B of gzip depending on which
// they are (3,000 random hashes), so a change to the chat UI alone moved the loader's measure. It is measured with a fixed
// name plus the most the hash costs, or as it is when that is more: what visitors download, never under-counted.
// 182 KB (2026-12-11, 1.0.47; measured 186,022 / 57,235 B gzip, 11,972 / 3,377 B more than 174,050 / 53,858): asking
// before a request for a person (the card with Yes and No, from the person button, a typed request and the assistant's
// offer), the wait with the minutes waited and its cancel button, the end at the server's limit followed in every tab,
// and the office's contacts after it.
// 183 KB (2026-12-11, 1.0.47; measured 186,496 / 57,469 B gzip at the raise, 474 / 234 B more than 182 KB's measure):
// the handoff card's answers kept as a line after a reload, waits and offers on the server's clock (its Date header and
// its times), the focus kept in the chat when a card goes, contacts that break only between their parts, the wait's
// second line; less the line after two minutes' wait.
// Loader, same budgets (2026-12-12, 1.0.47; measured 19,754 / 8,436 B, 221 / 101 B more than 19,533 / 8,335): the hook
// that fetches the button styles and moving hints when the server marks the config (`launcherLook`), for 3 s at most,
// the name of that file (a second hash, counted as above), and no hint while paused or opened at load. Their code is
// that file (launcher.<hash>.js, 14,340 / 5,938 B), with its own budget: 15 KB (was 14 KB for 12,710 B before the
// review's fixes). Only widgets that use the styles fetch it, so it costs a default widget nothing.
const BUDGET = { loader: 20 * 1024, loaderGzip: 8.3 * 1024, app: 183 * 1024, look: 15 * 1024 };
const HASH_GZIP = 8;
const loaderGzip = Math.max(
  gzipSync(loader.outputFiles[0].contents).length,
  gzipSync(loader.outputFiles[0].text.replace(appFile, appFile.replace(/[0-9a-f]{10}/, "0".repeat(10))).replace(lookFile, lookFile.replace(/[0-9a-f]{10}/, "1".repeat(10)))).length + 2 * HASH_GZIP,
);
console.log(`widget ${pkg.version}: loader.js gzip ${loaderGzip} B with the hash at most (budget ${Math.floor(BUDGET.loaderGzip)} B)`);
if (loader.outputFiles[0].contents.length > BUDGET.loader || loaderGzip > BUDGET.loaderGzip || appCode.length > BUDGET.app || lookCode.length > BUDGET.look) {
  const limit = (n) => `${(n / 1024).toFixed(1)} KB`;
  console.error(
    `widget bundle over budget (loader ${kb(loader.outputFiles[0].contents)} / ${limit(BUDGET.loader)}, gzip ${(loaderGzip / 1024).toFixed(1)} KB / ${limit(BUDGET.loaderGzip)}, app ${kb(appCode)} / ${limit(BUDGET.app)}, ${lookFile} ${kb(lookCode)} / ${limit(BUDGET.look)})`,
  );
  process.exit(1);
}
