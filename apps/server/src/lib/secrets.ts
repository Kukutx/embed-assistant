/**
 * Hides key-like strings in text that came from another server (error bodies, messages), before it
 * is logged: such bodies may echo the request's credentials.
 */

const HIDDEN = "[hidden]";

const RULES: [RegExp, string][] = [
  // Authorization headers and similar: "Bearer abc", "Basic abc".
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  // Header or field names followed by a value: x-api-key: abc, "api_key": "abc", password=abc.
  [/\b((?:x-)?api[_-]?key|access[_-]?token|refresh[_-]?token|token|client[_-]?secret|secret|password|authorization)("?\s*[:=]\s*"?)[^\s"',&}]{4,}/gi, `$1$2${HIDDEN}`],
  // Keys in addresses: ?key=abc, &token=abc, &sig=abc.
  [/([?&](?:key|token|sig|signature|code)=)[^&\s"'#]+/gi, `$1${HIDDEN}`],
  // Well-known key shapes: sk-..., sk-ant-..., AIza..., ghp_..., xox?-..., AKIA..., ga_admin_... (and ea_admin_..., keys made before 1.0.45: alias until 1.0.48)
  [/\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|(?:ga|ea)_(?:admin|mcp)_[A-Za-z0-9_-]{8,})/g, HIDDEN], // alias until 1.0.48
];

export function maskSecrets(text: string): string {
  let out = text;
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out;
}
