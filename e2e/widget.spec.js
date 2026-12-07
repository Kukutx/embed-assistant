import { addOverlays, bilingualWidget, expect, expectAccessible, seed, test, widgetOnTop } from "./helpers.js";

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

test("an English page gets the English version; Italiano in the menu switches the interface and the texts, also after a reload", async ({ page, request }) => {
  const { widget, remove } = await bilingualWidget(request);
  try {
    // The demo page is in English (<html lang="en">); the widget's own language is Italian.
    await page.goto(`/demo?widget=${widget.id}`);
    await page.getByRole("button", { name: "Virtual assistant" }).click();
    const panel = page.locator(".ea-panel");
    await expect(panel.locator(".ea-welcome h2")).toHaveText("Good morning, how can I help?");
    await expect(panel.locator(".ea-suggestion")).toHaveText(["How do I renew my identity card?"]);
    await expect(panel.locator(".ea-subtitle")).toHaveText("Services for residents");
    await expect(panel.getByRole("textbox")).toHaveAttribute("placeholder", "Ask a question…");
    await expect(panel).toHaveAttribute("lang", "en");

    // The languages in the header menu, each by its own name.
    await panel.getByRole("button", { name: "More actions" }).click();
    const group = panel.getByRole("group", { name: "Language" });
    await expect(group.getByRole("menuitemradio")).toHaveText(["Italiano", "English"]);
    await expect(group.getByRole("menuitemradio", { name: "English" })).toHaveAttribute("aria-checked", "true");
    await expectAccessible(page);
    await group.getByRole("menuitemradio", { name: "Italiano" }).click();
    await expect(panel.locator(".ea-welcome h2")).toHaveText("Buongiorno, come posso aiutarti?");
    await expect(panel.locator(".ea-suggestion")).toHaveText(["Come si rinnova la carta d'identità?"]);
    await expect(panel.locator(".ea-subtitle")).toHaveText("Servizi al cittadino");
    await expect(panel.getByRole("textbox")).toHaveAttribute("placeholder", "Scrivi la tua domanda…");
    await expect(panel).toHaveAttribute("lang", "it");
    await expect(panel.getByRole("button", { name: "Altre azioni" })).toBeFocused();
    await expectAccessible(page);

    // Still chosen on the next page view, the button included.
    await page.reload();
    await page.getByRole("button", { name: "Assistente virtuale" }).click();
    await expect(panel.locator(".ea-welcome h2")).toHaveText("Buongiorno, come posso aiutarti?");
    await panel.getByRole("button", { name: "Altre azioni" }).click();
    await expect(panel.getByRole("group", { name: "Lingua" }).getByRole("menuitemradio", { name: "Italiano" })).toHaveAttribute("aria-checked", "true");
    // Keyboard: Escape closes the menu, not the chat.
    await page.keyboard.press("Escape");
    await expect(panel.getByRole("group", { name: "Lingua" })).toBeHidden();
    await expect(panel).toHaveClass(/ea-open/);
  } finally {
    await remove();
  }
});

test("a widget without versions offers no language", async ({ page }) => {
  await page.goto(`/demo?widget=${seed().widgetId}`);
  await page.getByRole("button", { name: "Virtual assistant" }).click();
  const panel = page.locator(".ea-panel");
  await expect(panel.getByRole("textbox")).toBeVisible();
  await panel.getByRole("button", { name: "More actions" }).click();
  await expect(panel.getByRole("menuitem").first()).toBeVisible();
  await expect(panel.getByRole("menuitemradio")).toHaveCount(0);
  await expect(panel.getByRole("group", { name: "Language" })).toHaveCount(0);
});
