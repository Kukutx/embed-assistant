import { expect, seed, test } from "./helpers.js";

// Sites embedded the widget with the snippets of embed-assistant 1.0.x and are not updated with the server.
// After the project's rename (to m-ai-a) those pages must keep working unchanged: the loader's address, the
// data-* options, window.EmbedAssistant and its queue, the embed-assistant:loaded event, --ea-* overrides on
// [data-embed-assistant], the ea-* parts and the storage keys. The rename script never edits this file.
const QUESTION = "How do I add the assistant to my website?";

/** A site's page as it was written for embed-assistant, served from the server's origin (an allowed site). */
async function oldSite(page, body) {
  await page.route("**/old-site.html", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A site embedding the assistant</title>
<style>[data-embed-assistant] { --ea-accent: #0b3d91; }</style></head>
<body><h1>Help</h1><p>A page written before the rename.</p>${body}</body></html>`,
    }),
  );
  await page.goto("/old-site.html");
}

test("the script-tag snippet still loads, opens and answers", async ({ page }) => {
  const { widgetId } = seed();
  await oldSite(
    page,
    `<script>
  window.EmbedAssistant = window.EmbedAssistant || [];
  window.oldSite = { loaded: false, answers: 0 };
  window.addEventListener("embed-assistant:loaded", () => { window.oldSite.loaded = true; });
  EmbedAssistant.push(["on", "message", () => { window.oldSite.answers++; }]);
  EmbedAssistant.push(["setContext", { attributes: { section: "help" } }]);
</script>
<script src="/widget/loader.js" data-widget-id="${widgetId}" data-locale="en" data-position="bottom-right" async></script>`,
  );

  const host = page.locator(`[data-embed-assistant="${widgetId}"]`);
  await expect(host).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => window.oldSite.loaded)).toBe(true);
  expect(await page.evaluate(() => typeof window.EmbedAssistant.open === "function" && typeof window.EmbedAssistant.version === "string")).toBe(true);
  // The site's own CSS on [data-embed-assistant] still themes the widget.
  expect(await host.evaluate((el) => getComputedStyle(el).getPropertyValue("--ea-accent").trim())).toBe("#0b3d91");
  await expect(page.locator(".ea-launcher")).toHaveCSS("background-color", "rgb(11, 61, 145)");

  await page.evaluate((q) => window.EmbedAssistant.ask(q), QUESTION);
  await expect(page.locator(".ea-panel")).toHaveClass(/ea-open/);
  await expect(page.locator(".ea-msg-user").last()).toContainText("add the assistant");
  await expect(page.locator(".ea-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });
  await expect.poll(() => page.evaluate(() => window.oldSite.answers)).toBeGreaterThan(0);
  // The conversation is kept under the old key, so it survives a reload.
  const id = await page.evaluate((w) => localStorage.getItem(`embed-assistant:${w}:conversation`), widgetId);
  expect(id).toMatch(/^conv_/);
  await page.reload();
  await page.evaluate(() => window.EmbedAssistant.open());
  await expect(page.locator(".ea-msg-assistant").last()).toContainText(/script/i);
});

test("the single-page-app snippet (window.EmbedAssistantConfig) still loads and answers", async ({ page }) => {
  const { widgetId } = seed();
  await oldSite(
    page,
    `<script>
  window.EmbedAssistantConfig = { widgetId: "${widgetId}", locale: "en" };
  window.EmbedAssistant = [["open"]];
  const s = document.createElement("script");
  s.src = "/widget/loader.js";
  s.dataset.embedAssistantLoader = "";
  document.head.appendChild(s);
</script>`,
  );
  await expect(page.locator(`[data-embed-assistant="${widgetId}"]`)).toHaveCount(1);
  await expect(page.locator(".ea-panel")).toHaveClass(/ea-open/);
  const input = page.getByRole("textbox").last();
  await input.fill(QUESTION);
  await input.press("Enter");
  await expect(page.locator(".ea-msg-assistant").last()).toContainText(/script/i, { timeout: 15_000 });
});
