// The language files the build writes (dist/i18n/<code>.json), answered as the server's /widget/ route answers them.
import { STRINGS } from "../src/i18n/index.js";

/** The response for a language file's path, or undefined for any other path. */
export function languageFile(path: string): Response | undefined {
  const code = /\/widget\/i18n\/([a-z]+)\.json$/.exec(path)?.[1];
  if (!code) return undefined;
  const t = code !== "en" && Object.prototype.hasOwnProperty.call(STRINGS, code) ? STRINGS[code as keyof typeof STRINGS] : undefined;
  return { ok: !!t, status: t ? 200 : 404, headers: new Headers(), json: async () => t ?? { error: { code: "not_found" } } } as unknown as Response;
}
