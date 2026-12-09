/**
 * A failed webhook delivery stores and shows the status and its standard reason phrase only: the receiver's answer
 * may hold anything (a token, personal data), and roles that only read configuration see deliveries. Needs TEST_DATABASE_URL.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { JobWorker } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";
import { deliverWebhook, deliveryError, emitWebhook, shownDeliveryError } from "../src/webhooks/webhooks.js";

const DB = process.env.TEST_DATABASE_URL;
/** What the receiver answers with its error: never stored or shown. */
const ANSWER = "receiver-says: token=test-receiver-token-123 and visitor@example.com";

describe("delivery errors", () => {
  it("are the status and its standard phrase", () => {
    expect(deliveryError(500)).toBe("HTTP 500 Internal Server Error");
    expect(deliveryError(404)).toBe("HTTP 404 Not Found");
    expect(deliveryError(599)).toBe("HTTP 599");
    // As stored before 1.0.45, shown without the receiver's answer; other errors as they are.
    expect(shownDeliveryError(`HTTP 502: ${ANSWER}`)).toBe("HTTP 502 Bad Gateway");
    expect(shownDeliveryError("fetch failed")).toBe("fetch failed");
    expect(shownDeliveryError(null)).toBeNull();
  });
});

describe.skipIf(!DB)("webhook deliveries that fail (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let receiver: Server;
  let url: string;
  let adminKey: string;
  let viewer: string;
  let tenantId: string;
  let worker: JobWorker;
  /** What the server logged (the receiver's answer goes there only). */
  const logged: string[] = [];

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, text, body: text ? JSON.parse(text) : null };
  };

  beforeAll(async () => {
    receiver = createServer((rq, rs) => {
      rq.resume();
      rq.on("end", () => rs.writeHead(500, { "content-type": "text/plain" }).end(ANSWER));
    });
    await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const user = await call(adminKey, "POST", "/users", { email: "viewer@example.com", name: "Viewer", role: "viewer" });
    viewer = (await redeemLoginCode(sql, await createLoginCode(sql, user.body.id), 1, { ip: null, userAgent: null }))!.token;
    const log = createLogger("silent");
    const capture = { ...log, warn: (o: object, m?: string) => void logged.push(`${m ?? ""} ${JSON.stringify(o)}`) } as unknown as typeof log;
    worker = new JobWorker(sql, capture, {
      ingest_source: async () => {},
      run_eval: async () => {},
      deliver_webhook: (job) => deliverWebhook({ sql, key: s.secretsKey, log: capture, allowPrivate: true }, job),
    });
  });

  afterAll(async () => {
    receiver?.close();
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("stores and shows only the status, and logs the receiver's answer for the operator", async () => {
    const hook = (await call(adminKey, "POST", "/webhooks", { url, events: ["handoff.requested"] })).body.webhook;
    expect(await emitWebhook(sql, tenantId, "handoff.requested", { conversationId: "conv_1" })).toBe(1);
    expect(await worker.tick(["deliver_webhook"])).toBe(true);

    const [job] = await sql<{ last_error: string | null }[]>`SELECT last_error FROM jobs WHERE type = 'deliver_webhook'`;
    expect(job!.last_error).toBe("HTTP 500 Internal Server Error");
    for (const token of [adminKey, viewer]) {
      const shown = await call(token, "GET", `/webhooks/${hook.id}/deliveries`);
      expect(shown.status).toBe(200);
      expect(shown.body[0]).toMatchObject({ attempts: 1, lastError: "HTTP 500 Internal Server Error" });
      expect(shown.text).not.toContain("receiver-says");
    }
    // The operator's log keeps the start of the answer, key-like strings hidden.
    expect(logged.some((l) => l.includes("webhook delivery failed") && l.includes("receiver-says"))).toBe(true);

    // A delivery that failed before 1.0.45 is shown without the answer stored with it.
    await sql`UPDATE jobs SET last_error = ${`HTTP 500: ${ANSWER}`} WHERE type = 'deliver_webhook'`;
    const old = await call(viewer, "GET", `/webhooks/${hook.id}/deliveries`);
    expect(old.body[0].lastError).toBe("HTTP 500 Internal Server Error");
    expect(old.text).not.toContain("receiver-says");
  });
});
