// The sign-in page and its steps in a real browser: a new installation (the admin key first), the ways to sign in
// failing to load, the code step (6 digits, a code used twice, the last try, too many codes, back with the e-mail),
// "Sign in again" with a password and a code in its dialog, and in Team the first owner, an Admin's invitation
// of an Admin, and the key's name in the account menu. Also: a browser without Element.checkVisibility, a refresh
// that comes after Sign out, and a late 401 for a request sent before "Sign in again".
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { allowConsoleError, expect, openPage, seed, signIn, signInAs, test, title, withTestDatabase } from "./helpers.js";

const PW = "a quiet bookshelf in the corner";
const server = join(import.meta.dirname, "..", "apps", "server");
const otp = await import(pathToFileURL(createRequire(join(server, "package.json")).resolve("otpauth")).href);
const { Secret, TOTP } = otp.TOTP ? otp : otp.default;
const STEP = 30_000;
const stepNow = () => Math.floor(Date.now() / STEP);
/** The code an authenticator app shows for this key in time step `step`. */
const codeAt = (key, step) => new TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(key.replace(/\s/g, "")) }).generate({ timestamp: step * STEP + 1000 });
const unique = (who) => `${who}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;

const admin = (request, method, path, data) => request.fetch(`/v1/admin${path}`, { method, headers: { authorization: `Bearer ${seed().adminKey}` }, data });
const invite = async (request, role) => {
  const email = unique(role);
  const res = await admin(request, "POST", "/users", { email, name: "Sam Example", role });
  expect(res.status(), await res.text()).toBe(201);
  return { ...(await res.json()), email };
};

/**
 * A person with a password, an authenticator app and recovery codes, set up through the API as the browser would.
 * A code works only for a time step after the last one used: `fresh()` gives the next one (within the window of
 * one step either side), `usedCode()` one that was used.
 */
async function withTotp(request, baseURL, role = "admin") {
  const u = await invite(request, role);
  const link = await (await admin(request, "POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false })).json();
  const token = new URL(link.url.replace("#/set-password", "set-password")).searchParams.get("token");
  const post = (path, data) => request.post(path, { headers: { origin: baseURL }, data });
  const step = await (await post("/auth/password-link", { token, password: PW })).json();
  const setup = await (await post("/auth/setup/totp", { pending: step.pending })).json();
  const s = stepNow();
  const done = await post("/auth/setup/totp/confirm", { pending: step.pending, code: codeAt(setup.secret, s) });
  expect(done.status()).toBe(200);
  let last = s;
  const fresh = () => {
    last = Math.max(last, stepNow() - 1) + 1;
    expect(last, "a code within the window").toBeLessThanOrEqual(stepNow() + 1);
    return codeAt(setup.secret, last);
  };
  const usedCode = () => codeAt(setup.secret, last);
  /** Waits until a fresh code is within the window (at most 30 s). */
  const ready = async () => {
    while (Math.max(last, stepNow() - 1) + 1 > stepNow() + 1) await new Promise((r) => setTimeout(r, 500));
  };
  return { ...u, fresh, usedCode, ready, codes: (await done.json()).recoveryCodes };
}

const english = (page) => page.addInitScript(() => localStorage.getItem("m-ai-a-admin-lang") || localStorage.setItem("m-ai-a-admin-lang", "en"));
const passwordSignIn = async (page, email) => {
  await english(page);
  await page.goto("/admin/");
  await page.locator(".login input[type=email]").first().fill(email);
  await page.locator('.login input[autocomplete="current-password"]').fill(PW);
  await page.locator(".login form.signin-form button[type=submit]").click();
};

test("a new installation offers the admin key first, with the password folded", async ({ page }) => {
  await english(page);
  // As /auth/methods answers before anyone has a password.
  await page.route("**/auth/methods", (route) =>
    route.fulfill({ json: { sso: { enabled: false, tenantRequired: false }, password: { enabled: true, forgotPassword: false }, keyFirst: true } }),
  );
  await page.goto("/admin/");
  const key = page.locator('.login input[name="adminKey"]');
  await expect(key).toBeVisible();
  await expect(key).toBeFocused();
  await expect(page.getByText("No account has a password yet: sign in with the admin key. The installation guide says where to find it.")).toBeVisible();
  await expect(page.locator('.login input[autocomplete="current-password"]')).toBeHidden();
  await page.locator(".login details.other-ways summary").click();
  await expect(page.locator('.login input[autocomplete="current-password"]')).toBeVisible();
  // The key signs in, found by its stable name.
  await key.fill(seed().adminKey);
  await page.getByRole("button", { name: "Sign in with key" }).click();
  await expect(title(page)).toBeVisible();
  // Signed in with a key: the menu names it as a key, not as a person.
  await expect(page.locator(".side .who .name")).toHaveText("seed");
  await expect(page.locator(".side .who .role")).toHaveText("Admin key · Owner");
  await expect(page.locator(".side .who .avatar svg.icon")).toHaveCount(1);
});

test("a disabled person who enters the right password reads why, in Italian and in English", async ({ page, request, baseURL }) => {
  allowConsoleError(page, /status of 403 .*\/auth\/password/);
  const u = await invite(request, "editor");
  const link = await (await admin(request, "POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false })).json();
  const token = new URL(link.url.replace("#/set-password", "set-password")).searchParams.get("token");
  expect((await request.post("/auth/password-link", { headers: { origin: baseURL }, data: { token, password: PW } })).status()).toBe(200);
  expect((await admin(request, "PATCH", `/users/${u.id}`, { disabled: true })).status()).toBe(200);
  try {
    await page.addInitScript(() => localStorage.getItem("m-ai-a-admin-lang") || localStorage.setItem("m-ai-a-admin-lang", "it"));
    await page.goto("/admin/");
    const message = page.locator(".login .notice.error");
    // Two attempts in all: the run's password sign-ins share one address's limit (auth/limits.ts).
    for (const [language, text] of [
      ["it", "Il tuo accesso è stato disattivato: chiedi a un proprietario o amministratore."],
      ["en", "Your access has been deactivated: ask an owner or administrator."],
    ]) {
      // The language picker under the card, as a person would use it.
      if (language !== "it") await page.locator(".login-lang select").selectOption(language);
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      await page.locator(".login input[type=email]").first().fill(u.email);
      await page.locator('.login input[autocomplete="current-password"]').fill(PW);
      await page.locator(".login form.signin-form button[type=submit]").click();
      await expect(message).toHaveText(text);
      await expect(message).toHaveAttribute("role", "alert");
      await expect(title(page)).toHaveCount(0);
    }
  } finally {
    await admin(request, "DELETE", `/users/${u.id}`);
  }
});

test("Team: the confirmation to disable someone says they get no notice, in Italian", async ({ page, request }) => {
  const u = await invite(request, "editor");
  try {
    await signIn(page, { lang: "it" });
    await openPage(page, "team");
    await page.locator("tr", { hasText: u.email }).getByRole("button", { name: "Disattiva", exact: true }).click();
    const dlg = page.getByRole("dialog", { name: "Conferma l'operazione" });
    await expect(dlg.locator(".confirm p")).toHaveText(
      "Disattivare Sam Example? La persona esce dalla console e non può accedere finché qualcuno non la riattiva. Non riceve alcun avviso: diglielo tu.",
    );
    // Cancel leaves the person as they were.
    await dlg.getByRole("button", { name: "Annulla" }).click();
    await expect(dlg).toHaveCount(0);
    expect((await (await admin(request, "GET", "/users")).json()).find((x) => x.id === u.id).disabled).toBe(false);
  } finally {
    await admin(request, "DELETE", `/users/${u.id}`);
  }
});

test("the password form shows in a browser without Element.checkVisibility (Safari before 17.4)", async ({ page }) => {
  await english(page);
  await page.addInitScript(() => {
    delete Element.prototype.checkVisibility;
  });
  await page.route("**/auth/methods", (route) =>
    route.fulfill({ json: { sso: { enabled: false, tenantRequired: false }, password: { enabled: true, forgotPassword: false }, keyFirst: false } }),
  );
  await page.goto("/admin/");
  await expect(page.locator('.login input[autocomplete="current-password"]')).toBeVisible();
  await expect(page.locator(".login input[type=email]")).toBeFocused();
  await expect(page.getByText("The ways to sign in could not be loaded")).toHaveCount(0);
});

test("after Sign out, a refresh that was waiting does not draw a page over the sign-in card", async ({ page }) => {
  await signIn(page);
  // A source that syncs: Knowledge refreshes itself every few seconds.
  await withTestDatabase((sql) => sql`UPDATE knowledge_sources SET status = 'running'`);
  try {
    await openPage(page, "knowledge");
    await page.locator("summary.who").click();
    await page.getByRole("button", { name: "Sign out" }).click();
    const fields = page.locator('.login input[autocomplete="current-password"], .login input[name="adminKey"]').first();
    await expect(fields).toBeVisible();
    await page.waitForTimeout(4500);
    await expect(fields).toBeVisible();
    await expect(page.locator(".login section.page")).toHaveCount(0);
  } finally {
    await withTestDatabase((sql) => sql`UPDATE knowledge_sources SET status = 'idle' WHERE status = 'running'`);
  }
});

test("when the ways to sign in cannot be loaded, it says so and offers to try again", async ({ page }) => {
  allowConsoleError(page, /auth\/methods|ERR_FAILED/);
  await english(page);
  let calls = 0;
  // The first answer fails; the next one offers passwords (as once someone has one).
  await page.route("**/auth/methods", (route) =>
    calls++ === 0 ? route.abort() : route.fulfill({ json: { sso: { enabled: false, tenantRequired: false }, password: { enabled: true, forgotPassword: false }, keyFirst: false } }),
  );
  await page.goto("/admin/");
  await expect(page.getByText("The ways to sign in could not be loaded. Check the connection and try again.")).toBeVisible();
  // The key stays where it usually is: folded.
  await expect(page.locator('.login input[name="adminKey"]')).toBeHidden();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator('.login input[autocomplete="current-password"]')).toBeVisible();
  await expect(page.locator(".login input[type=email]")).toBeFocused();
});

test("after a recovery code, says how many are left; Sign in again asks the same person's password and code in its dialog", async ({ page, request, baseURL }) => {
  const p = await withTotp(request, baseURL);
  await passwordSignIn(page, p.email);
  await page.getByRole("button", { name: "Use a recovery code" }).click();
  await page.locator('input[name="recovery"]').fill(p.codes[0]);
  await page.locator(".login form button[type=submit]:visible").click();
  await expect(title(page)).toBeVisible();
  // Once, after a recovery code: how many are left, and where to make new ones.
  const used = page.getByRole("dialog", { name: "Recovery code used" });
  await expect(used.getByText("You signed in with a recovery code, which no longer works now. Recovery codes left: 9.")).toBeVisible();
  await expect(used.getByRole("button", { name: "My account" })).toBeVisible();
  await used.getByRole("button", { name: "Close" }).click();

  // The session ends on the server; the next request asks to sign in again.
  allowConsoleError(page, /status of 401/);
  await withTestDatabase((sql) => sql`DELETE FROM console_sessions WHERE user_id = ${p.id}`);
  const me = await page.evaluate(async () => (await import("/admin/lib/auth.js")).me);
  const bodies = [];
  page.on("request", (r) => r.url().endsWith("/auth/password") && bodies.push(r.postDataJSON()));
  await page.locator(".nav [data-view]").nth(1).click();
  const dlg = page.getByRole("dialog", { name: "Sign in again" });
  await expect(dlg).toBeVisible();
  await expect(dlg.getByText("Your session ended. Sign in again to go on: what you typed is kept.")).toBeVisible();
  const email = dlg.locator("input[type=email]");
  await expect(email).toHaveValue(p.email);
  await expect(email).toHaveAttribute("readonly", "");
  const password = dlg.locator('input[autocomplete="current-password"]');
  await expect(password).toBeFocused();
  // The key is still there, folded.
  await expect(dlg.locator('input[name="adminKey"]')).toBeHidden();
  await password.fill(PW);
  await dlg.locator("form.signin-form button[type=submit]").click();
  // The code step shows in the dialog, not on the page; its way back is "Back".
  const code = dlg.locator('input[autocomplete="one-time-code"]');
  await expect(code).toBeFocused();
  await expect(dlg.getByRole("button", { name: "Back", exact: true })).toBeVisible();
  // The same person in the same organization.
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ email: p.email, tenant: me.tenantId });
  await code.fill(p.fresh());
  await dlg.locator("button[type=submit]:visible").click();
  await expect(dlg).toHaveCount(0);
  await expect(title(page)).toBeVisible();
  // Signed in again: requests work.
  await page.locator(".nav [data-view]").first().click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});

test("the code step: 6 digits, a code used twice, the last try, too many codes, back with the e-mail", async ({ page, request, baseURL }) => {
  allowConsoleError(page, /status of (401|410) .*\/auth\/second-factor/);
  const p = await withTotp(request, baseURL);
  let sent = 0;
  page.on("request", (r) => r.url().endsWith("/auth/second-factor") && sent++);
  await passwordSignIn(page, p.email);
  const code = page.locator('input[autocomplete="one-time-code"]');
  const submit = page.locator(".login form button[type=submit]");
  const message = page.locator(".login .notice.error");

  // Five digits: said here, nothing sent.
  await code.fill("12345");
  await submit.click();
  await expect(message).toHaveText("The code must have 6 digits.");
  await expect(code).toBeFocused();
  expect(sent).toBe(0);

  // The code that confirmed the setup: right, but used.
  await code.fill(p.usedCode());
  await submit.click();
  await expect(message).toHaveText("This code was already used. Wait for the next code (at most 30 seconds).");

  // Wrong codes: the 4th check warns that one try is left, the 5th ends the sign-in.
  for (let i = 0; i < 2; i++) {
    await code.fill("000000");
    await submit.click();
    await expect(message).toHaveText("The code is wrong. Check that your phone's time is correct.");
  }
  await code.fill("000000");
  await submit.click();
  await expect(message.locator("strong")).toHaveText("Last try: if the next code is wrong too, you will have to start the sign-in again.");
  await expect(message).toContainText("The code is wrong. Check that your phone's time is correct.");
  await code.fill("000000");
  await submit.click();
  await expect(message).toHaveText("Too many wrong codes. For your safety, sign in again from the start.");
  await expect(submit).toBeHidden();
  const back = page.getByRole("button", { name: "Back to sign-in" });
  await expect(back).toBeFocused();
  await expect(back).toHaveClass(/primary/);

  // Back to sign-in keeps the e-mail; the password has the focus.
  await back.click();
  await expect(page.locator(".login input[type=email]")).toHaveValue(p.email);
  await expect(page.locator('.login input[autocomplete="current-password"]')).toBeFocused();
});

test("Team: the first person invited is an Owner when there is none, and an Admin sees who sends an Admin's link", async ({ page, request }) => {
  await signIn(page);
  // As if the organization had no Owner account yet.
  await page.route("**/v1/admin/users", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    route.fulfill({ response: res, json: (await res.json()).filter((u) => u.role !== "owner") });
  });
  await openPage(page, "team");
  const role = page.locator(".card", { has: page.getByRole("heading", { name: "Invite" }) }).locator('select[name="role"]');
  await expect(role).toHaveValue("owner");
  await page.unroute("**/v1/admin/users");
  await invite(request, "owner");
  await page.reload();
  await expect(page.locator("section.page:not(.pending) .loading")).toHaveCount(0);
  await expect(role).toHaveValue("editor");

  // An Admin invites an Admin: the link comes from an Owner, and the page says so.
  const other = await page.context().newPage();
  await signInAs(other, "admin");
  // Only an Owner gets Owner as the default, also where the organization has no Owner account.
  await other.route("**/v1/admin/users", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    route.fulfill({ response: res, json: (await res.json()).filter((u) => u.role !== "owner") });
  });
  await openPage(other, "team");
  const card = other.locator(".card", { has: other.getByRole("heading", { name: "Invite" }) });
  await expect(card.locator('select[name="role"]')).toHaveValue("editor");
  await other.unroute("**/v1/admin/users");
  const email = unique("invited-admin");
  await card.locator('input[name="email"]').fill(email);
  await card.locator('select[name="role"]').selectOption("admin");
  await card.getByRole("button", { name: "Invite" }).click();
  await expect(other.locator("section.page:not(.pending) .card", { has: other.getByRole("heading", { name: "Invite" }) }).getByText(`The set-password link will be sent to ${email} by an Owner.`)).toBeVisible();
  await expect(other.locator("tr", { hasText: email }).getByText("An Owner sends the set-password link.")).toBeVisible();
  await other.close();
});

test("Sign in again after a key session asks for the key alone, with nothing stray in the dialog", async ({ page }) => {
  allowConsoleError(page, /status of 401/);
  await signIn(page);
  // The key stops working (revoked): the next request answers 401.
  await page.evaluate(() => sessionStorage.setItem("m-ai-a-admin-key", "ga_admin_revoked_0000000000000000"));
  await page.locator(".nav [data-view]").nth(1).click();
  const dlg = page.getByRole("dialog", { name: "Sign in again" });
  await expect(dlg.getByText("Your session ended or the key was revoked. Sign in again to go on: what you typed is kept.")).toBeVisible();
  await expect(dlg.locator('input[autocomplete="current-password"]')).toHaveCount(0);
  await expect(dlg).not.toContainText("null");
  await dlg.locator("form input").first().fill(seed().adminKey);
  await dlg.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(dlg).toHaveCount(0);
});

test("a late 401 for a request sent before Sign in again keeps the new session", async ({ page, request, baseURL }) => {
  test.setTimeout(120_000);
  allowConsoleError(page, /status of 401/);
  const p = await withTotp(request, baseURL);
  await passwordSignIn(page, p.email);
  await page.locator('input[autocomplete="one-time-code"]').fill(p.fresh());
  await page.locator(".login form button[type=submit]:visible").click();
  await expect(title(page)).toBeVisible();
  await withTestDatabase((sql) => sql`DELETE FROM console_sessions WHERE user_id = ${p.id}`);
  await page.locator(".nav [data-view]").nth(1).click();
  const dlg = page.getByRole("dialog", { name: "Sign in again" });
  await expect(dlg).toBeVisible();
  // The next code must be in the window before the late request starts.
  await p.ready();
  // A request without a session (as a page's poll would send) whose 401 comes after Sign in again.
  await page.route("**/v1/admin/**", async (route) => {
    if (route.request().headers().authorization === "Bearer null") await new Promise((r) => setTimeout(r, 6000));
    await route.continue();
  });
  await page.evaluate(() => {
    window.__late = import("/admin/lib/ui.js").then(({ api }) => api("GET", "/me").then(() => "ok", (e) => e.message));
  });
  await dlg.locator('input[autocomplete="current-password"]').fill(PW);
  await dlg.locator("form.signin-form button[type=submit]").click();
  await dlg.locator('input[autocomplete="one-time-code"]').fill(p.fresh());
  await dlg.locator("button[type=submit]:visible").click();
  await expect(dlg).toHaveCount(0);
  const token = () => page.evaluate(() => sessionStorage.getItem("m-ai-a-admin-key"));
  expect(await token()).toBeTruthy();
  await page.evaluate(() => window.__late);
  // The late answer leaves the new session as it is.
  expect(await token()).toBeTruthy();
  await expect(dlg).toHaveCount(0);
  await page.locator(".nav [data-view]").first().click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});

// One sign-in for both checks: every password sign-in and code step of the run counts against the same per-address
// limits (30 in 15 minutes, auth/limits.ts), which the phone project's sign-ins still need at the end.
test("a set-password link shows the organization's name on each screen, and Sign out leaves no Signed in. in the status line", async ({ page, request }) => {
  const name = "Comune di Prova";
  expect((await admin(request, "PATCH", "/settings", { brand: { name } })).status()).toBe(200);
  try {
    const u = await invite(request, "admin");
    const link = await (await admin(request, "POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false })).json();
    await english(page);
    await page.goto(link.url);
    const brand = page.locator(".login .brand .brand-text");
    // The set-password card.
    await expect(page.locator('input[name="password"]')).toBeVisible();
    await expect(brand).toContainText(name);
    await expect(brand).not.toContainText("m-ai-a");
    await page.locator('input[name="password"]').fill(PW);
    await page.locator('input[name="again"]').fill(PW);
    await page.locator('input[name="again"]').press("Enter");
    // The two-step verification setup, and the authenticator app.
    await expect(page.getByRole("button", { name: "Authenticator app" })).toBeVisible();
    await expect(brand).toContainText(name);
    await page.getByRole("button", { name: "Authenticator app" }).click();
    const secret = (await page.locator(".totp-setup code.key").textContent()) ?? "";
    await expect(brand).toContainText(name);
    await page.locator('input[name="code"]').fill(codeAt(secret, stepNow()));
    await page.locator('input[name="code"]').press("Enter");
    // The recovery codes.
    await expect(page.getByRole("heading", { name: "Recovery codes" })).toBeVisible();
    await expect(brand).toContainText(name);
    await expect(brand).not.toContainText("m-ai-a");

    // Continue signs in, and says so (screen readers read it)...
    await page.locator(".recovery-codes input[type=checkbox]").check();
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(title(page)).toBeVisible();
    const said = page.locator('[role="status"]', { hasText: "Signed in." });
    await expect(said).toHaveCount(1);
    await page.locator("summary.who").click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.locator(".login input[type=email]")).toBeVisible();
    // ...which is gone from the sign-in page.
    await expect(said).toHaveCount(0);
  } finally {
    await admin(request, "PATCH", "/settings", { brand: { name: null } });
  }
});
