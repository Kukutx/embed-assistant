/**
 * A server with a fresh schema for the console account tests (TEST_DATABASE_URL; the schema is dropped and
 * recreated), an organization with an admin key, and helpers to call it as the console does.
 */
import { generateAdminKey } from "../../src/auth/adminKey.js";
import { createLoginCode, createUser, redeemLoginCode } from "../../src/auth/console.js";
import { loadConfig } from "../../src/config.js";
import { createSql, type Sql } from "../../src/db/pool.js";
import { migrate } from "../../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../../src/db/store.js";
import { createApp } from "../../src/http/app.js";
import type { Services } from "../../src/http/env.js";
import { createLogger } from "../../src/lib/log.js";
import type { MailMessage, Mailer } from "../../src/lib/mail.js";
import { PasswordHasher } from "../../src/auth/password.js";
import { ModelRegistry } from "../../src/models/registry.js";
import { createServices } from "../../src/services.js";
import type { Role } from "@embed-assistant/protocol";

export const PUBLIC_BASE_URL = "https://console.example.com";
export const ORIGIN = "https://console.example.com";

/** A mailer that keeps what it sends; with `holding`, each send waits until `release()`. */
export class TestMailer implements Mailer {
  sent: MailMessage[] = [];
  fail = false;
  holding = false;
  private waiting: (() => void)[] = [];
  constructor(readonly configured = true) {}
  async send(m: MailMessage): Promise<void> {
    if (this.holding) await new Promise<void>((r) => this.waiting.push(r));
    if (this.fail) throw new Error("mail server refused the message");
    this.sent.push(m);
  }
  release(): void {
    this.holding = false;
    for (const r of this.waiting.splice(0)) r();
  }
  to(address: string): MailMessage[] {
    return this.sent.filter((m) => m.to === address);
  }
}

/** argon2id with small parameters: the tests sign in hundreds of times (the real ones are tested in password.test.ts). */
export const FAST_ARGON2 = { memory: 64, passes: 1, parallelism: 1 };

export interface ConsoleApp {
  sql: Sql;
  s: Services;
  app: ReturnType<typeof createApp>;
  tenantId: string;
  adminKey: string;
  mail: TestMailer;
  passwords: PasswordHasher;
  /** Calls the admin API with a bearer token (an admin key or a console session). */
  call: (token: string, method: string, path: string, body?: unknown) => Promise<{ status: number; body: any; headers: Headers }>;
  admin: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any; headers: Headers }>;
  /** Calls a public /auth route as the console on PUBLIC_BASE_URL does, from `ip`. */
  auth: (path: string, body?: unknown, opts?: { ip?: string; origin?: string | null; contentType?: string; raw?: string; userAgent?: string }) => Promise<{ status: number; body: any; headers: Headers }>;
  /** A console user with this role and a session for them (as single sign-on would open one). */
  user: (role: Role, email?: string, tenantId?: string) => Promise<{ id: string; email: string; token: string }>;
  close: () => Promise<void>;
}

export async function consoleApp(db: string, env: Record<string, string> = {}, opts: { mail?: TestMailer; passwords?: PasswordHasher; keepSchema?: boolean } = {}): Promise<ConsoleApp> {
  const sql = createSql(db, 8);
  if (!opts.keepSchema) {
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
  }
  const cfg = loadConfig({
    SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
    DATABASE_URL: db,
    LOG_LEVEL: "silent",
    SERVE_WIDGET: "false",
    SERVE_CONSOLE: "false",
    PUBLIC_BASE_URL,
    TRUST_PROXY: "true",
    ...env,
  });
  const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
  const mail = opts.mail ?? new TestMailer();
  const passwords = opts.passwords ?? new PasswordHasher({ params: FAST_ARGON2 });
  const s = createServices(cfg, { sql, log: createLogger("silent"), models, mailer: mail, passwords });
  const app = createApp(s);
  const tenantId = await createTenant(sql, "Acme");
  const k = generateAdminKey();
  await insertAdminKey(sql, tenantId, "bootstrap", k.hash, k.prefix);
  const parse = async (r: Response) => {
    const text = await r.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: r.status, body: body as any, headers: r.headers };
  };
  const call = async (token: string, method: string, path: string, body?: unknown) =>
    parse(
      await app.request(`/v1/admin${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "198.51.100.1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const auth: ConsoleApp["auth"] = async (path, body, o = {}) => {
    const headers: Record<string, string> = { "x-forwarded-for": o.ip ?? "203.0.113.10", "content-type": o.contentType ?? "application/json", "user-agent": o.userAgent ?? "vitest" };
    if (o.origin !== null) headers.origin = o.origin ?? ORIGIN;
    return parse(await app.request(path, { method: body === undefined && o.raw === undefined ? "GET" : "POST", headers, body: o.raw ?? (body === undefined ? undefined : JSON.stringify(body)) }));
  };
  let n = 0;
  const user: ConsoleApp["user"] = async (role, email, tenant = tenantId) => {
    const address = email ?? `${role}-${++n}@acme.example`;
    const u = await createUser(sql, tenant, { email: address, name: null, role });
    const token = (await redeemLoginCode(sql, await createLoginCode(sql, u!.id), 1, { ip: null, userAgent: null }))!.token;
    return { id: u!.id, email: address, token };
  };
  return {
    sql,
    s,
    app,
    tenantId,
    adminKey: k.key,
    mail,
    passwords,
    call,
    admin: (method, path, body) => call(k.key, method, path, body),
    auth,
    user,
    close: async () => {
      await passwords.close();
      await s.executor.shutdown(1000);
      await sql.end({ timeout: 5 });
    },
  };
}

/** Waits until `n` statements of this database wait for a lock. */
export async function lockWaiters(sql: Sql, n: number, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (r!.n >= n) return;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error(`fewer than ${n} statements waited for a lock`);
}
