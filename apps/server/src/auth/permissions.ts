/**
 * Role-based access control for the admin API.
 *
 * Every admin route maps to one permission, derived centrally from its method
 * and path so that new routes are covered without per-route code. Anything
 * not listed explicitly needs `config:write` (or `security:manage` for the
 * security area), so a new endpoint is closed to read-only roles by default.
 */
import { ROLE_PERMISSIONS, type OwnerAction, type Permission, type Role } from "@m-ai-a/protocol";
import { forbidden } from "../lib/errors.js";

/** Who is calling the admin API: an API key (full access) or a signed-in console user. */
export interface Actor {
  type: "api_key" | "user";
  id: string;
  name: string | null;
  email: string | null;
  role: Role;
  tenantId: string;
}

const SECURITY = new Set(["keys", "settings", "users", "sso", "audit-log"]);
const ANALYTICS = new Set(["insights", "usage", "overview", "capacity"]);
const ANY = new Set(["me", "logout"]);

/**
 * Permission needed for `method path` (OpenAPI `{id}` or Hono `:id` style, with
 * or without the /v1/admin prefix). null = any signed-in actor.
 */
export function routePermission(method: string, path: string): Permission | null {
  const rel = path.replace(/^\/v1\/admin/, "");
  const segs = rel.split("/").filter(Boolean);
  const first = segs[0] ?? "";
  const read = method.toUpperCase() === "GET";
  if (ANY.has(first)) return null;
  if (SECURITY.has(first)) return "security:manage";
  // Starting a topic analysis spends model tokens; it finds articles to write, like knowledge work.
  if (first === "insights" && segs[1] === "topics" && !read) return "knowledge:write";
  if (ANALYTICS.has(first)) return "analytics:read";
  if (first === "conversations") {
    if (segs[1] === "export") return "conversations:export";
    if (read) return "conversations:read";
    if (segs[2] === "reply" || segs[2] === "draft" || segs[2] === "assign" || segs[2] === "release" || segs[2] === "resolve") return "conversations:reply";
    return "conversations:delete";
  }
  if (first === "subjects") return read ? "conversations:read" : "conversations:delete";
  if (read) return "config:read";
  // Testing api or feed settings sends request headers (credentials) to an API: like actions, config:write.
  if (first === "sources" && (segs[1] === "test-api" || segs[1] === "test-feed")) return "config:write";
  if (first === "sources") return "knowledge:write";
  return "config:write";
}

export const can = (role: Role, p: Permission | null): boolean => p === null || ROLE_PERMISSIONS[role].includes(p);

/**
 * Whether a role sees the whole address of a webhook, action, MCP server, AI model connection, or `api` or suggestions
 * source, which may carry a credential (a Slack or Teams webhook URL is one): those who may change it (config:write).
 * Others see only where it points (its origin). Crawled sources (websites, pages, sitemaps, llms.txt) show their whole
 * address to every role: the pages they lead to are shown to visitors as citations, so hiding it would protect nothing.
 */
export const seesWholeAddress = (role: Role): boolean => can(role, "config:write");

/** The rule above, for the API reference of the routes it applies to. */
export const WHOLE_ADDRESS_NOTE =
  "The address (`url`, `baseUrl`) is whole only for roles with `config:write`; the others get its origin, as it may hold a credential (1.0.45). Crawled sources (websites, pages, sitemaps, llms.txt) are whole for every role: their pages are cited to visitors.";

export const permissionsOf = (role: Role): Permission[] => [...ROLE_PERMISSIONS[role]];

/** Roles a given role may assign or manage. Only owners manage owners. */
export const canManageRole = (actor: Role, target: Role): boolean => actor === "owner" || (actor === "admin" && target !== "owner");

const OWNER_ONLY_TEXT: Record<OwnerAction, string> = {
  "settings.retention": "only owners can change the retention period",
  "assistants.delete": "only owners can delete an assistant (it deletes its widgets and their conversations)",
  "widgets.delete": "only owners can delete a widget (it deletes its conversations)",
  "keys.admin": "only owners can manage API keys with the admin scope (they hold every permission)",
  "sso.issuer": "only owners can change or remove the single sign-on provider (it decides who signs in as whom)",
  "sso.disable": "only owners can switch single sign-on off (people who sign in only through it would be locked out)",
  "sso.settings": "only owners can change single sign-on (a wrong client, secret or e-mail domain locks everyone out of signing in with it)",
  "settings.local-passwords": "only owners can turn passwords on or off for the organization",
  "users.sign-in-reset": "only owners can send a set-password link to an owner or admin, or reset their second factor (it would let the sender take over that account)",
};

/** Refuses an owner-only action to any other role: 403 with `reason: "owner_only"` and the action. */
export function requireOwner(role: Role, action: OwnerAction): void {
  if (role !== "owner") throw forbidden(OWNER_ONLY_TEXT[action], { role, reason: "owner_only", action });
}

/** The lists that quote visitors (questions, comments) need conversations:read; figures do not. */
export const canReadQuotes = (role: Role): boolean => can(role, "conversations:read");
