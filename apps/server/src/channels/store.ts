/**
 * Channel connections: an adapter's settings on a channel widget, its secrets (one JSON object encrypted with
 * SECRET_KEY, write-only in the API), and what the console shows about it.
 */
import { randomBytes } from "node:crypto";
import type { ChannelConnection, ChannelConnectionInput, ChannelField } from "@embed-assistant/protocol";
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import type { WidgetRow } from "../db/store.js";
import { encrypt } from "../lib/crypto.js";
import { badRequest } from "../lib/errors.js";
import { isUnreadable, readSecret } from "../lib/storedSecrets.js";
import { iso, isoOrNull } from "../lib/time.js";
import type { ChannelAdapter, Connection } from "./adapter.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

export interface ConnectionRow {
  widget_id: string;
  tenant_id: string;
  provider: string;
  enabled: boolean;
  settings: Record<string, string | number | boolean | null>;
  secrets_enc: string | null;
  last_in_at: Date | null;
  last_out_at: Date | null;
  last_error: string | null;
  last_error_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** The address a provider calls for a channel widget. */
export const webhookUrlOf = (publicBaseUrl: string, widgetId: string) => `${publicBaseUrl.replace(/\/+$/, "")}/v1/channels/${encodeURIComponent(widgetId)}/webhook`;

const isSecretField = (f: ChannelField) => f.kind === "secret" || f.kind === "generated";

export async function getConnection(sql: Tx, tenantId: string, widgetId: string): Promise<ConnectionRow | null> {
  const [row] = await sql<ConnectionRow[]>`SELECT * FROM channel_connections WHERE tenant_id = ${tenantId} AND widget_id = ${widgetId}`;
  return row ?? null;
}

/** A channel widget and its connection, by the widget id in the provider's call (an active tenant's only). */
export async function connectionForCall(sql: Tx, widgetId: string): Promise<{ widget: WidgetRow; conn: ConnectionRow } | null> {
  const [row] = await sql<(WidgetRow & { c: ConnectionRow })[]>`
    SELECT w.*, row_to_json(cc.*) AS c FROM widgets w
      JOIN tenants t ON t.id = w.tenant_id
      JOIN channel_connections cc ON cc.widget_id = w.id
    WHERE w.id = ${widgetId} AND w.kind = 'channel' AND t.status = 'active'`;
  if (!row) return null;
  const { c, ...widget } = row;
  return { widget: widget as WidgetRow, conn: reviveDates(c) };
}

/** row_to_json gives dates as strings. */
export function reviveDates(c: ConnectionRow): ConnectionRow {
  const d = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string));
  return { ...c, last_in_at: d(c.last_in_at), last_out_at: d(c.last_out_at), last_error_at: d(c.last_error_at), created_at: d(c.created_at)!, updated_at: d(c.updated_at)! };
}

/** The saved secret fields, decrypted; null when they were saved under another SECRET_KEY. */
export function secretsOf(key: Buffer, row: Pick<ConnectionRow, "secrets_enc" | "widget_id" | "tenant_id">, log?: Logger): Record<string, string> | null {
  if (!row.secrets_enc) return {};
  const text = readSecret(key, row.secrets_enc, { kind: "channel_connection", id: row.widget_id, tenantId: row.tenant_id }, log);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  } catch {
    return null;
  }
}

/** The settings with the adapter's defaults for fields not saved. */
export function settingsOf(adapter: ChannelAdapter, saved: ConnectionRow["settings"]): Connection["settings"] {
  const out: Connection["settings"] = {};
  for (const f of adapter.fields) {
    if (isSecretField(f)) continue;
    const v = saved[f.name];
    out[f.name] = v === undefined ? f.default : v;
  }
  return out;
}

/** The connection as an adapter uses it; null when its secrets cannot be read. */
export function resolveConnection(
  adapter: ChannelAdapter,
  row: ConnectionRow,
  deps: { key: Buffer; publicBaseUrl: string; allowPrivate: boolean; log?: Logger },
): Connection | null {
  const secrets = secretsOf(deps.key, row, deps.log);
  if (secrets === null) return null;
  return {
    widgetId: row.widget_id,
    tenantId: row.tenant_id,
    settings: settingsOf(adapter, row.settings ?? {}),
    secrets,
    webhookUrl: webhookUrlOf(deps.publicBaseUrl, row.widget_id),
    allowPrivate: deps.allowPrivate,
  };
}

/** Required fields without a value. */
export function missingFields(adapter: ChannelAdapter, settings: Connection["settings"], secrets: Record<string, string> | null): string[] {
  const also = new Set(adapter.requiredFor?.(settings) ?? []);
  return adapter.fields
    .filter((f) => f.required || also.has(f.name))
    .filter((f) => {
      if (isSecretField(f)) return !secrets?.[f.name];
      const v = settings[f.name];
      return v === null || v === undefined || v === "";
    })
    .map((f) => f.name);
}

function checkValue(f: ChannelField, v: string | number | boolean | null): string | number | boolean | null {
  if (v === null) return null;
  const bad = (why: string) => badRequest(`invalid settings`, [{ path: `settings.${f.name}`, message: why, code: "custom", reason: "channel_setting" }]);
  switch (f.kind) {
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw bad("a number of 0 or more");
      return v;
    case "boolean":
      if (typeof v !== "boolean") throw bad("true or false");
      return v;
    case "choice":
      if (typeof v !== "string" || !f.options?.includes(v)) throw bad(`one of ${f.options?.join(", ")}`);
      return v;
    case "url":
      if (typeof v !== "string" || !/^https?:\/\/[^\s/]+\S*$/.test(v)) throw bad("an http:// or https:// address");
      return v.replace(/\/+$/, "");
    default:
      if (typeof v !== "string") throw bad("text");
      return v.trim();
  }
}

/** Create or change a widget's connection; generated fields are made when missing (or when the provider changes). */
export async function saveConnection(
  sql: Tx,
  key: Buffer,
  widget: Pick<WidgetRow, "id" | "tenant_id">,
  adapter: ChannelAdapter,
  input: ChannelConnectionInput,
  log?: Logger,
): Promise<ConnectionRow> {
  const before = await getConnection(sql, widget.tenant_id, widget.id);
  const sameProvider = before?.provider === input.provider;
  const savedSettings = sameProvider ? (before?.settings ?? {}) : {};
  let secrets = sameProvider && before ? secretsOf(key, before, log) : {};
  // Secrets saved under another key: those sent now replace them; the rest must be entered again.
  secrets ??= {};
  const settings: ConnectionRow["settings"] = {};
  for (const f of adapter.fields) {
    if (isSecretField(f) || f.kind === "readonly") {
      if (f.kind === "readonly" && savedSettings[f.name] !== undefined) settings[f.name] = savedSettings[f.name]!;
      continue;
    }
    const sent = input.settings[f.name];
    if (sent !== undefined) settings[f.name] = checkValue(f, sent);
    else if (savedSettings[f.name] !== undefined) settings[f.name] = savedSettings[f.name]!;
  }
  for (const name of Object.keys(input.settings)) {
    const f = adapter.fields.find((x) => x.name === name);
    if (!f || isSecretField(f) || f.kind === "readonly") throw badRequest("invalid settings", [{ path: `settings.${name}`, message: "not a setting of this channel", code: "custom", reason: "channel_setting" }]);
  }
  for (const [name, value] of Object.entries(input.secrets)) {
    const f = adapter.fields.find((x) => x.name === name);
    if (!f || f.kind !== "secret") throw badRequest("invalid secrets", [{ path: `secrets.${name}`, message: "not a secret of this channel", code: "custom", reason: "channel_secret" }]);
    if (value === null || value === "") delete secrets[name];
    else secrets[name] = value;
  }
  for (const f of adapter.fields) if (f.kind === "generated" && !secrets[f.name]) secrets[f.name] = randomBytes(24).toString("base64url");
  const sealed = Object.keys(secrets).length ? encrypt(key, JSON.stringify(secrets)) : null;
  const [row] = await sql<ConnectionRow[]>`
    INSERT INTO channel_connections (widget_id, tenant_id, provider, enabled, settings, secrets_enc)
    VALUES (${widget.id}, ${widget.tenant_id}, ${input.provider}, ${input.enabled}, ${sql.json(settings as never)}, ${sealed})
    ON CONFLICT (widget_id) DO UPDATE SET provider = EXCLUDED.provider, enabled = EXCLUDED.enabled, settings = EXCLUDED.settings,
      secrets_enc = EXCLUDED.secrets_enc, updated_at = now(),
      last_error = CASE WHEN channel_connections.provider = EXCLUDED.provider THEN channel_connections.last_error END,
      last_error_at = CASE WHEN channel_connections.provider = EXCLUDED.provider THEN channel_connections.last_error_at END
    RETURNING *`;
  return row!;
}

/** Read-only settings an adapter learned at the provider (a bot's user name), saved with the connection. */
export async function saveLearned(sql: Tx, widgetId: string, learned: Record<string, string | number | boolean | null>): Promise<void> {
  await sql`UPDATE channel_connections SET settings = settings || ${sql.json(learned as never)}, updated_at = now() WHERE widget_id = ${widgetId}`;
}

export async function noteConnection(sql: Tx, widgetId: string, what: { in?: true; out?: true; error?: string | null }): Promise<void> {
  await sql`
    UPDATE channel_connections SET
      last_in_at = ${what.in ? sql`now()` : sql`last_in_at`},
      last_out_at = ${what.out ? sql`now()` : sql`last_out_at`},
      last_error = ${what.error !== undefined ? what.error : sql`last_error`},
      last_error_at = ${what.error ? sql`now()` : sql`last_error_at`}
    WHERE widget_id = ${widgetId}`;
}

/** The connection for the admin API: secrets as set or not, generated values shown only where the provider needs them. */
export async function toChannelConnection(
  sql: Tx,
  row: ConnectionRow,
  adapter: ChannelAdapter,
  deps: { key: Buffer; publicBaseUrl: string },
): Promise<ChannelConnection> {
  const secrets = secretsOf(deps.key, row);
  const settings = settingsOf(adapter, row.settings ?? {});
  for (const f of adapter.fields) if (f.kind === "readonly") settings[f.name] = row.settings?.[f.name] ?? null;
  const [counts] = await sql<{ sent: string; kept: string; failed: string }[]>`
    SELECT count(*) FILTER (WHERE state = 'sent' AND sent_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS sent,
      count(*) FILTER (WHERE state = 'kept') AS kept, count(*) FILTER (WHERE state = 'failed') AS failed
    FROM channel_outbound WHERE widget_id = ${row.widget_id} AND tenant_id = ${row.tenant_id}`;
  return {
    widgetId: row.widget_id,
    provider: row.provider,
    enabled: row.enabled,
    settings,
    secrets: Object.fromEntries(adapter.fields.filter((f) => f.kind === "secret").map((f) => [f.name, Boolean(secrets?.[f.name])])),
    secretsUnreadable: isUnreadable(deps.key, row.secrets_enc),
    generated: Object.fromEntries(adapter.fields.filter((f) => f.kind === "generated" && f.shown && secrets?.[f.name]).map((f) => [f.name, secrets![f.name]!])),
    webhookUrl: webhookUrlOf(deps.publicBaseUrl, row.widget_id),
    missing: missingFields(adapter, settings, secrets),
    status: {
      lastInAt: isoOrNull(row.last_in_at),
      lastOutAt: isoOrNull(row.last_out_at),
      lastError: row.last_error,
      lastErrorAt: isoOrNull(row.last_error_at),
      sentThisMonth: Number(counts?.sent ?? 0),
      kept: Number(counts?.kept ?? 0),
      failed: Number(counts?.failed ?? 0),
    },
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}
