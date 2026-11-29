import type { Attachment } from "@embed-assistant/protocol";
import { ATTACHMENTS_PER_MESSAGE } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { detectKind, extractDocument, UnsupportedDocumentError } from "../knowledge/extract.js";
import { badRequest } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import type { ImageInput } from "../models/types.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;
type MediaType = Attachment["mediaType"];

/** Uploads not sent with a question within this time are purged. */
export const UNATTACHED_TTL_HOURS = 24;
/** Uploads waiting to be sent, per conversation. */
export const MAX_PENDING_PER_CONVERSATION = 12;
/** Text kept from one file (about 15k tokens); the rest is cut, and the model is told so. */
export const FILE_TEXT_MAX_CHARS = 60_000;

/** A Word file's content once unpacked; beyond this it is refused before it is opened (zip bombs). */
export const DOCX_MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

export const isImage = (mediaType: string) => mediaType.startsWith("image/");

/**
 * Total unpacked size a ZIP file declares in its central directory, or null when the
 * directory cannot be read (or uses ZIP64, which no normal Word file needs).
 */
export function zipUnpackedSize(b: Buffer): number | null {
  // The end-of-central-directory record sits in the last 22 bytes plus an optional comment of up to 64 KiB.
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) {
    if (b.readUInt32LE(i) !== 0x06054b50) continue;
    const count = b.readUInt16LE(i + 10);
    let at = b.readUInt32LE(i + 16);
    if (count === 0xffff || at === 0xffffffff) return null;
    let total = 0;
    for (let n = 0; n < count; n++) {
      if (at + 46 > b.length || b.readUInt32LE(at) !== 0x02014b50) return null;
      const size = b.readUInt32LE(at + 24);
      if (size === 0xffffffff) return null;
      total += size;
      at += 46 + b.readUInt16LE(at + 28) + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
    }
    return total;
  }
  return null;
}

/**
 * The image type from the file's first bytes. The declared Content-Type is
 * never trusted: only these four raster formats are accepted (no SVG, which
 * can carry script).
 */
export function sniffImage(b: Uint8Array): MediaType | null {
  const at = (i: number, ...bytes: number[]) => bytes.every((x, k) => b[i + k] === x);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return "image/gif";
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/**
 * Read an uploaded file (PDF, Word, Markdown, plain text or CSV) as text, once.
 * The type comes from the bytes and the name, never from the declared type alone;
 * anything else (HTML, archives, executables...) is refused.
 */
export async function readFileText(
  data: Uint8Array,
  o: { name: string | null; contentType: string },
): Promise<{ mediaType: MediaType; text: string; truncated: boolean }> {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const name = o.name ?? "";
  const kind = detectKind(o.contentType, name, bytes);
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  const mediaType: MediaType | null =
    kind === "pdf"
      ? "application/pdf"
      : kind === "docx"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : kind === "markdown"
          ? "text/markdown"
          : kind === "text"
            ? ext === "csv" || o.contentType.toLowerCase().startsWith("text/csv")
              ? "text/csv"
              : "text/plain"
            : null;
  if (!mediaType) throw badRequest("unsupported file: use PDF, Word (.docx), text, Markdown or CSV, or an image");
  if (kind === "docx") {
    const unpacked = zipUnpackedSize(bytes);
    if (unpacked === null || unpacked > DOCX_MAX_UNPACKED_BYTES) throw badRequest("the Word file could not be read (it is damaged or too large once unpacked)");
  }
  let text: string;
  try {
    text = (await extractDocument(bytes, { contentType: mediaType, name: name || "file" })).text.trim();
  } catch (err) {
    if (err instanceof UnsupportedDocumentError) throw badRequest(err.message);
    throw badRequest("the file could not be read (it may be damaged or password-protected)");
  }
  if (!text) throw badRequest("the file has no text to read");
  const truncated = text.length > FILE_TEXT_MAX_CHARS;
  return { mediaType, text: truncated ? text.slice(0, FILE_TEXT_MAX_CHARS) : text, truncated };
}

/** A display name without paths or control characters. */
export function cleanName(name: string | null | undefined): string | null {
  const n = (name ?? "")
    .replace(/[\\/]+/g, "_")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 200);
  return n || null;
}

interface AttachmentRow {
  id: string;
  tenant_id: string;
  conversation_id: string;
  message_id: string | null;
  media_type: MediaType;
  name: string | null;
  size: number;
  created_at: Date;
}

const toAttachment = (r: Pick<AttachmentRow, "id" | "media_type" | "name" | "size">): Attachment => ({
  id: r.id,
  mediaType: r.media_type,
  name: r.name,
  size: r.size,
});

export async function createAttachment(
  sql: Sql,
  a: { tenantId: string; conversationId: string; mediaType: MediaType; name: string | null; data: Uint8Array; text?: string | null; truncated?: boolean },
): Promise<Attachment> {
  return sql.begin(async (tx) => {
    // Serialise per conversation so the pending cap holds under concurrent uploads.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`att:${a.conversationId}`}, 0))`;
    const [pending] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attachments WHERE conversation_id = ${a.conversationId} AND message_id IS NULL
        AND created_at > now() - make_interval(hours => ${UNATTACHED_TTL_HOURS})`;
    if ((pending?.n ?? 0) >= MAX_PENDING_PER_CONVERSATION) {
      throw badRequest(`too many attachments waiting to be sent in this conversation (at most ${MAX_PENDING_PER_CONVERSATION})`);
    }
    const rows = await tx<AttachmentRow[]>`
      INSERT INTO attachments (id, tenant_id, conversation_id, media_type, name, size, data, text, truncated)
      VALUES (${newId("att")}, ${a.tenantId}, ${a.conversationId}, ${a.mediaType}, ${a.name}, ${a.data.byteLength}, ${Buffer.from(a.data)},
              ${a.text ?? null}, ${a.truncated ?? false})
      RETURNING id, tenant_id, conversation_id, message_id, media_type, name, size, created_at`;
    return toAttachment(rows[0]!);
  });
}

/**
 * Attach uploads to the question being sent (inside the run-creation transaction).
 * Every id must be an unsent upload of this conversation; otherwise nothing is attached.
 */
export async function claimAttachments(
  tx: Tx,
  p: { tenantId: string; conversationId: string; messageId: string; ids: string[] },
): Promise<Attachment[]> {
  const ids = [...new Set(p.ids)];
  if (!ids.length) return [];
  if (ids.length > ATTACHMENTS_PER_MESSAGE) throw badRequest(`at most ${ATTACHMENTS_PER_MESSAGE} attachments per question`);
  const rows = await tx<AttachmentRow[]>`
    UPDATE attachments SET message_id = ${p.messageId}
    WHERE tenant_id = ${p.tenantId} AND conversation_id = ${p.conversationId} AND message_id IS NULL AND id IN ${tx(ids)}
    RETURNING id, tenant_id, conversation_id, message_id, media_type, name, size, created_at`;
  if (rows.length !== ids.length) throw badRequest("unknown or already sent attachment (upload it to this conversation first)");
  // Keep the order the client sent them in.
  const meta = ids.map((id) => toAttachment(rows.find((r) => r.id === id)!));
  await tx`UPDATE messages SET attachments = ${tx.json(meta as never)} WHERE id = ${p.messageId}`;
  return meta;
}

/** The images of a question, for the model, in the order they were sent. */
export async function loadImages(sql: Sql, tenantId: string, messageId: string, order: string[]): Promise<ImageInput[]> {
  if (!order.length) return [];
  const rows = await sql<{ id: string; media_type: ImageInput["mediaType"]; data: Buffer }[]>`
    SELECT id, media_type, data FROM attachments WHERE tenant_id = ${tenantId} AND message_id = ${messageId} AND media_type LIKE 'image/%'`;
  return order
    .map((id) => rows.find((r) => r.id === id))
    .filter((r) => r !== undefined)
    .map((r) => ({ mediaType: r.media_type, data: r.data.toString("base64") }));
}

export interface FileText {
  name: string;
  mediaType: string;
  text: string;
  truncated: boolean;
  /** Sent with the question being answered (otherwise earlier in the conversation). */
  current: boolean;
}

/** Text of every file sent in a conversation, newest first: the model can still read them in later questions. */
export async function loadFileTexts(sql: Sql, tenantId: string, conversationId: string, currentMessageId: string): Promise<FileText[]> {
  const rows = await sql<{ name: string | null; media_type: string; text: string; truncated: boolean; message_id: string }[]>`
    SELECT name, media_type, text, truncated, message_id FROM attachments
    WHERE tenant_id = ${tenantId} AND conversation_id = ${conversationId} AND message_id IS NOT NULL AND text IS NOT NULL
    ORDER BY created_at DESC, id DESC LIMIT 20`;
  return rows.map((r) => ({ name: r.name ?? "file", mediaType: r.media_type, text: r.text, truncated: r.truncated, current: r.message_id === currentMessageId }));
}

/** One attachment with its bytes, scoped to a conversation. */
export async function getAttachmentData(
  sql: Sql,
  tenantId: string,
  conversationId: string,
  id: string,
): Promise<{ mediaType: MediaType; name: string | null; data: Buffer } | null> {
  const rows = await sql<{ media_type: MediaType; name: string | null; data: Buffer }[]>`
    SELECT media_type, name, data FROM attachments WHERE tenant_id = ${tenantId} AND conversation_id = ${conversationId} AND id = ${id}`;
  const r = rows[0];
  return r ? { mediaType: r.media_type, name: r.name, data: r.data } : null;
}

export async function deleteUnsentAttachment(sql: Sql, tenantId: string, conversationId: string, id: string): Promise<boolean> {
  const rows = await sql`
    DELETE FROM attachments WHERE tenant_id = ${tenantId} AND conversation_id = ${conversationId} AND id = ${id} AND message_id IS NULL
    RETURNING id`;
  return rows.length > 0;
}

/** Serve an attachment so a browser can only ever display an image, and downloads a file (never runs anything). */
export function attachmentResponse(a: { mediaType: MediaType; name?: string | null; data: Buffer }, cache: string): Response {
  const name = (a.name ?? "file").replace(/["\\\r\n]/g, "_");
  return new Response(new Uint8Array(a.data), {
    headers: {
      "content-type": a.mediaType,
      "content-length": String(a.data.byteLength),
      "content-disposition": isImage(a.mediaType)
        ? "inline"
        : `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "cache-control": cache,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "cross-origin",
    },
  });
}
