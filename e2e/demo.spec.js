import { allowConsoleError, expect, seed, test } from "./helpers.js";

// The demo page is served on the console's origin with a Content-Security-Policy of its own (1.0.46): the page and the
// widget it embeds work under it without a violation (the fixture fails on any console error, a refused script or
// style included), and no page can frame it.

test("the demo page and its widget work under the page's own policy", async ({ page }) => {
  await page.addInitScript(() => {
    window.violations = [];
    document.addEventListener("securitypolicyviolation", (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  const res = await page.goto(`/demo?widget=${seed().widgetId}`);
  const policy = res.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("script-src 'self';");
  expect(policy).toContain("frame-ancestors 'none'");
  // The page's own script ran (it writes the headline), and the widget's loaded and is styled.
  await expect(page.locator("#headline")).toHaveText("A demo page with the assistant embedded");
  const launcher = page.getByRole("button", { name: "Virtual assistant" });
  await launcher.click();
  const input = page.getByRole("textbox").last();
  await input.fill("How do I add the assistant to my website?");
  await input.press("Enter");
  await expect(page.locator(".ga-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });
  const box = await page.locator(".ga-msg-assistant").last().boundingBox();
  expect(box.width).toBeGreaterThan(100);
  expect(await launcher.evaluate((b) => getComputedStyle(b).borderRadius)).not.toBe("0px");
  // A suggested question of the page asks through the widget's API.
  await page.getByRole("button", { name: /Ask “How do I embed the assistant\?”/ }).click();
  await expect(page.locator(".ga-msg-user").last()).toContainText("How do I embed the assistant?");
  expect(await page.evaluate(() => window.violations)).toEqual([]);
});

test("no page can frame the demo page", async ({ page, baseURL }) => {
  // The browser says why it refused the frame.
  allowConsoleError(page, /frame-ancestors/);
  const loaded = [];
  page.on("request", (r) => loaded.push(new URL(r.url()).pathname));
  const shown = page.waitForResponse((r) => new URL(r.url()).pathname === "/demo");
  await page.setContent(`<iframe title="demo" src="${baseURL}/demo?widget=${seed().widgetId}"></iframe>`);
  expect((await shown).status()).toBe(200);
  // Refused by the browser: the page's script and the widget are never loaded in the frame.
  await page.waitForTimeout(1500);
  expect(loaded.filter((p) => p === "/demo/demo.js" || p.startsWith("/widget/"))).toEqual([]);
});
