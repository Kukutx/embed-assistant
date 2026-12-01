// Lint rules for the plain JavaScript in this repository: the admin console (browser
// ES modules served as they are, no build step), Node scripts and tests.
// TypeScript is checked by `tsc` in strict mode (`pnpm typecheck`); typescript-eslint
// does not support TypeScript 7 yet.
import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "playwright-report/**", "test-results/**"] },
  js.configs.recommended,
  {
    files: ["apps/server/static/**/*.js"],
    languageOptions: { sourceType: "module", globals: globals.browser },
  },
  {
    files: ["**/*.mjs", "playwright.config.js"],
    languageOptions: { sourceType: "module", globals: globals.node },
  },
  {
    // Browser tests run in Node; callbacks passed to page.evaluate() run in the page.
    files: ["e2e/**/*.js"],
    languageOptions: { sourceType: "module", globals: { ...globals.node, ...globals.browser } },
  },
  {
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      eqeqeq: ["error", "smart"],
      "no-var": "error",
      "prefer-const": "error",
      // Storage access may throw (private windows, blocked site data); those catches are empty on purpose.
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
];
