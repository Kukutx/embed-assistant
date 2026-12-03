import type { Attachment } from "@embed-assistant/protocol";
import { ATTACHMENTS_PER_MESSAGE, ErrorCode } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { detectKind, DocumentReadError, documentProblem, extractDocument } from "../knowledge/extract.js";
import type { ParseLimits } from "../knowledge/parse.js";
import { ApiError, badRequest } from "../lib/errors.js";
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

/** How much of a visitor's file is read: a few hundred pages is far more than fits in the text kept anyway. */
export const FILE_PARSE_LIMITS: ParseLimits = { maxPages: 300, timeoutMs: 30_000, maxUnpackedBytes: 64 * 1024 * 1024, partial: true, lane: "visitor" };

export const isImage = (mediaType: string) => mediaType.startsWith("image/");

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
  o: { name: string | null; contentType: string; signal?: AbortSignal },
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
  if (!mediaType) throw new ApiError(ErrorCode.FileType, "unsupported file: use PDF, Word (.docx), text, Markdown or CSV, or an image");
  let text: string;
  let partial = false;
  try {
    // The declared type as sent, so its charset (text/plain; charset=gbk) reaches the decoder.
    const doc = await extractDocument(bytes, { contentType: o.contentType || mediaType, name: name || "file", limits: FILE_PARSE_LIMITS, signal: o.signal });
    text = doc.text.trim();
    partial = doc.truncated === true;
  } catch (err) {
    // A busy server is not the file's fault: say so in a way clients retry.
    if (err instanceof DocumentReadError && err.retryable) throw new ApiError(ErrorCode.RateLimited, err.message, undefined, 30);
    const problem = documentProblem(err);
    if (problem) throw new ApiError(problem === "file_type" ? ErrorCode.FileType : ErrorCode.FileUnreadable, (err as Error).message);
    throw new ApiError(ErrorCode.FileUnreadable, "the file could not be read (it may be damaged or password-protected)");
  }
  if (!text) throw new ApiError(ErrorCode.FileUnreadable, "the file has no text to read");
  const truncated = partial || text.length > FILE_TEXT_MAX_CHARS;
  return { mediaType, text: text.slice(0, FILE_TEXT_MAX_CHARS), truncated };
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

/** The tenant's attachment storage cap would be exceeded. */
export class StorageFullError extends Error {}

export async function createAttachment(
  sql: Sql,
  a: { tenantId: string; conversationId: string; mediaType: MediaType; name: string | null; data: Uint8Array; text?: string | null; truncated?: boolean },
  /** The tenant's storage cap in bytes (0 = none), checked with the insert. */
  storageCap = 0,
): Promise<Attachment> {
  return sql.begin(async (tx) => {
    if (storageCap) {
      // Serialise per tenant so concurrent uploads cannot pass the cap together (on any instance).
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`att-tenant:${a.tenantId}`}, 0))`;
      const [row] = await tx<{ used: string }[]>`SELECT coalesce(sum(size), 0)::bigint AS used FROM attachments WHERE tenant_id = ${a.tenantId}`;
      if (Number(row?.used ?? 0) + a.data.byteLength > storageCap) throw new StorageFullError();
    }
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
