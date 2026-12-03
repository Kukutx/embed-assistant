import { expect, expectAccessible, seed, test } from "./helpers.js";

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
