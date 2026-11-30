/**
 * Bytes to text in the encoding they were written in. Many sites and files still use a
 * legacy encoding (Windows-1252 CSV exports from spreadsheets, GBK or Shift_JIS pages,
 * UTF-16 text files), and reading them as UTF-8 garbles every accent or character.
 *
 * Order: byte order mark, then the declared charset (HTTP header, then an HTML meta tag),
 * then UTF-8 when the bytes are valid UTF-8, else Windows-1252 (which never fails, and is
 * what browsers assume for undeclared Western text).
 */

/** Labels that only say "Western single-byte": valid UTF-8 under them is UTF-8 mislabelled. */
const WESTERN = new Set(["iso-8859-1", "latin1", "l1", "us-ascii", "ascii", "windows-1252", "cp1252", "iso8859-1", "iso_8859-1"]);

export function bomEncoding(b: Uint8Array): "utf-8" | "utf-16le" | "utf-16be" | null {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return "utf-8";
  if (b[0] === 0xff && b[1] === 0xfe) return "utf-16le";
  if (b[0] === 0xfe && b[1] === 0xff) return "utf-16be";
  return null;
}

/** The charset a Content-Type header or an HTML document declares, lowercased. */
export function declaredCharset(contentType: string, head?: string): string | null {
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader.toLowerCase();
  if (head === undefined) return null;
  const meta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1];
  return meta ? meta.toLowerCase() : null;
}

function tryDecode(encoding: string, b: Uint8Array, fatal: boolean): string | null {
  try {
    return new TextDecoder(encoding, { fatal }).decode(b);
  } catch {
    return null;
  }
}

export function decodeText(bytes: Uint8Array, o: { contentType?: string; html?: boolean } = {}): string {
  const bom = bomEncoding(bytes);
  // TextDecoder drops the BOM itself.
  if (bom) return tryDecode(bom, bytes, false) ?? "";
  const asUtf8 = tryDecode("utf-8", bytes, true);
  const head = o.html ? Buffer.from(bytes.subarray(0, 4096)).toString("latin1") : undefined;
  const declared = declaredCharset(o.contentType ?? "", head);
  if (declared && declared !== "utf-8" && declared !== "utf8" && !(asUtf8 !== null && WESTERN.has(declared))) {
    const text = tryDecode(declared, bytes, false);
    if (text !== null) return text;
  }
  return asUtf8 ?? tryDecode("windows-1252", bytes, false) ?? Buffer.from(bytes).toString("utf8");
}
