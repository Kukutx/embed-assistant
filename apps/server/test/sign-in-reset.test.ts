/**
 * Who may send a set-password link or reset a second factor, against Postgres (TEST_DATABASE_URL; the schema is
 * dropped and recreated): for an owner or admin only an owner (or an admin key), so that an admin cannot take
 * over another admin's account; the person is told and the action is audited.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { backgroundIdle } from "../src/lib/background.js";
import { consoleApp, lockWaiters, type ConsoleApp } from "./fixtures/consoleApp.js";

const DB = process.env.TEST_DATABASE_URL;
const PW = "a quiet bookshelf in the corner";

describe.skipIf(!DB)("sign-in resets of owners and admins (postgres)", () => {
  let t: ConsoleApp;

  beforeAll(async () => {
    t = await consoleApp(DB!);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await backgroundIdle();
    await t.sql`DELETE FROM console_users`;
    t.mail.sent = [];
  });

  /** A person with a password and an authenticator app. */
  const secured = async (role: Parameters<ConsoleApp["user"]>[0]) => {
    const u = await t.user(role);
    await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(PW)}, totp_secret_enc = 'x' WHERE id = ${u.id}`;
    return u;
  };
  const link = (token: string, id: string, send = false) => t.call(token, "POST", `/users/${id}/password-link`, { purpose: "reset", send });
  const reset = (token: string, id: string) => t.call(token, "DELETE", `/users/${id}/second-factors`);
  const factor = async (id: string) => (await t.sql<{ totp: string | null }[]>`SELECT totp_secret_enc AS totp FROM console_users WHERE id = ${id}`)[0]!.totp;
  const links = async (id: string) => (await t.sql`SELECT 1 FROM console_password_links WHERE user_id = ${id}`).length;
  const audited = async (id: string, action: string) => (await t.sql`SELECT 1 FROM audit_log WHERE target_id = ${id} AND action = ${action}`).length;

  it("lets an admin send links and reset factors for lower roles only", async () => {
    const admin = await t.user("admin");
    const other = await secured("admin");
    const owner = await secured("owner");
    const editor = await secured("editor");

    for (const [what, r] of [
      ["link", await link(admin.token, other.id)],
      ["reset", await reset(admin.token, other.id)],
    ] as const) {
      expect(r.status, what).toBe(403);
      expect(r.body.error.details, what).toMatchObject({ reason: "owner_only", action: "users.sign-in-reset" });
    }
    expect(await factor(other.id)).toBe("x");
    expect(await links(other.id)).toBe(0);
    // Refused before anything else is looked at: the answer says nothing about the admin's account.
    await t.sql`UPDATE console_users SET disabled = true WHERE id = ${other.id}`;
    expect((await link(admin.token, other.id)).body.error.details).toMatchObject({ reason: "owner_only" });
    await t.sql`UPDATE console_users SET disabled = false WHERE id = ${other.id}`;
    // Owners: only owners manage them at all.
    expect((await link(admin.token, owner.id)).status).toBe(403);
    expect((await reset(admin.token, owner.id)).status).toBe(403);
    expect(await factor(owner.id)).toBe("x");

    expect((await link(admin.token, editor.id)).status).toBe(200);
    expect((await reset(admin.token, editor.id)).status).toBe(204);
    expect(await factor(editor.id)).toBeNull();
  });

  it("lets an owner or an admin key do them for admins; the person is told and it is audited", async () => {
    const owner = await t.user("owner");
    for (const by of ["owner", "admin key"] as const) {
      const target = await secured("admin");
      const token = by === "owner" ? owner.token : t.adminKey;
      const sent = await link(token, target.id, true);
      expect(sent.status, by).toBe(200);
      expect(sent.body.sent, by).toBe(true);
      expect((await reset(token, target.id)).status, by).toBe(204);
      expect(await factor(target.id), by).toBeNull();
      await backgroundIdle();
      expect(t.mail.to(target.email).length, by).toBe(2);
      expect(await audited(target.id, "users.password-link"), by).toBe(1);
      expect(await audited(target.id, "users.second-factor-reset"), by).toBe(1);
    }
  });

  it("ends a person's set-password links when they become an owner or admin", async () => {
    const admin = await t.user("admin");
    const owner = await t.user("owner");
    const viewer = await t.user("viewer");
    const r = await t.call(admin.token, "POST", `/users/${viewer.id}/password-link`, { purpose: "invite", send: false });
    expect(r.status).toBe(200);
    const token = new URL(r.body.url.replace("#/set-password", "set-password")).searchParams.get("token")!;
    expect((await t.auth("/auth/password-link/check", { token })).status).toBe(200);
    expect((await t.call(owner.token, "PATCH", `/users/${viewer.id}`, { role: "admin" })).status).toBe(200);
    expect((await t.auth("/auth/password-link/check", { token })).status).toBe(410);
  });

  it("does not carry a password set through an admin's link, nor its factors, into an owner or admin role", async () => {
    const admin = await t.user("admin");
    const owner = await t.user("owner");
    for (const by of ["admin", "owner"] as const) {
      const viewer = await t.user("viewer");
      const r = await t.call(by === "admin" ? admin.token : owner.token, "POST", `/users/${viewer.id}/password-link`, { purpose: "invite", send: false });
      const token = new URL(r.body.url.replace("#/set-password", "set-password")).searchParams.get("token")!;
      // Whoever holds the link sets the password (here: perhaps the admin who issued it), and adds a factor.
      expect((await t.auth("/auth/password-link", { token, password: PW })).status).toBe(200);
      await t.sql`UPDATE console_users SET totp_secret_enc = 'x' WHERE id = ${viewer.id}`;
      const promoted = await t.call(owner.token, "PATCH", `/users/${viewer.id}`, { role: "owner" });
      expect(promoted.status, by).toBe(200);
      const signIn = await t.auth("/auth/password", { email: viewer.email, password: PW }, { ip: by === "admin" ? "10.50.0.1" : "10.50.0.2" });
      if (by === "admin") {
        expect(promoted.body.password, by).toBe(false);
        expect(await factor(viewer.id), by).toBeNull();
        expect(signIn.status, by).toBe(401);
      } else {
        // A link from an owner: the password stays (and its second factor is asked for).
        expect(promoted.body.password, by).toBe(true);
        expect(await factor(viewer.id), by).toBe("x");
        expect(signIn.body.next, by).toBe("second-factor");
      }
    }
  });

  for (const action of ["link", "reset"] as const) {
    it(`checks the role again under the person's lock (${action} during a promotion)`, async () => {
      const admin = await t.user("admin");
      const viewer = await secured("viewer");
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      // A promotion holding the person's row, as PATCH /users does.
      const promotion = t.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM console_users WHERE id = ${viewer.id} FOR UPDATE`;
        await released;
        await tx`UPDATE console_users SET role = 'admin' WHERE id = ${viewer.id}`;
        await tx`DELETE FROM console_password_links WHERE user_id = ${viewer.id}`;
      });
      const r = action === "link" ? link(admin.token, viewer.id) : reset(admin.token, viewer.id);
      try {
        await lockWaiters(t.sql, 1);
      } finally {
        release();
      }
      await promotion;
      const done = await r;
      expect(done.status).toBe(403);
      expect(done.body.error.details).toMatchObject({ reason: "owner_only", action: "users.sign-in-reset" });
      expect(await links(viewer.id)).toBe(0);
      expect(await factor(viewer.id)).toBe("x");
    });
  }
});
