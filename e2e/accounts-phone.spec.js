// Console account screens on a phone (Pixel 7) in light mode: each fits the screen width and passes the
// accessibility check, from the sign-in page through the second factor setup to My account and Team.
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, expectAccessible, seed, test, title } from "./helpers.js";

test.use({ colorScheme: "light" });

const PW = "a quiet bookshelf in the corner";
const server = join(import.meta.dirname, "..", "apps", "server");
const otp = await import(pathToFileURL(createRequire(join(server, "package.json")).resolve("otpauth")).href);
const { Secret, TOTP } = otp.TOTP ? otp : otp.default;
const codeOf = (key) => new TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(key.replace(/\s/g, "")) }).generate();

/** Nothing wider than the screen: no sideways scrolling. */
const fitsWidth = async (page) => {
  const [scroll, width] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(scroll, "page wider than the screen").toBeLessThanOrEqual(width);
};
const check = async (page) => {
  await fitsWidth(page);
  // No stray "null" or "undefined" printed where a part was left out.
  expect(await page.locator("body").innerText()).not.toMatch(/\b(null|undefined)\b/);
  await expectAccessible(page);
};

test("account screens fit a phone and pass the accessibility check", async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem("embed-assistant-admin-lang", "en"));
  await page.goto("/admin/");
  // Before anyone has a password (a new installation) the admin key comes first and the password is folded.
  const keyFirst = (await (await request.get("/auth/methods")).json()).keyFirst;
  await expect(page.locator(keyFirst ? '.login input[name="adminKey"]' : '.login input[autocomplete="current-password"]')).toBeVisible();
  await check(page);
  await page.locator(".login details.other-ways summary").click();
  await expect(page.locator('.login input[name="adminKey"]')).toBeVisible();
  await expect(page.locator('.login input[autocomplete="current-password"]')).toBeVisible();
  await check(page);

  // An owner invited with a link: set password, set up an authenticator app, save the codes.
  const email = `phone-owner-${Date.now()}@example.com`;
  const headers = { authorization: `Bearer ${seed().adminKey}` };
  const u = await (await request.post("/v1/admin/users", { headers, data: { email, name: "Phone Owner", role: "owner" } })).json();
  const link = await (await request.post(`/v1/admin/users/${u.id}/password-link`, { headers, data: { purpose: "invite", send: false } })).json();
  await page.goto(link.url);
  await expect(page.locator('input[name="password"]')).toBeVisible();
  await check(page);
  await page.locator('input[name="password"]').fill(PW);
  await page.locator('input[name="again"]').fill(PW);
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("button", { name: "Authenticator app" })).toBeVisible();
  await check(page);
  await page.getByRole("button", { name: "Authenticator app" }).click();
  await expect(page.locator("img.qr")).toBeVisible();
  await check(page);
  const key = (await page.locator("code.key").textContent()).trim();
  await page.locator('input[name="code"]').fill(codeOf(key));
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page.locator(".recovery-codes ol.codes li")).toHaveCount(10);
  await check(page);
  await page.locator(".recovery-codes input[type=checkbox]").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(title(page)).toBeVisible();

  // My account and Team.
  for (const view of ["account", "team"]) {
    await page.goto(`/admin/#/${view}`);
    await expect(page.locator("section.page:not(.pending) .loading")).toHaveCount(0);
    await expect(title(page)).toBeVisible();
    await check(page);
  }

  // The second factor at the next sign-in.
  await page.evaluate(() => sessionStorage.clear());
  await page.goto("/admin/");
  await page.locator(".login input[type=email]").first().fill(email);
  await page.locator('.login input[autocomplete="current-password"]').fill(PW);
  await page.locator(".login form").first().locator('button[type="submit"]').click();
  await expect(page.locator('input[autocomplete="one-time-code"]')).toBeVisible();
  await check(page);
});
