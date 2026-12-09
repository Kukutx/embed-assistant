/**
 * An organization always keeps an enabled owner: demoting, disabling or removing the last one is refused,
 * also by an admin key (which acts as owner) and when two owners change each other at the same moment.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { consoleApp, lockWaiters, type ConsoleApp } from "./fixtures/consoleApp.js";

const DB = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB)("last owner (postgres)", () => {
  let t: ConsoleApp;

  beforeAll(async () => {
    t = await consoleApp(DB!);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await t.sql`DELETE FROM console_users`;
  });

  const enabledOwners = async () =>
    (await t.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM console_users WHERE tenant_id = ${t.tenantId} AND role = 'owner' AND NOT disabled`)[0]!.n;

  it("refuses to demote, disable or remove the only enabled owner, with an admin key too", async () => {
    const owner = await t.user("owner");
    for (const [method, body] of [["PATCH", { role: "admin" }], ["PATCH", { disabled: true }], ["DELETE", undefined]] as const) {
      const r = await t.admin(method, `/users/${owner.id}`, body);
      expect(r.status, `${method} ${JSON.stringify(body)}`).toBe(409);
      expect(r.body.error.details.reason).toBe("last_owner");
    }
    expect(await enabledOwners()).toBe(1);
    // Other changes to the owner still work.
    expect((await t.admin("PATCH", `/users/${owner.id}`, { name: "Olga" })).status).toBe(200);
    expect((await t.admin("PATCH", `/users/${owner.id}`, { role: "owner", disabled: false })).status).toBe(200);
  });

  it("does not count a disabled owner as one who remains", async () => {
    const owner = await t.user("owner");
    const off = await t.user("owner");
    expect((await t.admin("PATCH", `/users/${off.id}`, { disabled: true })).status).toBe(200);
    const r = await t.admin("PATCH", `/users/${owner.id}`, { role: "admin" });
    expect(r.status).toBe(409);
    expect(r.body.error.details.reason).toBe("last_owner");
  });

  it("lets an owner go while another enabled owner remains", async () => {
    const a = await t.user("owner");
    const b = await t.user("owner");
    expect((await t.call(a.token, "PATCH", `/users/${b.id}`, { role: "admin" })).status).toBe(200);
    expect(await enabledOwners()).toBe(1);
    // Removing someone who is not an owner is never refused.
    expect((await t.admin("DELETE", `/users/${b.id}`)).status).toBe(204);
  });

  it("never refuses a change to a disabled owner", async () => {
    // An organization whose only owner is disabled (as before this check existed): its owners can still be managed.
    const off = await t.user("owner");
    await t.sql`UPDATE console_users SET disabled = true WHERE id = ${off.id}`;
    expect((await t.admin("PATCH", `/users/${off.id}`, { name: "Former owner" })).status).toBe(200);
    expect((await t.admin("PATCH", `/users/${off.id}`, { role: "admin" })).status).toBe(200);
    expect((await t.admin("DELETE", `/users/${off.id}`)).status).toBe(204);
  });

  it("lets only owners grant the owner role", async () => {
    await t.user("owner");
    const adm = await t.user("admin");
    const editor = await t.user("editor");
    const r = await t.call(adm.token, "PATCH", `/users/${editor.id}`, { role: "owner" });
    expect(r.status).toBe(403);
    expect((await t.sql<{ role: string }[]>`SELECT role FROM console_users WHERE id = ${editor.id}`)[0]!.role).toBe("editor");
  });

  /** Holds the organization's lock while `meanwhile` runs, as an owner's change saved first would. */
  async function afterAnotherChange(meanwhile: (tx: any) => Promise<unknown>, request: () => Promise<{ status: number }>) {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const holder = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM tenants WHERE id = ${t.tenantId} FOR NO KEY UPDATE`;
      await released;
      await meanwhile(tx);
    });
    const r = request();
    try {
      await lockWaiters(t.sql, 1);
    } finally {
      release();
    }
    await holder;
    return r;
  }

  for (const [method, body] of [["PATCH", { disabled: true }], ["PATCH", { role: "viewer" }], ["DELETE", undefined]] as const) {
    it(`does not let an admin ${method === "DELETE" ? "remove" : `change (${Object.keys(body!)[0]})`} someone made an owner meanwhile`, async () => {
      await t.user("owner");
      const adm = await t.user("admin");
      const target = await t.user("editor");
      const r = await afterAnotherChange((tx) => tx`UPDATE console_users SET role = 'owner' WHERE id = ${target.id}`, () => t.call(adm.token, method, `/users/${target.id}`, body));
      expect(r.status).toBe(403);
      expect((await t.sql<{ role: string; disabled: boolean }[]>`SELECT role, disabled FROM console_users WHERE id = ${target.id}`)[0]).toEqual({ role: "owner", disabled: false });
    });
  }

  it("checks the user as it is when the change is saved, not as it was read before", async () => {
    const owner = await t.user("owner");
    const target = await t.user("editor");
    // Meanwhile the target became the only owner.
    const r = await afterAnotherChange(
      async (tx) => {
        await tx`UPDATE console_users SET role = 'owner' WHERE id = ${target.id}`;
        await tx`UPDATE console_users SET role = 'admin' WHERE id = ${owner.id}`;
      },
      () => t.admin("PATCH", `/users/${target.id}`, { disabled: true }),
    );
    expect(r.status).toBe(409);
    expect(await enabledOwners()).toBe(1);
  });

  it("keeps one owner when two owners demote each other at the same moment", async () => {
    const a = await t.user("owner");
    const b = await t.user("owner");
    // Hold both rows so each request gets past its check before either change is written.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const holder = t.sql.begin(async (tx) => {
      await tx`SELECT id FROM console_users WHERE id IN (${a.id}, ${b.id}) FOR UPDATE`;
      await released;
    });
    const first = t.call(a.token, "PATCH", `/users/${b.id}`, { role: "admin" });
    const second = t.call(b.token, "PATCH", `/users/${a.id}`, { role: "admin" });
    try {
      await lockWaiters(t.sql, 2);
    } finally {
      release();
    }
    await holder;
    const statuses = [(await first).status, (await second).status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(await enabledOwners()).toBe(1);
  });

  it("keeps one owner when two owners remove each other at the same moment", async () => {
    const a = await t.user("owner");
    const b = await t.user("owner");
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const holder = t.sql.begin(async (tx) => {
      await tx`SELECT id FROM console_users WHERE id IN (${a.id}, ${b.id}) FOR UPDATE`;
      await released;
    });
    const first = t.call(a.token, "DELETE", `/users/${b.id}`);
    const second = t.call(b.token, "DELETE", `/users/${a.id}`);
    try {
      await lockWaiters(t.sql, 2);
    } finally {
      release();
    }
    await holder;
    const statuses = [(await first).status, (await second).status].sort();
    expect(statuses).toEqual([204, 409]);
    expect(await enabledOwners()).toBe(1);
  });
});
