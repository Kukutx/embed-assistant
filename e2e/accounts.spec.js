// Console accounts in a real browser: an invitation by e-mail to a password, an authenticator app and recovery codes;
// signing in with a code, a recovery code and a passkey (a virtual authenticator); forgot password; held attempts and
// Unlock; a promoted admin's setup; two tabs after a password change; passwords off once single sign-on took over.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { allowConsoleError, clearSignInLimits, expect, expectAccessible, openPage, seed, signIn, test, title, withTestDatabase } from "./helpers.js";

const PW = "a quiet bookshelf in the corner";
const NEW_PW = "seven green bottles on the wall";
const server = join(import.meta.dirname, "..", "apps", "server");
const otp = await import(pathToFileURL(createRequire(join(server, "package.json")).resolve("otpauth")).href);
const { Secret, TOTP } = otp.TOTP ? otp : otp.default;

// All sign-ins come from one address: each test starts with its per-address limits unused (helpers.js).
test.beforeEach(() => clearSignInLimits());
/** The code an authenticator app shows for this key now (or `steps` periods later). */
const codeOf = (key, steps = 0) => new TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(key.replace(/\s/g, "")) }).generate({ timestamp: Date.now() + steps * 30_000 });
const unique = (who) => `${who}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;

/** The e-mails the server sent to this address so far (e2e/start-server.mjs runs a mail sink). */
const mailsTo = (address) =>
  readFileSync(join(import.meta.dirname, ".mail.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((m) => m.to.includes(address.toLowerCase()));
const linkIn = async (address, count = 1) => {
  await expect.poll(() => mailsTo(address).length).toBeGreaterThanOrEqual(count);
  const text = mailsTo(address).at(-1).text;
  return /https?:\/\/\S+#\/set-password\?token=\S+/.exec(text)[0];
};

const admin = (request, method, path, data) => request.fetch(`/v1/admin${path}`, { method, headers: { authorization: `Bearer ${seed().adminKey}` }, data });
/** A console user, invited with the admin key. */
const invite = async (request, role, name = "Ada Example") => {
  const email = unique(role);
  const res = await admin(request, "POST", "/users", { email, name, role });
  expect(res.status(), await res.text()).toBe(201);
  return { ...(await res.json()), email };
};
/** Sets a person's password through a link, as they would from the e-mail (no second factor here). */
const withPassword = async (request, baseURL, user, password = PW) => {
  const link = await (await admin(request, "POST", `/users/${user.id}/password-link`, { purpose: "invite", send: false })).json();
  const token = new URL(link.url.replace("#/set-password", "set-password")).searchParams.get("token");
  const res = await request.post("/auth/password-link", { headers: { origin: baseURL }, data: { token, password } });
  expect(res.status(), await res.text()).toBe(200);
};
/** The sign-in page in English, with the e-mail and password typed. */
const passwordSignIn = async (page, email, password = PW) => {
  await page.addInitScript(() => localStorage.getItem("m-ai-a-admin-lang") || localStorage.setItem("m-ai-a-admin-lang", "en"));
  await page.goto("/admin/");
  await page.locator(".login input[type=email]").first().fill(email);
  await page.locator('.login input[autocomplete="current-password"]').fill(password);
  await page.locator(".login form").first().locator('button[type="submit"]').click();
};

test.describe.serial("an invited admin", () => {
  const person = { email: "", id: "", key: "", codes: [] };

  test("gets a link by e-mail, sets a password, an authenticator app and recovery codes", async ({ page, request }) => {
    const u = await invite(request, "admin");
    Object.assign(person, { email: u.email, id: u.id });
    const sent = await admin(request, "POST", `/users/${u.id}/password-link`, { purpose: "invite" });
    expect(await sent.json()).toMatchObject({ sent: true });
    const link = await linkIn(u.email);
    expect(mailsTo(u.email)[0].subject).toMatch(/invit/i);

    // Refusals provoked below show up in the console as failed requests.
    allowConsoleError(page, /status of 400 .*\/auth\/password-link/);
    await page.goto(link);
    await expect(page.locator('input[name="password"]')).toBeVisible();
    await expectAccessible(page);
    // A short password is refused, with the rule it breaks.
    await page.locator('input[name="password"]').fill("too short");
    await page.locator('input[name="again"]').fill("too short");
    await page.getByRole("button", { name: "Save password" }).click();
    await expect(page.locator(".notice.error, [aria-invalid=true]").first()).toBeVisible();
    await page.locator('input[name="password"]').fill(PW);
    await page.locator('input[name="again"]').fill(PW);
    await page.getByRole("button", { name: "Save password" }).click();

    // Owners and admins set up a second factor at once.
    await expect(page.getByRole("button", { name: "Authenticator app" })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Later/ })).toHaveCount(0);
    await expectAccessible(page);
    await page.getByRole("button", { name: "Authenticator app" }).click();
    await expect(page.locator("img.qr")).toBeVisible();
    person.key = (await page.locator("code.key").textContent()).trim();
    await page.locator('input[name="code"]').fill(codeOf(person.key));
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.locator(".recovery-codes ol.codes li")).toHaveCount(10);
    await expectAccessible(page);
    person.codes = (await page.locator(".recovery-codes ol.codes li").allTextContents()).map((c) => c.trim());
    await page.locator(".recovery-codes input[type=checkbox]").check();
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(title(page)).toBeVisible();
    // The person is told a factor was added.
    await expect.poll(() => mailsTo(u.email).length).toBeGreaterThanOrEqual(2);
  });

  test("signs in with a code, and with a recovery code that then works no more", async ({ page }) => {
    allowConsoleError(page, /status of 401 .*\/auth\/second-factor/);
    await passwordSignIn(page, person.email);
    const code = page.locator('input[autocomplete="one-time-code"]');
    await expect(code).toBeVisible();
    await expectAccessible(page);
    // The code of the step after the one used at setup (each works once).
    await code.fill(codeOf(person.key, 1));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(title(page)).toBeVisible();

    await page.evaluate(() => sessionStorage.clear());
    await passwordSignIn(page, person.email);
    await page.getByRole("button", { name: "Use a recovery code" }).click();
    await page.locator('input[name="recovery"]').fill(person.codes[0]);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(title(page)).toBeVisible();

    await page.evaluate(() => sessionStorage.clear());
    await passwordSignIn(page, person.email);
    await page.getByRole("button", { name: "Use a recovery code" }).click();
    await page.locator('input[name="recovery"]').fill(person.codes[0]);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator(".notice.error")).toBeVisible();
  });

  test("adds a passkey in My account and signs in with it", async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
    });
    // Signed in with another recovery code (the authenticator's next code is only valid in the next period).
    await passwordSignIn(page, person.email);
    await page.getByRole("button", { name: "Use a recovery code" }).click();
    await page.locator('input[name="recovery"]').fill(person.codes[1]);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(title(page)).toBeVisible();
    await page.goto("/admin/#/account");
    await page.getByRole("button", { name: "Add a passkey" }).click();
    const dialog = page.locator("dialog[open]");
    await dialog.locator('input[name="current"]').fill(PW);
    await dialog.getByRole("button", { name: "Continue" }).click();
    await dialog.locator('input[name="name"]').fill("Test key");
    await dialog.getByRole("button", { name: "Create passkey" }).click();
    await expect(page.getByText("Test key")).toBeVisible();
    await expectAccessible(page);

    await page.evaluate(() => sessionStorage.clear());
    await passwordSignIn(page, person.email);
    await page.getByRole("button", { name: "Use a passkey" }).click();
    await expect(title(page)).toBeVisible();
  });
});

test("forgot password: the link in the e-mail sets a new one", async ({ page, request, baseURL }) => {
  allowConsoleError(page, /status of 401 .*\/auth\/password/);
  const u = await invite(request, "editor");
  await withPassword(request, baseURL, u);
  await page.addInitScript(() => localStorage.setItem("m-ai-a-admin-lang", "en"));
  await page.goto("/admin/");
  await page.getByRole("button", { name: "Forgot password?" }).or(page.getByRole("link", { name: "Forgot password?" })).click();
  await page.locator('.login input[type="email"]').last().fill(u.email);
  await page.getByRole("button", { name: "Send link" }).click();
  await expect(page.locator(".login .notice")).toBeVisible();
  await page.goto(await linkIn(u.email));
  await page.locator('input[name="password"]').fill(NEW_PW);
  await page.locator('input[name="again"]').fill(NEW_PW);
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(title(page)).toBeVisible();
  await page.evaluate(() => sessionStorage.clear());
  await passwordSignIn(page, u.email, PW);
  await expect(page.locator(".login .notice.error")).toBeVisible();
});

test("holds attempts after wrong passwords until an owner unlocks them", async ({ page, browser, request, baseURL }) => {
  allowConsoleError(page, /status of (401|429) .*\/auth\/password/);
  const u = await invite(request, "editor", "Held Example");
  await withPassword(request, baseURL, u);
  // Wrong passwords from this browser (attempts count per e-mail and address).
  await page.goto("/admin/");
  const statuses = await page.evaluate(async (email) => {
    const out = [];
    for (let i = 0; i < 11; i++) {
      const r = await fetch("/auth/password", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "not the password at all" }) });
      out.push(r.status);
    }
    return out;
  }, u.email);
  expect(new Set(statuses)).toEqual(new Set([401]));
  // The right password waits too, with the same answer.
  await passwordSignIn(page, u.email);
  await expect(page.locator(".login .notice.error")).toBeVisible();

  const owner = await browser.newPage();
  await signIn(owner);
  await openPage(owner, "team");
  const row = owner.locator("tr", { hasText: u.email });
  await expect(row.getByText("sign-in held")).toBeVisible();
  await row.getByRole("button", { name: "Unlock" }).click();
  await expect(row.getByText("sign-in held")).toHaveCount(0);
  await owner.close();

  await passwordSignIn(page, u.email);
  await expect(title(page)).toBeVisible();
});

test("a promoted admin may postpone the second factor for 7 days, then must set it up", async ({ page, request, baseURL }) => {
  const u = await invite(request, "editor");
  await withPassword(request, baseURL, u);
  expect((await admin(request, "PATCH", `/users/${u.id}`, { role: "admin" })).status()).toBe(200);
  await passwordSignIn(page, u.email);
  const later = page.getByRole("button", { name: /^Later/ });
  await expect(later).toBeVisible();
  await later.click();
  await expect(title(page)).toBeVisible();

  // Seven days later (the due date moved into the past).
  await withTestDatabase((sql) => sql`UPDATE console_users SET second_factor_due_at = now() - interval '1 minute' WHERE id = ${u.id}`);
  await page.evaluate(() => sessionStorage.clear());
  await passwordSignIn(page, u.email);
  await expect(page.getByRole("button", { name: "Authenticator app" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Later/ })).toHaveCount(0);
});

test("a password change in one tab signs the other tab out at its next request", async ({ browser, request, baseURL }) => {
  const u = await invite(request, "editor");
  await withPassword(request, baseURL, u);
  const context = await browser.newContext();
  const [one, two] = [await context.newPage(), await context.newPage()];
  for (const p of [one, two]) {
    await passwordSignIn(p, u.email);
    await expect(title(p)).toBeVisible();
  }
  await one.goto("/admin/#/account");
  await one.locator('input[name="current"]').first().fill(PW);
  await one.locator('input[name="password"]').fill(NEW_PW);
  await one.locator('input[name="again"]').fill(NEW_PW);
  await one.getByRole("button", { name: "Change password" }).click();
  await expect(one.locator(".notice", { hasText: "Password changed" })).toBeVisible();
  // The other tab: back to the sign-in page at its next request.
  await two.reload();
  await expect(two.locator(".login")).toBeVisible();
  // The tab that changed it stays signed in.
  await one.reload();
  await expect(title(one)).toBeVisible();
  await context.close();
});

test("with single sign-on set up and an owner signed in with it, passwords are off", async ({ page, request, baseURL }) => {
  const u = await invite(request, "editor");
  await withPassword(request, baseURL, u);
  const owner = await invite(request, "owner", "Olivia Owner");
  await withTestDatabase(async (sql) => {
    await sql`INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id, allowed_domains, owner_signed_in_at)
              SELECT id, true, 'https://login.example.com', 'console', '{}', now() FROM tenants`;
    await sql`UPDATE console_users SET oidc_issuer = 'https://login.example.com', oidc_subject = 'olivia' WHERE id = ${owner.id}`;
  });
  try {
    expect((await admin(request, "PATCH", "/settings", { localPasswords: false })).status()).toBe(200);
    // The sign-in page offers single sign-on; a password does not sign in.
    const r = await request.post("/auth/password", { headers: { origin: baseURL }, data: { email: u.email, password: PW } });
    expect(r.status()).toBe(401);
    await page.addInitScript(() => localStorage.setItem("m-ai-a-admin-lang", "en"));
    await page.goto("/admin/");
    await expect(page.locator(".login .loading")).toHaveCount(0);
    await expect(page.locator('.login input[autocomplete="current-password"]')).toHaveCount(0);
    // An owner sees why, and the single sign-on settings keep their provider.
    await signIn(page);
    await openPage(page, "team");
    const card = page.locator(".card", { has: page.getByRole("heading", { name: "Passwords" }) });
    await expect(card.getByRole("checkbox", { name: "Allow passwords in this organization" })).not.toBeChecked();
    await expect(card.getByText(/Passwords are off because this organization uses single sign-on/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove single sign-on" })).toHaveCount(0);
    await expectAccessible(page);
  } finally {
    expect((await admin(request, "PATCH", "/settings", { localPasswords: true, keepPasswords: true })).status()).toBe(200);
    await withTestDatabase((sql) => sql`DELETE FROM sso_configs`);
  }
});
