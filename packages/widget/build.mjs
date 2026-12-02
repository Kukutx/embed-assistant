// Builds dist/loader.js (tiny, embed this) and dist/assistant.<hash>.js (lazy-loaded UI).
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const pkg = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
const common = { bundle: true, minify: true, format: "iife", target: ["es2020", "chrome90", "firefox90", "safari15"], legalComments: "none", write: false };

await rm("dist", { recursive: true, force: true });
await mkdir("dist", { recursive: true });

const app = await build({ ...common, entryPoints: ["src/app.ts"], define: { __VERSION__: JSON.stringify(pkg.version) } });
const appCode = app.outputFiles[0].contents;
const hash = createHash("sha256").update(appCode).digest("hex").slice(0, 10);
const appFile = `assistant.${hash}.js`;
await writeFile(`dist/${appFile}`, appCode);
await writeFile("dist/assistant.js", appCode);

const loader = await build({
  ...common,
  entryPoints: ["src/loader.ts"],
  define: { __VERSION__: JSON.stringify(pkg.version), __APP_FILE__: JSON.stringify(appFile) },
});
await writeFile("dist/loader.js", loader.outputFiles[0].contents);

// The Markdown renderer as a module, so the admin console shows answers the way the widget does.
const markdown = await build({ ...common, format: "esm", entryPoints: ["src/markdown.ts"] });
await writeFile("dist/markdown.js", markdown.outputFiles[0].contents);
await writeFile("dist/manifest.json", JSON.stringify({ version: pkg.version, loader: "loader.js", app: appFile }, null, 2));

// Type declarations for sites written in TypeScript: served as /widget/embed-assistant.d.ts.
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
const PUBLIC = ["PageContextInput", "UserTokenProvider", "EventName", "ToolRegistration", "Listener", "SearchResult", "EmbedAssistantApi"];
await writeFile(
  "dist/embed-assistant.d.ts",
  `// embed-assistant widget ${pkg.version}: types of window.EmbedAssistant and window.EmbedAssistantConfig.
// Add this file to your project (or reference it) to type the global API.
export {};
declare global {
${PUBLIC.map(pick).join("\n").replace(/^(?=.)/gm, "  ")}
  /** Options for loading the widget without data-* attributes (set before loader.js runs). */
  interface EmbedAssistantConfig {
    widgetId: string;
    apiBase?: string;
    locale?: string;
    position?: "bottom-right" | "bottom-left";
    /** "#rrggbb", or "auto" to use the host page brand colour (--ea-brand, --bs-primary, .btn-primary, meta theme-color). */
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
    /** Stacking order of the button and panel (0 to 2147483647); default: the widget setting, then the preset. */
    zIndex?: number;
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
  interface Window {
    EmbedAssistant?: EmbedAssistantApi;
    EmbedAssistantConfig?: EmbedAssistantConfig;
  }
}
`,
);

const kb = (b) => `${(b.length / 1024).toFixed(1)} KB`;
console.log(`widget ${pkg.version}: loader.js ${kb(loader.outputFiles[0].contents)}, ${appFile} ${kb(appCode)}`);

// Size budget: catches a runtime import that drags a library (e.g. zod from the protocol package) into the bundle.
// The loader runs on every page view, so it also has a gzip budget (what visitors actually download).
// 18 KB raw / 7.5 KB gzip (was 14 / 6, measured 17.2 / 7.2 in 1.0.41): the launcher styles are design tokens with
// fallbacks and the loader resolves the theme before the chat UI exists (preset, host brand colour with one probe,
// contrast fix, stacking, offsets, focus halo). The rest is hardening for hostile pages: constructed stylesheets
// (no inline <style>, so a strict CSP works), DOM-clobbering checks, the command queue, launcher texts in 8 languages.
// App 160 KB (was 150, measured 152.6 in 1.0.41): lazy-loaded on hover or open; the chat UI gained text feedback,
// meta lines, start-screen sections, the header menu and new texts in 8 languages.
const BUDGET = { loader: 18 * 1024, loaderGzip: 7.5 * 1024, app: 160 * 1024 };
const loaderGzip = gzipSync(loader.outputFiles[0].contents).length;
if (loader.outputFiles[0].contents.length > BUDGET.loader || loaderGzip > BUDGET.loaderGzip || appCode.length > BUDGET.app) {
  console.error(
    `widget bundle over budget (loader ${kb(loader.outputFiles[0].contents)} / 18 KB, gzip ${(loaderGzip / 1024).toFixed(1)} KB / 7.5 KB, app ${kb(appCode)} / 160 KB)`,
  );
  process.exit(1);
}
