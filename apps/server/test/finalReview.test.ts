/**
 * Fixes of the 1.0.42 final review against Postgres (TEST_DATABASE_URL; the schema is dropped and
 * recreated): the waiting queue when a visitor asks again, old versions with a UTC offset as time
 * zone, and replies on take-overs stored by 1.0.41.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey, insertMessage } from "../src/db/store.js";
import { runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { JobWorker } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://shop.example";
const OFFSET_STYLE = { tone: "formal", length: "short", timeZone: "+02:00" };

class EchoModel implements ChatModel {
  readonly id = "echo";
  readonly provider = "test";
  readonly model = "echo";
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    yield { type: "text", text: `Answer: ${req.question.slice(0, 60)}` };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("final review fixes (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let tenantId: string;
  let adminKey: string;
  let secondKey: string;
  const sites: Record<string, string> = {};

  const req = (method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status?: number, token = adminKey) => json(req(method, `/v1/admin${path}`, { token, body }), status);
  const visitor = async (site = "main") => {
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId: sites[site], anonymousId: `visitor-${Math.random().toString(36).slice(2)}-abcdefghijkl` } }), 201)).token as string;
    const id = (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
    await insertMessage(sql, { tenantId, conversationId: id, role: "user", content: "Where is my parcel?", status: "complete" });
    return { token, id };
  };
  const askPerson = (v: { token: string; id: string }, reason?: string) => json(req("POST", `/v1/conversations/${v.id}/handoff`, { token: v.token, body: reason ? { reason } : {} }), 200);
  /** The team's notifications (webhook deliveries queued) about this conversation. */
  const notified = async (conv: string) => {
    const jobs = await sql<{ payload: { body: string } }[]>`SELECT payload FROM jobs WHERE type = 'deliver_webhook' AND payload->>'event' = 'handoff.requested' ORDER BY created_at`;
    return jobs.map((j) => JSON.parse(j.payload.body).data).filter((d: { conversation: { id: string } }) => d.conversation.id === conv);
  };
  const stored = async (conv: string) =>
    (await sql<{ handoff_at: Date; handoff_reason: string | null; mode: string }[]>`SELECT handoff_at, handoff_reason, mode FROM conversations WHERE id = ${conv}`)[0]!;
  /** Pretend the request was made, and the team last notified, `minutes` ago. */
  const askedAgo = (conv: string, minutes: number, notifiedMinutes = minutes) =>
    sql`UPDATE conversations SET handoff_at = now() - ${`${minutes} minutes`}::interval, handoff_notified_at = now() - ${`${notifiedMinutes} minutes`}::interval WHERE id = ${conv}`;
  const waitingOldest = async (ids: string[]) =>
    ((await admin("GET", "/conversations?handoff=waiting&sort=waiting_oldest&limit=200", undefined, 200)).items as { id: string; waitingSince: string; handoffReason: string | null }[]).filter((x) => ids.includes(x.id));

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: [], quotes: ["extractive"] } });
    models.register(new EchoModel(), ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    tenantId = await createTenant(sql, "Shop");
    for (const [label, set] of [["desk-one", (k: string) => (adminKey = k)], ["desk-two", (k: string) => (secondKey = k)]] as const) {
      const k = generateAdminKey();
      await insertAdminKey(sql, tenantId, label, k.hash, k.prefix);
      set(k.key);
    }
    const handoff = { enabled: true, message: "A person will join.", url: null, label: null };
    for (const [site, alias] of [["main", "standard"], ["quotes", "quotes"]] as const) {
      // The typed request on "quotes" is handed over at once (1.0.47 `confirm: false`); asking first: handoffConfirm.test.ts.
      const a = await admin("POST", "/assistants", { name: `Help ${site}`, modelAlias: alias, handoff: { ...handoff, confirm: site === "main" }, followUps: false, queryRewrite: false }, 201);
      sites[site] = (await admin("POST", "/widgets", { assistantId: a.id, name: site, allowedOrigins: [ORIGIN] }, 201)).widget.id;
    }
    await admin("POST", "/webhooks", { url: "https://helpdesk.example/hook", events: ["handoff.requested"] }, 201);
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  describe("asking again for a person", () => {
    it("keeps a waiting visitor's place and first reason, and only reminds the team, at most every 10 minutes", async () => {
      const a = await visitor();
      const b = await visitor();
      await askPerson(a, "first");
      await askPerson(b, "second");
      await askedAgo(a.id, 30);
      await askedAgo(b.id, 15);
      const before = await waitingOldest([a.id, b.id]);
      expect(before.map((x) => [x.id, x.handoffReason])).toEqual([[a.id, "first"], [b.id, "second"]]);
      const since = before[0]!.waitingSince;

      // Still waiting after 30 minutes, A asks again: same place, same reason, the team is reminded once.
      const again = await askPerson(a, "still waiting");
      expect(again.requestedAt).toBe(since);
      const after = await waitingOldest([a.id, b.id]);
      expect(after.map((x) => [x.id, x.handoffReason, x.waitingSince])).toEqual([[a.id, "first", since], [b.id, "second", before[1]!.waitingSince]]);
      const reminders = await notified(a.id);
      expect(reminders).toHaveLength(2);
      expect(reminders[1]).toMatchObject({ reason: "first", requestedAt: since, trigger: "visitor" });

      // Again right away, twice at once: no further notification.
      await Promise.all([askPerson(a, "hello?"), askPerson(a, "hello?")]);
      expect(await notified(a.id)).toHaveLength(2);
      expect((await stored(a.id)).handoff_reason).toBe("first");

      // 11 minutes after the last reminder (not after the request): reminded again, still in place.
      await sql`UPDATE conversations SET handoff_notified_at = now() - interval '11 minutes' WHERE id = ${a.id}`;
      await askPerson(a, "anyone?");
      expect(await notified(a.id)).toHaveLength(3);
      expect((await waitingOldest([a.id, b.id])).map((x) => [x.id, x.waitingSince])).toEqual([[a.id, since], [b.id, before[1]!.waitingSince]]);
    });

    it("keeps the place when the visitor types a request for a person without a language model", async () => {
      const v = await visitor("quotes");
      const ask = async (content: string) => {
        const run = (await json(req("POST", `/v1/conversations/${v.id}/runs`, { token: v.token, body: { content } }), 202)).run.id as string;
        const events = await (await req("GET", `/v1/runs/${run}/events`, { token: v.token })).text();
        expect(events).toContain("handoff.requested");
      };
      await ask("I want to talk to a person");
      await askedAgo(v.id, 30);
      const first = await stored(v.id);
      await ask("operatore");
      expect(await stored(v.id)).toEqual(first);
      expect(first.handoff_reason).toBe("I want to talk to a person");
      expect(await notified(v.id)).toHaveLength(2);
    });

    it("starts a new wait after the request was resolved, and always tells the team", async () => {
      const v = await visitor();
      await askPerson(v, "first");
      expect(await notified(v.id)).toHaveLength(1);
      await askedAgo(v.id, 30, 2);
      const old = (await stored(v.id)).handoff_at;
      await admin("POST", `/conversations/${v.id}/release`, { resolve: true }, 200);
      await askPerson(v, "new question");
      const fresh = await stored(v.id);
      expect(fresh.handoff_at.getTime()).toBeGreaterThan(old.getTime() + 25 * 60_000);
      expect(fresh.handoff_reason).toBe("new question");
      expect(await admin("GET", `/conversations/${v.id}`, undefined, 200)).toMatchObject({ handoffResolvedAt: null, handoffReleasedAt: null, waitingSince: fresh.handoff_at.toISOString() });
      // A new request, even 2 minutes after the last notification: the team is told once.
      const sent = await notified(v.id);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ reason: "new question", requestedAt: fresh.handoff_at.toISOString() });
      // Asking again while it is open: within 10 minutes, no reminder.
      await askPerson(v, "hello?");
      expect(await notified(v.id)).toHaveLength(2);
    });

    it("keeps a handed-back visitor's place and first reason when they ask again, and always tells the team", async () => {
      const a = await visitor();
      const b = await visitor();
      await askPerson(a, "first");
      await admin("POST", `/conversations/${a.id}/assign`, { displayName: "Maria" }, 200);
      await admin("POST", `/conversations/${a.id}/release`, { resolve: false }, 200);
      // A asked an hour ago and was handed back 20 minutes ago (the team last notified a minute ago); B asked 10 minutes ago.
      await sql`UPDATE conversations SET handoff_at = now() - interval '60 minutes', handoff_released_at = now() - interval '20 minutes', handoff_notified_at = now() - interval '1 minute' WHERE id = ${a.id}`;
      await askPerson(b, "second");
      await askedAgo(b.id, 10);
      const before = await waitingOldest([a.id, b.id]);
      expect(before.map((x) => [x.id, x.handoffReason])).toEqual([[a.id, "first"], [b.id, "second"]]);
      const since = before[0]!.waitingSince;
      const sent = (await notified(a.id)).length;

      const again = await askPerson(a, "still there?");
      expect(again.requestedAt).toBe(since);
      expect((await waitingOldest([a.id, b.id])).map((x) => [x.id, x.handoffReason, x.waitingSince])).toEqual([[a.id, "first", since], [b.id, "second", before[1]!.waitingSince]]);
      const told = await notified(a.id);
      expect(told).toHaveLength(sent + 1);
      expect(told[sent]).toMatchObject({ reason: "first", requestedAt: since });
      // The widget waits again.
      expect(await json(req("GET", `/v1/conversations/${a.id}`, { token: a.token }), 200)).toMatchObject({ mode: "assistant", handoffEnded: null });
      // Asking once more right away: no further notification.
      await askPerson(a, "hello?");
      expect(await notified(a.id)).toHaveLength(sent + 1);
    });

    it("reminds the team from the latest of the request and the last notification", async () => {
      // A request made 2 minutes ago (e.g. under an older release) with a notification from an older one.
      const v = await visitor();
      await askPerson(v, "first");
      await askedAgo(v.id, 2, 180);
      const sent = (await notified(v.id)).length;
      await askPerson(v, "again");
      expect(await notified(v.id)).toHaveLength(sent);
    });

    it("changes nothing while a person handles the conversation", async () => {
      const v = await visitor();
      await askPerson(v, "first");
      await admin("POST", `/conversations/${v.id}/assign`, { displayName: "Maria" }, 200);
      await askedAgo(v.id, 30);
      const before = await stored(v.id);
      const again = await askPerson(v, "again");
      expect(again.requestedAt).toBe(before.handoff_at.toISOString());
      expect(await stored(v.id)).toEqual(before);
      expect(before.mode).toBe("human");
      expect(await notified(v.id)).toHaveLength(1);
    });
  });

  describe("versions saved with a UTC offset as time zone (1.0.41)", () => {
    it("reads, restores and evaluates them, without the time zone", async () => {
      const a = await admin("POST", "/assistants", { name: "Comune", followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } }, 201);
      await admin("PATCH", `/assistants/${a.id}`, { greeting: "Buongiorno" }, 200);
      await sql`UPDATE assistant_versions SET config = jsonb_set(config, '{style}', ${sql.json(OFFSET_STYLE)}) WHERE assistant_id = ${a.id} AND version = 1`;

      const v1 = await admin("GET", `/assistants/${a.id}/versions/1`, undefined, 200);
      expect(v1.config.style).toEqual({ tone: "formal", length: "short", timeZone: null, quotesMinRelevance: null });
      expect((await admin("GET", `/assistants/${a.id}/versions`, undefined, 200)).items.map((x: { changes: string[] }) => x.changes)).toEqual([["greeting", "style"], []]);

      const restored = await admin("POST", `/assistants/${a.id}/versions/1/restore`, {}, 200);
      expect(restored.style).toEqual({ tone: "formal", length: "short", timeZone: null, quotesMinRelevance: null });

      const suite = await admin("POST", "/evals", { name: "Orari", assistantId: a.id }, 201);
      await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Orari del Comune?" }] }, 201);
      const run = await admin("POST", `/evals/${suite.id}/runs`, { version: 1 }, 202);
      const worker = new JobWorker(sql, s.log, {
        ingest_source: async () => {},
        deliver_webhook: async () => {},
        run_eval: (job) => runEvalJob({ sql, models: s.models, log: s.log }, job),
      });
      while (await worker.tick(["run_eval"])) {
        /* drain */
      }
      expect(await admin("GET", `/eval-runs/${run.id}`, undefined, 200)).toMatchObject({ status: "completed", completed: 1, assistantVersion: 1 });
    });
  });

  describe("replies on a take-over stored by 1.0.41 (no key id)", () => {
    it("needs the same display name from another key", async () => {
      const v = await visitor();
      await askPerson(v);
      await sql`UPDATE conversations SET mode = 'human', assignee_name = 'Maria', assigned_at = now(), assignee_key_id = NULL, assignee_key_at = NULL WHERE id = ${v.id}`;
      const busy = await json(req("POST", `/v1/admin/conversations/${v.id}/reply`, { token: secondKey, body: { content: "Hello" } }), 409);
      expect(busy.error.details).toMatchObject({ reason: "already_handled", assignee: "Maria" });
      expect((await admin("GET", `/conversations/${v.id}/messages`, undefined, 200)).items.map((m: { content: string }) => m.content)).toEqual(["Where is my parcel?"]);
      // With the name it took over with: accepted.
      const sent = await json(req("POST", `/v1/admin/conversations/${v.id}/reply`, { token: secondKey, body: { content: "Hello", displayName: "Maria" } }), 201);
      expect(sent.author).toEqual({ type: "human", name: "Maria" });
    });
  });
});
