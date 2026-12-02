/** Links shown by the chat: which addresses are allowed and how they open. */

const ALLOWED = new Set(["http:", "https:", "mailto:"]);

/** An address resolved against the page (so "/servizi" works), or null if it is not http(s) or mailto. */
export function webUrl(raw: string | null | undefined, base: string = location.href): string | null {
  const s = raw?.trim();
  if (!s) return null;
  try {
    const u = new URL(s, base);
    return ALLOWED.has(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/** True for web pages on another site: they open in a new tab. Same-site pages and e-mail stay in this tab. */
export function opensNewTab(href: string, origin: string = location.origin): boolean {
  try {
    const u = new URL(href);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin !== origin;
  } catch {
    return false;
  }
}
