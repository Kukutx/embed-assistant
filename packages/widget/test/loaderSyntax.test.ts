// The loader is built with `?.` as written (build.mjs). V8 8.0-9.0 (Chrome 80-90, inside the widget's targets) mishandle a
// call with spread arguments inside an optional chain, `a?.(...b)` or `a?.b(...c)` (crbug.com/v8/11558), so the loader
// must have none. Checked on the loader as bundled (every module it uses), with ESLint's parser.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Linter, type Linter as L } from "eslint";
import { expect, it } from "vitest";

const config: L.Config[] = [
  {
    languageOptions: { ecmaVersion: "latest", sourceType: "script" },
    rules: { "no-restricted-syntax": ["error", { selector: "ChainExpression CallExpression > SpreadElement", message: "spread argument in an optional chain" }] },
  },
];
const findings = (code: string) => new Linter().verify(code, config).map((m) => `${m.line}:${m.column} ${m.message}`);

it("the check finds a call with spread arguments in an optional chain, and nothing else", () => {
  expect(findings("a?.(...b); c?.d(...e); f?.g.h(...i); j?.k(l)?.m(...n);")).toHaveLength(4);
  expect(findings("a?.(b); c?.d(e); f(...g); h?.[i]; const j = [...k]; l({ ...m });")).toEqual([]);
});

it("the loader has no call with spread arguments inside an optional chain", async () => {
  const out = await build({
    entryPoints: [fileURLToPath(new URL("../src/loader.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "iife",
    // As written: no syntax lowered, so the check sees the loader's own chains.
    target: "esnext",
    define: { __VERSION__: '"test"', __APP_FILE__: '"assistant.test.js"' },
  });
  const code = out.outputFiles[0]!.text;
  expect(code).toContain("?.");
  expect(findings(code)).toEqual([]);
});
