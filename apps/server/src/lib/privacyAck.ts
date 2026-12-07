/**
 * Acknowledgement of a widget's privacy notice before the first question (1.0.43). Not a consent: the
 * visitor confirms having read the notice. The server refuses questions until the conversation holds an
 * acknowledgement of the current version; a text-only client gets everything it must show in the refusal.
 */
import { createHash } from "node:crypto";
import { ackParts, ErrorCode, PRIVACY_ACK_TEXTS, type PrivacyAckNotice, textInLanguage } from "@embed-assistant/protocol";
import type { ConversationRow, WidgetRow } from "../db/store.js";
import { ApiError } from "./errors.js";
import { defaultLanguage } from "../i18n/messages.js";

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

/**
 * The text a visitor reads, by the language of their locale as every text per language (`pt-BR` reads `pt`): the
 * widget's text in their language, else the built-in one in their language, else the widget's text in its default
 * language (the installation's when the widget has none), else the built-in one in it, else the English one. Not the
 * language of what they write, as the handoff message: the browser shows this text before anything is written, and
 * a refusal shows the same one.
 */
export function ackText(ack: Pick<PrivacyAck, "texts">, locale: string | null | undefined, widgetLocale: string | null | undefined): string {
  const defaultLocale = widgetLocale || defaultLanguage();
  return (
    textInLanguage(ack.texts, locale) ??
    textInLanguage(PRIVACY_ACK_TEXTS, locale) ??
    textInLanguage(ack.texts, defaultLocale) ??
    textInLanguage(PRIVACY_ACK_TEXTS, defaultLocale) ??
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
