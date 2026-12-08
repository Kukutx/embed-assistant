/**
 * Stored secrets that no configured key can read: saved under another SECRET_KEY, for example in a
 * backup restored on a server with a key of its own. Where one is needed it counts as missing: the
 * log says so once per stored value, the admin API marks it, and the console asks for it again.
 */
import { decrypt } from "./crypto.js";
import { badRequest, type ApiError } from "./errors.js";

/** Stable `code` / `details.reason` of a stored secret that cannot be read. */
export const SECRET_UNREADABLE = "secret_unreadable";

/** Stable `details[].reason` of a change that would send a saved secret to another origin (or another kind of model server). */
export const SECRET_ORIGIN_CHANGED = "secret_origin_changed";

/** scheme://host:port of an address, or null when it is not one. */
const originOf = (url: string | null): string | null => {
  if (!url) return null;
  try {
    const o = new URL(url).origin;
    return o === "null" ? null : o;
  } catch {
    return null;
  }
};

/**
 * Whether a saved secret would go somewhere else at `next` than at `saved`, the address it was saved for: another
 * origin (scheme, host, port), or an address whose origin cannot be told. A new path on the same origin is not.
 */
export function secretMoves(saved: string | null, next: string | null): boolean {
  if (saved === next) return false;
  const from = originOf(saved);
  return from === null || from !== originOf(next);
}

/**
 * The refusal of a change that would use a saved secret at another address (models: or with another provider)
 * without the secret being sent again: 400 with `details[].reason` SECRET_ORIGIN_CHANGED at `path`.
 * `what` names the secret ("API key", "headers"), `saved` the address it stays with, `provider` the model server's kind.
 */
export function secretOriginChanged(path: string, what: string, saved: string | null, provider?: string): ApiError {
  const many = what.endsWith("s");
  const where = `${originOf(saved) ?? "the address it was saved for"}${provider ? ` (${provider})` : ""}`;
  const message = `the saved ${what} ${many ? "are" : "is"} only sent to ${where}; send ${many ? "them" : "it"} again to use another address${provider ? " or kind of server" : ""}`;
  return badRequest(message, [{ path, message, code: "custom", reason: SECRET_ORIGIN_CHANGED }]);
}

/** What holds the secret, for the log line: its kind (`model_connection`, `widget`…), id and, when known, name. */
export interface SecretOwner {
  kind: string;
  id: string;
  tenantId?: string;
  name?: string;
}

type WarnLog = { warn: (obj: object, msg: string) => void };

/** A stored secret was needed and cannot be read; `message` says which one and what to do. */
export class UnreadableSecretError extends Error {
  readonly code = SECRET_UNREADABLE;
  constructor(message: string) {
    super(message);
  }
}

/** Stored values already logged (each stored value is one secret: a new one gets a new value). */
const warned = new Set<string>();
const MAX_WARNED = 5000;

/** Logs once per stored value that it cannot be read (again only when a new value is saved), without a stack trace. */
export function warnUnreadable(payload: string, owner: SecretOwner, log: WarnLog | undefined): void {
  if (!log || warned.has(payload)) return;
  // The oldest first (a Set keeps insertion order).
  if (warned.size >= MAX_WARNED) warned.delete(warned.values().next().value!);
  warned.add(payload);
  log.warn(
    { secret: owner.kind, id: owner.id, ...(owner.name ? { name: owner.name } : {}), ...(owner.tenantId ? { tenantId: owner.tenantId } : {}) },
    "a saved secret cannot be read: it was saved under another SECRET_KEY; enter it again in the console (or add the old key to SECRET_KEY_PREVIOUS)",
  );
}

/** The stored secret's text; null when no configured key reads it (then logged once). */
export function readSecret(key: Buffer, payload: string, owner: SecretOwner, log: WarnLog | undefined): string | null {
  try {
    return decrypt(key, payload);
  } catch {
    warnUnreadable(payload, owner, log);
    return null;
  }
}

/** Like readSecret, but a secret that cannot be read throws UnreadableSecretError with `message`. */
export function openSecret(key: Buffer, payload: string, owner: SecretOwner, log: WarnLog | undefined, message: string): string {
  const value = readSecret(key, payload, owner, log);
  if (value === null) throw new UnreadableSecretError(message);
  return value;
}

/** True when a value is stored and no configured key reads it (for the admin API; nothing is logged). */
export function isUnreadable(key: Buffer, payload: string | null | undefined): boolean {
  if (!payload) return false;
  try {
    decrypt(key, payload);
    return false;
  } catch {
    return true;
  }
}
