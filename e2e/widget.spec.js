import { addOverlays, expect, expectAccessible, seed, test, widgetOnTop } from "./helpers.js";

// The widget as a visitor meets it on a website: the demo page embeds the seeded widget with the
// real loader. The server has no model provider, so answers quote the seeded knowledge.
for (const colorScheme of ["light", "dark"]) {
  test(`answers a visitor's question with sources (${colorScheme} theme)`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto(`/demo?widget=${seed().widgetId}`);
    // The launcher is a toggle: one name, its state in aria-expanded.
    const launcher = page.getByRole("button", { name: "Virtual assistant" });
    await expect(launcher).toHaveAttribute("aria-expanded", "false");
    await launcher.click();
    await expect(launcher).toHaveAttribute("aria-expanded", "true");
    const input = page.getByRole("textbox").last();
    await expect(input).toBeVisible();
    await input.fill("How do I add the assistant to my website?");
    await input.press("Enter");
    await expect(page.locator(".ea-msg-user").last()).toContainText("add the assistant");
    const answer = page.locator(".ea-msg-assistant").last();
    await expect(answer).toContainText(/script/i, { timeout: 15_000 });
    await expect(answer.locator(".ea-cite").first()).toBeVisible();
    await expectAccessible(page);
    // Closing keeps the conversation for the next open.
    await page.getByRole("button", { name: "Close chat" }).first().click();
    await page.getByRole("button", { name: "Virtual assistant" }).click();
    await expect(page.locator(".ea-msg-assistant").last()).toContainText(/script/i);
  });
}

test("shows a person taking over while the chat is open, with no request and no reload", async ({ page, request }) => {
  const { widgetId, adminKey } = seed();
  await page.goto(`/demo?widget=${widgetId}`);
  await page.getByRole("button", { name: "Virtual assistant" }).click();
  const input = page.getByRole("textbox").last();
  await input.fill("How do I add the assistant to my website?");
  await input.press("Enter");
  await expect(page.locator(".ea-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });
  // The team takes the conversation over from the inbox (the same admin API) and writes.
  const id = await page.evaluate((w) => localStorage.getItem(`embed-assistant:${w}:conversation`), widgetId);
  const headers = { authorization: `Bearer ${adminKey}` };
  expect((await request.post(`/v1/admin/conversations/${id}/assign`, { headers, data: { displayName: "Maria Rossi" } })).status()).toBe(200);
  await expect(page.locator(".ea-subtitle")).toHaveText("You're talking to Maria Rossi");
  await expect(page.locator(".ea-system").last()).toHaveText("Maria Rossi joined the conversation");
  expect((await request.post(`/v1/admin/conversations/${id}/reply`, { headers, data: { content: "Hello, I can help with that." } })).status()).toBe(201);
  await expect(page.locator(".ea-msg-assistant").last()).toContainText("Hello, I can help with that.");
});

test("the open chat stacks above overlays that cover the button", async ({ page }) => {
  await page.goto(`/demo?widget=${seed().widgetId}`);
  const launcher = page.getByRole("button", { name: "Virtual assistant" });
  await expect(launcher).toBeVisible();
  const at = await launcher.boundingBox();
  // A tooltip at 2147483645 over the right side of the window, button and panel included.
  const [, tooltip] = await addOverlays(page, [
    { z: 1050, left: "0", top: "0", width: "200px", height: "200px" },
    { z: 2147483645, right: "0", bottom: "0", width: "520px", height: "100%" },
  ]);
  // Closed: the button stays where it was, under the overlay.
  expect(await widgetOnTop(page, { x: at.x + at.width / 2, y: at.y + at.height / 2 })).toBe(false);
  await page.evaluate(() => window.EmbedAssistant.open());
  const panel = page.locator(".ea-panel");
  await expect(panel).toHaveClass(/ea-open/);
  expect(await panel.evaluate((el) => getComputedStyle(el).zIndex)).toBe("2147483646");
  expect(await widgetOnTop(page, tooltip)).toBe(true);
  // Its controls take clicks: the close button is not covered.
  await panel.getByRole("button", { name: "Close chat" }).click();
  await expect(panel).not.toHaveClass(/ea-open/);
  expect(await widgetOnTop(page, tooltip)).toBe(false);
});
