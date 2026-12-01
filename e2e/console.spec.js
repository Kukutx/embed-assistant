import { allowConsoleError, expect, openPage, signIn, test, title } from "./helpers.js";

test("refuses a wrong admin key and stays on the sign-in page", async ({ page }) => {
  await page.goto("/admin/");
  await page.locator('input[type="password"]').fill("ea_admin_wrong");
  // The refused key is a 401 from the API; the browser logs that failed request on its own.
  allowConsoleError(page, /status of 401 .*\/v1\/admin\/me$/);
  await page.locator('form button[type="submit"]').last().click();
  await expect(page.locator(".login .notice")).toBeVisible();
  await expect(page.locator(".nav")).toHaveCount(0);
});

test("opens every page in the menu", async ({ page }) => {
  await signIn(page);
  const views = await page.locator(".nav [data-view]").evaluateAll((els) => els.map((el) => el.dataset.view));
  expect(views.length).toBeGreaterThan(10);
  for (const view of views) {
    await openPage(page, view);
    await expect(page.locator(`.nav [data-view="${view}"]`)).toHaveAttribute("aria-current", "page");
    await expect(title(page)).toHaveText(await page.locator(`.nav [data-view="${view}"]`).innerText());
  }
});

test("tries an unsaved assistant change in the preview", async ({ page }) => {
  await signIn(page);
  await openPage(page, "assistants");
  await page.getByRole("button", { name: "Edit" }).first().click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog.locator(".pv")).toBeVisible();
  await dialog.getByPlaceholder("Ask a question…").fill("How do I add the assistant to my website?");
  await dialog.getByRole("button", { name: "Ask", exact: true }).click();
  const answer = dialog.locator(".pv-log .bubble.ai").last();
  await expect(answer).not.toContainText("Thinking…");
  await expect(answer.locator(".body")).toContainText(/script/i);
  await dialog.getByRole("button", { name: "Start over" }).click();
  await expect(dialog.locator(".pv-log .bubble")).toHaveCount(0);
});

test("creates a knowledge source and finds it in the list", async ({ page }) => {
  await signIn(page);
  await openPage(page, "knowledge");
  const name = `Shipping policy ${Date.now()}`;
  await page.getByRole("button", { name: "Add knowledge" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Type").selectOption("manual");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page.locator("main")).toContainText(name);
});

test("switches the console language and keeps it after a reload", async ({ page }) => {
  await signIn(page);
  await page.locator("summary.who").click();
  await page.locator(".account-menu select[aria-label='Language']").selectOption("it");
  await expect(page.locator('.nav [data-view="overview"]')).toHaveText("Panoramica");
  await page.reload();
  await expect(page.locator('.nav [data-view="overview"]')).toHaveText("Panoramica");
});

test("signs out", async ({ page }) => {
  await signIn(page);
  await page.locator("summary.who").click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator('input[type="password"]')).toBeVisible();
  await expect(page.locator(".nav")).toHaveCount(0);
});
