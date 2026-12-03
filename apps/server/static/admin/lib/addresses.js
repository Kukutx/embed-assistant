// ------------------------------------------------------------------ addresses typed in forms
// Plain functions (no page needed), so they can be tested on their own.

/**
 * One allowed website as an origin: "www.example.com/help" becomes https://www.example.com and
 * "*.example.com/help" https://*.example.com (https:// is added when missing, a page path dropped);
 * "*" stays. Anything else is left as typed, for the server to explain.
 */
export function siteOrigin(line) {
  const text = line.trim().replace(/\/+$/, "");
  if (text === "*") return text;
  const full = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  // The URL parser would encode the *: only the path is dropped here, the server normalizes the rest.
  if (text.includes("*")) return /^https?:\/\/[^/?#]*/i.exec(full)[0];
  try {
    const u = new URL(full);
    if ((u.protocol === "https:" || u.protocol === "http:") && (u.hostname.includes(".") || u.hostname === "localhost")) return u.origin;
  } catch {}
  return text;
}
