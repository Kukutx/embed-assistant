/**
 * The HKDF salt of 1.0.45 ("m-ai-a"; before: "embed-assistant"). What servers before 1.0.45 stored
 * and signed is still read; stored secrets move to the new salt once no older server can read the
 * database, in one transaction, and a run again changes nothing; they move back for a rollback.
 */
import { hkdfSync } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { SessionSigner } from "../src/auth/session.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import { decrypt, deriveKey, encrypt, isCurrent, isOldSalt, keyring, oldSaltKey } from "../src/lib/crypto.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { ENCRYPTED_COLUMNS, moveSecretsSalt, olderServers, secretSaltMover, unreadableSecrets } from "../src/ops/rotateSecrets.js";
import { createServices } from "../src/services.js";

const KEY = "salt-secret-key-0123456789abcdefghijklmnop";
const PREVIOUS = "prev-secret-key-0123456789abcdefghijklmnop";
const OTHER = "other-secret-key-0123456789abcdefghijklmnop";
/** A key of a server before 1.0.45, derived as it derived it. */
const before = (secret: string, purpose: string) => Buffer.from(hkdfSync("sha256", secret, "embed-assistant", purpose, 32)); // the salt before 1.0.45
const PURPOSE = "widget-secret-encryption";

describe("the salt of 1.0.45", () => {
  it("derives every key with the salt m-ai-a and keeps the old salt's key for reading", () => {
    const key = deriveKey(KEY, PURPOSE);
    expect(key.equals(Buffer.from(hkdfSync("sha256", KEY, "m-ai-a", PURPOSE, 32)))).toBe(true);
    expect(oldSaltKey(key)!.equals(before(KEY, PURPOSE))).toBe(true);
    expect(key.equals(before(KEY, PURPOSE))).toBe(false);
  });

  it("reads a value stored before 1.0.45, and tells it from current values and from values it cannot read", () => {
    const key = deriveKey(KEY, PURPOSE);
    const stored = encrypt(before(KEY, PURPOSE), "sk-before-0123");
    expect(decrypt(key, stored)).toBe("sk-before-0123");
    expect([isCurrent(key, stored), isOldSalt(key, stored)]).toEqual([false, true]);
    const fresh = encrypt(key, "sk-now-0123");
    expect([isCurrent(key, fresh), isOldSalt(key, fresh)]).toEqual([true, false]);
    // A server before 1.0.45 cannot read what 1.0.45 writes.
    expect(() => decrypt(before(KEY, PURPOSE), fresh)).toThrow();
    const foreign = encrypt(before(OTHER, PURPOSE), "x");
    expect(() => decrypt(key, foreign)).toThrow();
    expect(isOldSalt(key, foreign)).toBe(false);
  });

  it("keeps both salts of every SECRET_KEY in a key ring; only the current key's old salt counts as to move", () => {
    const ring = keyring(deriveKey(KEY, PURPOSE), [deriveKey(PREVIOUS, PURPOSE)]);
    const own = encrypt(before(KEY, PURPOSE), "a");
    const previousOld = encrypt(before(PREVIOUS, PURPOSE), "b");
    const previousNew = encrypt(deriveKey(PREVIOUS, PURPOSE), "c");
    expect([decrypt(ring, own), decrypt(ring, previousOld), decrypt(ring, previousNew)]).toEqual(["a", "b", "c"]);
    expect([isOldSalt(ring, own), isOldSalt(ring, previousOld), isOldSalt(ring, previousNew)]).toEqual([true, false, false]);
    expect(oldSaltKey(ring)!.equals(before(KEY, PURPOSE))).toBe(true);
  });

  it("accepts a chat session token signed before 1.0.45, and only with the server's own SECRET_KEY", async () => {
    const services = (env: Record<string, string>) =>
      createServices(loadConfig({ SECRET_KEY: KEY, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", LOG_LEVEL: "silent", ...env }), {
        sql: createSql("postgres://nobody@127.0.0.1:1/none", 1),
        log: createLogger("silent"),
        models: new ModelRegistry({ deployments: [], aliases: { standard: [] } }),
      });
    const claims = { tenantId: "ten_1", widgetId: "wid_1", assistantId: "ast_1", subjectId: "sub_1", subjectKind: "anonymous" as const, subjectName: null, access: [] };
    const signed = (secret: string) => new SessionSigner(before(secret, "session-token"), 600).sign(claims);
    const s = services({});
    expect((await s.sessions.verify((await signed(KEY)).token)).subjectId).toBe("sub_1");
    await expect(s.sessions.verify((await signed(OTHER)).token)).rejects.toThrow();
    // A former SECRET_KEY's token of before 1.0.45 too, while it is listed.
    const rotating = services({ SECRET_KEY: OTHER, SECRET_KEY_PREVIOUS: KEY });
    expect((await rotating.sessions.verify((await signed(KEY)).token)).subjectId).toBe("sub_1");
    await Promise.all([s.sql.end(), rotating.sql.end()]);
  });
});

const DB = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB)("stored secrets move to the salt of 1.0.45 (postgres)", () => {
  let sql: Sql;
  let tenantId: string;
  const key = keyring(deriveKey(KEY, PURPOSE), []);
  const old = before(KEY, PURPOSE);
  /** Every stored secret of the tenant: table and id → stored value. */
  const stored = async () => {
    const out: Record<string, string> = {};
    for (const c of ENCRYPTED_COLUMNS) {
      const rows = await sql<{ id: string; value: string }[]>`SELECT ${sql(c.id)} AS id, ${sql(c.column)} AS value FROM ${sql(c.table)} WHERE ${sql(c.column)} IS NOT NULL`;
      for (const r of rows) out[`${c.table}:${r.id}`] = r.value;
    }
    return out;
  };
  /** Writes every stored secret again as a server before 1.0.45 did (the old salt); `except` stays as it is. */
  const asBefore = async (except: string) => {
    for (const c of ENCRYPTED_COLUMNS) {
      const rows = await sql<{ id: string; value: string }[]>`SELECT ${sql(c.id)} AS id, ${sql(c.column)} AS value FROM ${sql(c.table)} WHERE ${sql(c.column)} IS NOT NULL`;
      for (const r of rows) {
        if (`${c.table}:${r.id}` === except) continue;
        await sql`UPDATE ${sql(c.table)} SET ${sql(c.column)} = ${encrypt(old, decrypt(key, r.value))} WHERE ${sql(c.id)} = ${r.id}`;
      }
    }
  };
  let plain: Record<string, string>;
  let foreign: string;

  beforeAll(async () => {
    sql = createSql(DB!, 3);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Salt");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    const s = createServices(loadConfig({ SECRET_KEY: KEY, DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" }), {
      sql,
      log: createLogger("silent"),
      models: new ModelRegistry({ deployments: [], aliases: { standard: [] } }),
    });
    const app = createApp(s);
    const admin = async (path: string, body: unknown) => {
      const res = await app.request(`/v1/admin${path}`, { method: "POST", headers: { authorization: `Bearer ${k.key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(res.status, await res.clone().text()).toBe(201);
      return res.json();
    };
    const a = await admin("/assistants", { name: "Help" });
    await admin("/widgets", { assistantId: a.id, name: "Site", allowedOrigins: ["https://shop.example"] });
    await admin("/webhooks", { url: "https://hooks.example/a", events: ["message.completed"] });
    await admin("/webhooks", { url: "https://hooks.example/b", events: ["message.completed"] });
    await admin("/actions", {
      name: "lookup", title: "Lookup", description: "Look something up", method: "GET", url: "https://api.example/x",
      headers: { authorization: "Bearer upstream-secret" }, parameters: { type: "object", properties: {} },
    });
    await admin("/model-connections", { name: "Cloud", provider: "anthropic", model: "claude-haiku-5-5", apiKey: "sk-ant-salt-0123456789" });
    const now = await stored();
    plain = Object.fromEntries(Object.entries(now).map(([id, v]) => [id, decrypt(key, v)]));
    expect(Object.keys(plain).length).toBeGreaterThanOrEqual(5);
    // One webhook secret was saved under another SECRET_KEY (a backup restored here): no key reads it.
    const [hook] = await sql<{ id: string }[]>`SELECT id FROM webhooks WHERE url = 'https://hooks.example/b'`;
    foreign = `webhooks:${hook!.id}`;
    await sql`UPDATE webhooks SET secret = ${encrypt(before(OTHER, PURPOSE), "whsec_foreign")} WHERE id = ${hook!.id}`;
    await asBefore(foreign);
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("moves every value of the old salt, in one run, and a run again changes nothing", async () => {
    const start = await stored();
    for (const [id, v] of Object.entries(start)) if (id !== foreign) expect(isOldSalt(key, v), id).toBe(true);

    const moved = await moveSecretsSalt(sql, key, "new");
    expect(moved.reduce((n, m) => n + m.moved, 0)).toBe(Object.keys(start).length - 1);
    const after = await stored();
    for (const [id, v] of Object.entries(after)) {
      if (id === foreign) continue;
      expect(isCurrent(key, v), id).toBe(true);
      expect(decrypt(key, v), id).toBe(plain[id]);
      // A server before 1.0.45 cannot read it any more.
      expect(() => decrypt(old, v), id).toThrow();
    }
    // The value under neither salt is left exactly as it was, and still reported as unreadable.
    expect(after[foreign]).toBe(start[foreign]);
    expect((await unreadableSecrets(sql, key, tenantId)).map((u) => `${u.kind}s:${u.id}`)).toEqual([foreign]);

    expect((await moveSecretsSalt(sql, key, "new")).every((m) => m.moved === 0)).toBe(true);
    expect(await stored()).toEqual(after);
  });

  it("moves them back for a version before 1.0.45 (rotateSecrets --before-1.0.45), then forward again", async () => {
    const now = await stored();
    await moveSecretsSalt(sql, key, "old");
    const back = await stored();
    for (const [id, v] of Object.entries(back)) {
      if (id === foreign) continue;
      expect(decrypt(old, v), id).toBe(plain[id]);
    }
    expect(back[foreign]).toBe(now[foreign]);
    expect((await moveSecretsSalt(sql, key, "old")).every((m) => m.moved === 0)).toBe(true);
    await moveSecretsSalt(sql, key, "new");
    for (const [id, v] of Object.entries(await stored())) if (id !== foreign) expect(isCurrent(key, v), id).toBe(true);
  });

  it("the server's step waits while a server before 1.0.45 is connected, says so once, then moves", async () => {
    await asBefore(foreign);
    const lines: string[] = [];
    const log = { info: (_: object, msg: string) => void lines.push(msg), warn: (_: object, msg: string) => void lines.push(msg) };
    const step = secretSaltMover(sql, key, log as never);

    // This server's connections carry its name; a server before 1.0.45 kept the driver's default.
    expect((await sql<{ n: string }[]>`SELECT current_setting('application_name') AS n`)[0]!.n).toBe("m-ai-a");
    const older = postgres(DB!, { max: 1, onnotice: () => {} });
    await older`SELECT 1`;
    expect(await olderServers(sql)).toBe(1);
    await step();
    await step();
    expect(lines).toEqual(["stored secrets keep the old key while a server before 1.0.45 uses the database"]);
    for (const [id, v] of Object.entries(await stored())) if (id !== foreign) expect(isOldSalt(key, v), id).toBe(true);
    await older.end();

    expect(await olderServers(sql)).toBe(0);
    await step();
    expect(lines.at(-1)).toBe("stored secrets moved to the new key, which versions before 1.0.45 cannot read: to go back to one, stop this server, then run node dist/cli/rotateSecrets.js --before-1.0.45 with this version (upgrade.sh does both)");
    const after = await stored();
    for (const [id, v] of Object.entries(after)) if (id !== foreign) expect(isCurrent(key, v), id).toBe(true);
    // Done: it reads nothing more.
    await step();
    expect(lines).toHaveLength(2);
    expect(await stored()).toEqual(after);
  });
});
