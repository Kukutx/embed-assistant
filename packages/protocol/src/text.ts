/**
 * Text rules shared by the schemas. No lookbehind and no newer string methods, so the patterns
 * work in every runtime this package targets.
 */
import { z } from "zod";

/** NUL, or a UTF-16 surrogate without its pair: never real text, and no database stores them. */
const UNSTORABLE = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/;

export const STORABLE_TEXT_HINT = "must not contain NUL characters or invalid Unicode";

/** True when the text can be stored as it is (no NUL, no unpaired surrogate). */
export const isStorableText = (value: string): boolean => !UNSTORABLE.test(value);

/** The text without NUL characters, with unpaired surrogates replaced by U+FFFD. */
export function toStorableText(value: string): string {
  if (isStorableText(value)) return value;
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0) continue;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
      } else out += "\ufffd";
    } else if (c >= 0xdc00 && c <= 0xdfff) out += "\ufffd";
    else out += value[i]!;
  }
  return out;
}

/**
 * A refinement's message for people with a stable `reason` code for clients (sent in a 400's
 * `error.details[].reason`).
 */
export const because = (message: string, reason: string) => ({ message, params: { reason } });

const storable = because(STORABLE_TEXT_HINT, "text_unstorable");

/** Any free text: refuses what cannot be stored. */
export const Text = () => z.string().refine(isStorableText, storable);

/**
 * Characters a name or label must not contain: controls, unpaired surrogates and invisible format
 * characters (text-direction marks, overrides and isolates, zero-width spaces). The zero-width
 * joiners stay: some scripts and emoji need them.
 */
const HIDDEN = /[\p{Cc}\p{Cs}]|(?![\u200c\u200d])\p{Cf}/u;
/** Something a person can see: a letter, digit, punctuation mark or symbol. */
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

export const VISIBLE_LINE_HINT = "must be visible text on one line, without control or text-direction characters";

/** True for "" or a line with something visible and nothing hidden (normal right-to-left text is fine). */
export const isVisibleLine = (value: string): boolean => !HIDDEN.test(value) && (value === "" || VISIBLE.test(value));

/** Text shown on one line (labels, hints, notices): runs of spaces and line breaks become one space. */
export const OneLine = () =>
  z
    .string()
    .overwrite((v) => v.replace(/\s+/g, " "))
    .trim()
    .refine(isStorableText, storable);

/** A name or label people see (on one line): see isVisibleLine. */
export const VisibleLine = () => OneLine().refine(isVisibleLine, because(VISIBLE_LINE_HINT, "text_not_visible"));
