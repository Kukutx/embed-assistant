/**
 * Acknowledgement of a widget's privacy notice before the first question (1.0.43). Not a consent: the
 * visitor confirms having read the notice. The server refuses questions until the conversation holds an
 * acknowledgement of the current version; a text-only client gets everything it must show in the refusal.
 */
import { createHash } from "node:crypto";
import { ackParts, ErrorCode, PRIVACY_ACK_TEXTS, type PrivacyAckNotice } from "@embed-assistant/protocol";
import type { ConversationRow, WidgetRow } from "../db/store.js";
import { ApiError } from "./errors.js";

export interface PrivacyAck {
  /** Changes with the notice address and any text (also the built-in ones): visitors are asked again. */
  version: string;
  url: string;
  texts: Record<string, string>;
  reaskDays: number | null;
}

/** The widget's acknowledgement, or null when it asks for none. */
export function privacyAckOf(widget: Pick<WidgetRow, "theme">): PrivacyAck | null {
  const a = widget.theme.privacyAck;
  const url = widget.theme.privacyUrl;
  if (!a?.enabled || !url) return null;
  const texts = a.texts ?? {};
  const sorted = (r: Readonly<Record<string, string>>) => Object.keys(r).sort().map((k) => [k, r[k]]);
  const version = createHash("sha256")
    .update(JSON.stringify([url, sorted(texts), sorted(PRIVACY_ACK_TEXTS)]))
    .digest("base64url")
    .slice(0, 16);
  return { version, url, texts, reaskDays: a.reaskDays ?? null };
}

/** The text of `texts` for a locale: the tag itself, then its language (`pt-BR` → `pt`); case does not matter. */
function textFor(texts: Readonly<Record<string, string>>, locale: string | null | undefined): string | null {
  const tag = locale?.trim().toLowerCase().replace(/_/g, "-");
  if (!tag) return null;
  const byTag = new Map(Object.entries(texts).map(([k, v]) => [k.toLowerCase(), v]));
  return byTag.get(tag) ?? byTag.get(tag.split("-")[0]!) ?? null;
}

/**
 * The text a visitor reads: the widget's text in their language, else the built-in one in their language,
 * else the widget's text in its default language, else the built-in one in it, else the English one.
 */
export function ackText(ack: Pick<PrivacyAck, "texts">, locale: string | null | undefined, defaultLocale: string | null | undefined): string {
  return (
    textFor(ack.texts, locale) ??
    textFor(PRIVACY_ACK_TEXTS, locale) ??
    textFor(ack.texts, defaultLocale) ??
    textFor(PRIVACY_ACK_TEXTS, defaultLocale) ??
    PRIVACY_ACK_TEXTS.en!
  );
}

/** What a client shows before the first question, in the visitor's language (see PrivacyAckNotice). */
export function ackNotice(ack: PrivacyAck, locale: string | null | undefined, defaultLocale: string | null | undefined): PrivacyAckNotice {
  const parts = ackParts(ackText(ack, locale, defaultLocale));
  return {
    version: ack.version,
    text: parts.map((p) => p.text).join(""),
    markdown: parts.map((p) => (p.link ? `[${p.text}](${p.url ?? ack.url})` : p.text)).join(""),
    links: parts.filter((p) => p.link).map((p) => ({ label: p.text, url: p.url ?? ack.url })),
    url: ack.url,
    reaskDays: ack.reaskDays,
  };
}

/** The conversation holds an acknowledgement of this version, recent enough when the widget asks again after some days. */
export function ackGiven(conv: Pick<ConversationRow, "privacy_ack_at" | "privacy_ack_version">, ack: PrivacyAck, now = Date.now()): boolean {
  if (conv.privacy_ack_version !== ack.version || !conv.privacy_ack_at) return false;
  return ack.reaskDays === null || now - conv.privacy_ack_at.getTime() < ack.reaskDays * 86_400_000;
}

/** 428 `privacy_ack_required`, with what to show. */
export const privacyAckRequired = (notice: PrivacyAckNotice) =>
  new ApiError(ErrorCode.PrivacyAckRequired, "acknowledge the privacy notice first: POST /v1/conversations/{id}/privacy-ack with details.version", notice);
