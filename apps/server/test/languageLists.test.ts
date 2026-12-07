/**
 * One list of languages: the widget's interface files, the loader's own texts and the server's language files
 * name the same codes, and the console has no list of its own (it reads the server's, GET /v1/admin/defaults).
 * Adding a language is one file for the widget and one for the server, plus a line in each index; this test
 * names whatever was forgotten.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LANGUAGE_FILES, LANGUAGES } from "../src/i18n/languages/index.js";
import { LOCALES, STRINGS } from "../../../packages/widget/src/i18n/index.js";
import { LAUNCHER_TEXTS } from "../../../packages/widget/src/i18n/launcher.js";

const sorted = (codes: readonly string[]) => [...codes].sort();
const files = (dir: string) =>
  readdirSync(fileURLToPath(new URL(dir, import.meta.url)))
    .filter((f) => /^[a-z]{2,3}\.ts$/.test(f))
    .map((f) => f.slice(0, -3));

describe("the languages of the widget, the loader, the server and the console", () => {
  it("agree", () => {
    expect(sorted(LOCALES)).toEqual(sorted(LANGUAGES));
    expect(sorted(Object.keys(LAUNCHER_TEXTS))).toEqual(sorted(LANGUAGES));
  });

  it("have a file each, and every file is in its index", () => {
    expect(sorted(files("../src/i18n/languages/"))).toEqual(sorted(LANGUAGES));
    expect(sorted(files("../../../packages/widget/src/i18n/"))).toEqual(sorted(LOCALES));
    for (const l of LANGUAGES) {
      expect(LANGUAGE_FILES[l].name.trim(), l).not.toBe("");
      expect(Object.keys(STRINGS[l as keyof typeof STRINGS]).sort(), l).toEqual(Object.keys(STRINGS.en).sort());
    }
  });

  it("leave the console without a list of its own", () => {
    const admin = fileURLToPath(new URL("../static/admin/", import.meta.url));
    const sources = ["lib", "views"].flatMap((d) => readdirSync(join(admin, d)).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(admin, d, f), "utf8")));
    for (const text of sources) {
      expect(text).not.toMatch(/WIDGET_LOCALES/);
      // A table of interface languages by their own names, as the console had before 1.0.43.
      expect(text).not.toMatch(/\["it",\s*"Italiano"\]/);
    }
    expect(readFileSync(join(admin, "lib", "languages.js"), "utf8")).toContain('"/defaults"');
  });
});
